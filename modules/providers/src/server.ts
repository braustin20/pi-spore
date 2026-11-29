import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { ArtifactsKey } from "@pi-spore/mod-artifacts/server";
import { ApprovalsKey } from "@pi-spore/mod-attention/server";
import { BridgeKey } from "@pi-spore/mod-bridge/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, type ServerModule } from "@pi-spore/module-api";
import {
  type ProviderApply,
  type ProviderApplyFile,
  ProviderApplySubject,
  type ProviderCheck,
  type ProviderManifest,
  type ProviderProbe,
  ProviderProbeRequest,
  parseJsonBody,
  parseProviderManifest,
} from "@pi-spore/shared";
import { applyProvider, type PiCommand } from "./apply.js";
import { type Providers, ProvidersKey } from "./contract.js";
import {
  entryOf,
  insertProvider,
  readModelsFile,
  redactedDiff,
  refuseExisting,
  sha256Of,
} from "./pi-config.js";
import { type ProbeOutcome, probeProvider } from "./probe.js";

export * from "./contract.js";

// The probe result is kept whether it passed or failed, with its times, so Home can show what was tested and when
// (ADR 0205, decision 2). The checks are JSON: pi-spore writes them and reads them back.
const MIGRATIONS = [
  `CREATE TABLE providers_probes (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    manifest_path TEXT NOT NULL,
    manifest_id TEXT NOT NULL,
    model TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    checks TEXT NOT NULL
  )`,
  // One row per approved apply (ADR 0205, decisions 6 and 8). `files` is JSON: where each file's backup is.
  `CREATE TABLE providers_applies (
    id TEXT PRIMARY KEY,
    approval_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    probe_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    files TEXT NOT NULL,
    message TEXT NOT NULL
  )`,
];

interface ApplyRow {
  id: string;
  approval_id: string;
  project_id: string;
  probe_id: string;
  provider: string;
  model: string;
  state: ProviderApply["state"];
  created_at: number;
  files: string;
  message: string;
}

const applyViewOf = (row: ApplyRow): ProviderApply => ({
  id: row.id,
  approvalId: row.approval_id,
  projectId: row.project_id,
  probeId: row.probe_id,
  provider: row.provider,
  model: row.model,
  state: row.state,
  createdAt: row.created_at,
  files: JSON.parse(row.files) as ProviderApplyFile[],
  message: row.message,
});

const PROVIDER_APPLY = "provider-apply";

interface ProbeRow {
  id: string;
  project_id: string;
  manifest_path: string;
  manifest_id: string;
  model: string;
  started_at: number;
  finished_at: number;
  ok: number;
  checks: string;
}

const COLUMNS = `id, project_id, manifest_path, manifest_id, model, started_at, finished_at, ok, checks`;

const viewOf = (row: ProbeRow): ProviderProbe => ({
  id: row.id,
  projectId: row.project_id,
  manifestPath: row.manifest_path,
  manifestId: row.manifest_id,
  model: row.model,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
  ok: row.ok === 1,
  checks: JSON.parse(row.checks) as ProviderCheck[],
});

export interface ProvidersModuleOptions {
  /** How long one probe request may wait for its answer, headers and body together. */
  timeoutMs?: number;
  /** Pi's agent folder, which holds `models.json`. Default: `PI_CODING_AGENT_DIR`, else `~/.pi/agent`. */
  agentDir?: string;
  /** How the apply check starts Pi. Default: `pi` on the PATH. */
  pi?: PiCommand;
  /** How long one Pi check may run. */
  piTimeoutMs?: number;
}

/** The `secretRef` form that names a key file in pi-spore's providers folder (ADR 0204, decision 3). */
const KEY_PREFIX = "file:~/.pi-spore/providers/";

/** What a header value holds verbatim: printable ASCII, so a line break never reaches a request. */
const HEADER_SAFE = /^[ -~]+$/;

/**
 * The provider probe and apply (ADR 0205, decisions 1 to 6 and 8, card Hermes 3.2). The probe reads the manifest
 * from the project artifacts, resolves the key the manifest names, runs every readiness check, and stores the
 * result. A proposal files a `provider-apply` approval with the exact `models.json` change; only the user's approve
 * writes it, checks it through Pi, and restores the backup when a check fails. Routing to the provider is a later
 * slice.
 */
export function createProvidersModule(options: ProvidersModuleOptions = {}): ServerModule {
  const timeoutMs = options.timeoutMs ?? 60_000;
  return {
    id: "providers",
    // A probe reads a project artifact, so the projects module comes first. A proposal comes through the bridge, is
    // filed on Home, and runs for the caller's workspace's project.
    requires: ["projects", "workspaces", "artifacts", "attention", "bridge"],
    core: false,
    setup(host) {
      host.store.migrate("providers", MIGRATIONS);
      // An apply still `checking` was cut off when pi-spore stopped: Pi never passed it, and nothing restored it.
      for (const row of host.store.all<ApplyRow>(
        "SELECT * FROM providers_applies WHERE state = 'checking'",
      )) {
        const { files } = applyViewOf(row);
        host.store.run(
          "UPDATE providers_applies SET state = 'failed', message = ? WHERE id = ?",
          `pi-spore stopped before the Pi checks of provider ${row.provider} finished, so it did not restore ${files.map((file) => `${file.path} (its bytes before the apply are in ${file.backupDir})`).join(", ")} (apply ${row.id}).`,
          row.id,
        );
      }
      const artifacts = host.use(ArtifactsKey);
      const approvals = host.use(ApprovalsKey);
      const workspaces = host.use(WorkspacesKey);
      const agentDir =
        options.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
      const modelsPath = join(agentDir, "models.json");
      /** The absolute path of the key file a `file:` ref names. */
      const keyPathOf = (secretRef: Exclude<ProviderManifest["secretRef"], "none">): string =>
        join(
          host.home.root,
          "providers",
          `${secretRef.slice(KEY_PREFIX.length, -".key".length)}.key`,
        );

      const findProbe = (id: string): ProviderProbe => {
        const row = host.store.get<ProbeRow>(
          `SELECT ${COLUMNS} FROM providers_probes WHERE id = ?`,
          id,
        );
        if (!row) throw new ApiError(404, "probe_not_found", `No provider probe ${id}`);
        return viewOf(row);
      };

      /** A manifest that does not read is 422 with the parser's message, which names a JSON path, never a value. */
      const readManifest = (path: string, bytes: Buffer): ProviderManifest => {
        let value: unknown;
        try {
          value = JSON.parse(bytes.toString("utf8"));
        } catch {
          throw new ApiError(
            422,
            "bad_manifest",
            `Invalid provider manifest: ${path} is not valid JSON`,
          );
        }
        try {
          return parseProviderManifest(value);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new ApiError(422, "bad_manifest", message);
        }
      };

      /**
       * The key `secretRef` names, trimmed. A file that cannot be read or holds nothing is refused with an error that
       * names the ref and never a value. So is a value that cannot go in a header, because the runtime's own error
       * quotes such a value back in full (ADR 0205, decision 2).
       */
      const readKey = async (
        secretRef: ProviderManifest["secretRef"],
      ): Promise<string | undefined> => {
        if (secretRef === "none") return undefined;
        const missing = () =>
          new ApiError(
            422,
            "provider_key_missing",
            `No provider key at ${secretRef}: put the key in that file and probe again`,
          );
        const text = await readFile(keyPathOf(secretRef), "utf8").catch(() => {
          throw missing();
        });
        const key = text.trim();
        if (key === "") throw missing();
        if (!HEADER_SAFE.test(key)) {
          throw new ApiError(
            422,
            "provider_key_invalid",
            `The key at ${secretRef} is not one line of plain text: put the key alone in that file and probe again`,
          );
        }
        return key;
      };

      /** Runs and stores one probe, and gives the manifest it read back too. */
      const runProbe = async (
        projectId: string,
        manifestPath: string,
      ): Promise<{ probe: ProviderProbe; manifest: ProviderManifest }> => {
        // artifacts.read refuses an unknown project and an unknown path, both with 404.
        const { bytes } = await artifacts.read({ scope: "project", id: projectId }, manifestPath);
        const manifest = readManifest(manifestPath, bytes);
        const key = await readKey(manifest.secretRef);
        const startedAt = host.now();
        const outcome: ProbeOutcome = await probeProvider(manifest, {
          key,
          timeoutMs,
          now: host.now,
        });
        const probe: ProviderProbe = {
          id: host.newId(),
          projectId,
          manifestPath,
          manifestId: manifest.id,
          model: manifest.model,
          startedAt,
          finishedAt: host.now(),
          ok: outcome.ok,
          checks: outcome.checks,
        };
        // Params, never a joined string, and never a key: only these columns are stored.
        host.store.run(
          `INSERT INTO providers_probes (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          probe.id,
          probe.projectId,
          probe.manifestPath,
          probe.manifestId,
          probe.model,
          probe.startedAt,
          probe.finishedAt,
          probe.ok ? 1 : 0,
          JSON.stringify(probe.checks),
        );
        // Answer the stored row, so a reader sees exactly what a later GET gives.
        return { probe: findProbe(probe.id), manifest };
      };

      const providers: Providers = {
        probe: async (projectId, manifestPath) => (await runProbe(projectId, manifestPath)).probe,

        async propose(caller, request) {
          const projectId = workspaces.get(caller.workspaceId).projectId;
          const { probe, manifest } = await runProbe(projectId, request.manifest);
          if (!probe.ok) {
            const checks = probe.checks
              .map((check) => `${check.name} ${check.ok ? "passed" : "failed"}: ${check.detail}`)
              .join("; ");
            throw new ApiError(
              422,
              "provider_probe_failed",
              `The probe of ${request.manifest} failed (probe ${probe.id}), so nothing was filed. ${checks}`,
            );
          }
          // Nothing is written here: the file is read, and the change is built and shown (ADR 0205, decision 6).
          const file = await readModelsFile(modelsPath);
          refuseExisting(file, manifest.id);
          const entry = entryOf(
            manifest,
            manifest.secretRef === "none" ? undefined : keyPathOf(manifest.secretRef),
          );
          const after = insertProvider(file, manifest.id, entry);
          const subject: ProviderApplySubject = {
            projectId,
            manifestPath: request.manifest,
            probeId: probe.id,
            provider: manifest.id,
            model: manifest.model,
            path: modelsPath,
            baseSha256: sha256Of(file.bytes),
            entry,
            diff: redactedDiff(file, after),
          };
          const approval = approvals.file(caller, {
            kind: PROVIDER_APPLY,
            title: `Add provider ${manifest.id} (${manifest.model}) to Pi`,
            reason: request.reason,
            subject,
          });
          return { approval, probe };
        },
      };
      host.provide(ProvidersKey, providers);
      host.use(BridgeKey).setProviderProposer(providers);

      const findApply = (id: string): ProviderApply => {
        const row = host.store.get<ApplyRow>("SELECT * FROM providers_applies WHERE id = ?", id);
        if (!row) throw new ApiError(404, "apply_not_found", `No provider apply ${id}`);
        return applyViewOf(row);
      };

      // One apply at a time: two approves of the same file would each back up and write it.
      let applying: Promise<unknown> = Promise.resolve();
      approvals.register({
        kind: PROVIDER_APPLY,
        subject: ProviderApplySubject,
        approve: (subject, approval) => {
          const run = applying.then(() =>
            applyProvider(
              {
                exec: host.exec,
                pi: options.pi ?? { command: "pi", args: [] },
                piTimeoutMs: options.piTimeoutMs ?? 180_000,
                agentDir,
                appliesDir: join(host.home.root, "providers", "applies"),
                newId: host.newId,
                stored: ({ id, backupDir, existed }) => {
                  const files: ProviderApplyFile[] = [{ path: subject.path, existed, backupDir }];
                  host.store.run(
                    `INSERT INTO providers_applies (id, approval_id, project_id, probe_id, provider, model, state,
                     created_at, files, message) VALUES (?, ?, ?, ?, ?, ?, 'checking', ?, ?, ?)`,
                    id,
                    approval.id,
                    subject.projectId,
                    subject.probeId,
                    subject.provider,
                    subject.model,
                    host.now(),
                    JSON.stringify(files),
                    "Written; checking it through Pi",
                  );
                },
                settled: (id, state, message) => {
                  host.store.run(
                    "UPDATE providers_applies SET state = ?, message = ? WHERE id = ?",
                    state,
                    message,
                    id,
                  );
                  host.log.info("Provider apply settled", {
                    id,
                    provider: subject.provider,
                    state,
                  });
                },
              },
              subject,
              approval,
            ),
          );
          applying = run.catch(() => undefined);
          return run;
        },
      });

      // `POST /api/providers/probes` with `{ projectId, manifest }`: probe the manifest at that path in the project's
      // artifacts. A body that is not that request is 400; an unknown project or manifest 404; a manifest that does
      // not read 422 `bad_manifest`; a key file that cannot be read, or holds more than one line of plain text, 422
      // `provider_key_missing` or `provider_key_invalid`, naming the ref and never the key.
      host.routes.post("/probes", async (c) => {
        const request = parseJsonBody(ProviderProbeRequest, await c.req.text(), "provider probe");
        const probe = await providers.probe(request.projectId, request.manifest);
        // A failed probe is a stored answer, not an error: the checks say what was wrong.
        return c.json({ probe }, 201);
      });

      // `GET /api/providers/probes/:id` answers that stored probe, or 404 `probe_not_found`.
      host.routes.get("/probes/:id", async (c) => c.json({ probe: findProbe(c.req.param("id")) }));

      // `GET /api/providers/applies`: every apply, newest first. `GET /api/providers/applies/:id`: one, or 404.
      host.routes.get("/applies", async (c) =>
        c.json({
          applies: host.store
            .all<ApplyRow>("SELECT * FROM providers_applies ORDER BY created_at DESC, id DESC")
            .map(applyViewOf),
        }),
      );
      host.routes.get("/applies/:id", async (c) => c.json({ apply: findApply(c.req.param("id")) }));
    },
  };
}

export const providersModule = createProvidersModule();
