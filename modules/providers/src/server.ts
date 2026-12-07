import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { ArtifactsKey } from "@pi-spore/mod-artifacts/server";
import { ApprovalsKey } from "@pi-spore/mod-attention/server";
import { BridgeKey } from "@pi-spore/mod-bridge/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, type ServerModule } from "@pi-spore/module-api";
import {
  type Approval,
  type ProviderApply,
  type ProviderApplyFile,
  type ProviderApplyState,
  ProviderApplySubject,
  type ProviderCheck,
  type ProviderManifest,
  type ProviderProbe,
  ProviderProbeRequest,
  ProviderRouteSubject,
  parseJsonBody,
  parseProviderManifest,
} from "@pi-spore/shared";
import { applyProvider, listedByPi, type PiCommand } from "./apply.js";
import { type Providers, ProvidersKey } from "./contract.js";
import {
  APPLY_BACKUP,
  entryOf,
  errnoOf,
  existingProvider,
  insertModel,
  insertProvider,
  modelOf,
  readConfigFile,
  redactedDiff,
  sha256Of,
} from "./pi-config.js";
import { type ProbeOutcome, probeProvider } from "./probe.js";
import { rollbackApply } from "./rollback.js";
import { routeProvider, routeSubjectOf } from "./route.js";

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
  // Yes 2 (ADR 0205, decision 7): when the user's second yes routed to the provider. NULL when it did not.
  // Migrations go by position, so a new one always goes last.
  "ALTER TABLE providers_applies ADD COLUMN routed_at INTEGER",
  // Rollback (ADR 0205, decision 8): when the user rolled the apply and its route back. NULL when they did not.
  "ALTER TABLE providers_applies ADD COLUMN rolled_back_at INTEGER",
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
  routed_at: number | null;
  rolled_back_at: number | null;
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
  ...(row.routed_at === null ? {} : { routedAt: row.routed_at }),
  ...(row.rolled_back_at === null ? {} : { rolledBackAt: row.rolled_back_at }),
});

const PROVIDER_APPLY = "provider-apply";
const PROVIDER_ROUTE = "provider-route";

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
 * The provider probe, apply, route, and rollback (ADR 0205, decisions 1 to 9, card Hermes 3.2). The probe reads the
 * manifest from the project artifacts, resolves the key the manifest names, runs every readiness check, and stores
 * the result. A proposal files a `provider-apply` approval with the exact `models.json` change; only the user's
 * approve writes it, checks it through Pi, and restores the backup when a check fails. An apply that ended `applied`
 * files a second approval, `provider-route`, whose approve adds the model to the router's local targets in
 * `<pi-spore home>/settings.json`. One user action rolls an apply and its route back to what each file held before.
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
      const piCommand = options.pi ?? { command: "pi", args: [] };
      const piTimeoutMs = options.piTimeoutMs ?? 180_000;
      // The router's own file, which only the second yes changes (ADR 0205, decision 7).
      const settingsPath = join(host.home.root, "settings.json");
      const appliesDir = join(host.home.root, "providers", "applies");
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
          const file = await readConfigFile(modelsPath);
          const existing = existingProvider(file, manifest);
          if (existing) {
            // Pi starts from its own model list, and a models.json entry for a model Pi already has replaces that
            // entry and the cost and compatibility metadata Pi holds for it. So only a model Pi does not list is an
            // addition, and only Pi itself can say that: the file is not the whole list.
            const listed = await listedByPi(
              { exec: host.exec, pi: piCommand, piTimeoutMs, agentDir },
              manifest.id,
              manifest.model,
            );
            if (listed === undefined) {
              throw new ApiError(
                422,
                "provider_list_failed",
                `pi --list-models did not answer, so pi-spore cannot tell whether Pi already has ${manifest.id}/${manifest.model}: fix Pi and propose again`,
              );
            }
            if (listed) {
              throw new ApiError(
                409,
                "provider_model_exists",
                `Pi already has ${manifest.id}/${manifest.model} in its own list, where this change would replace it: pi-spore does not change it`,
              );
            }
          }
          const entry = entryOf(
            manifest,
            manifest.secretRef === "none" ? undefined : keyPathOf(manifest.secretRef),
          );
          const after = existing
            ? insertModel(file, manifest.id, modelOf(entry))
            : insertProvider(file, manifest.id, entry);
          const subject: ProviderApplySubject = {
            projectId,
            manifestPath: request.manifest,
            probeId: probe.id,
            provider: manifest.id,
            model: manifest.model,
            path: modelsPath,
            baseSha256: sha256Of(file.bytes),
            entry,
            ...(existing ? { existing: true } : {}),
            tested: {
              contextWindow: manifest.tested.contextWindow,
              concurrency: manifest.tested.concurrency,
            },
            healthUrl: manifest.health.url,
            diff: redactedDiff(file, after),
          };
          const approval = approvals.file(caller, {
            kind: PROVIDER_APPLY,
            title: existing
              ? `Add model ${manifest.model} to existing provider ${manifest.id} in Pi`
              : `Add provider ${manifest.id} (${manifest.model}) to Pi`,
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

      // One config write at a time: two approves of the same file, or a rollback during one, would each back it up
      // and write it.
      let changing: Promise<unknown> = Promise.resolve();
      const oneAtATime = <T>(work: () => Promise<T>): Promise<T> => {
        const run = changing.then(work);
        changing = run.catch(() => undefined);
        return run;
      };

      const applyStateOf = (id: string): ProviderApplyState => {
        const row = host.store.get<{ state: ProviderApplyState }>(
          "SELECT state FROM providers_applies WHERE id = ?",
          id,
        );
        if (!row) throw new ApiError(404, "apply_not_found", `No provider apply ${id}`);
        return row.state;
      };

      /**
       * Yes 2 (ADR 0205, decision 7): after an apply ended `applied`, file the route approval for the same asking
       * agent and workspace. Filing writes no file. When the change cannot be built, the apply still ends `applied`
       * and its message says the route was not filed, so neither the user nor the agent reads a routing that did not
       * happen.
       */
      const fileRouteApproval = async (
        applyId: string,
        message: string,
        subject: ProviderApplySubject,
        approval: Approval,
      ): Promise<string> => {
        if (applyStateOf(applyId) !== "applied") return message;
        try {
          // The target comes from the apply subject, which holds what the probe tested and what the user said yes
          // to. The manifest artifact is a project file any agent can rewrite, so it is not read here.
          const file = await readConfigFile(settingsPath).catch((error: unknown) => {
            throw new ApiError(
              422,
              "provider_config_unreadable",
              `pi-spore could not read ${settingsPath}${errnoOf(error)}`,
            );
          });
          const route = routeSubjectOf(applyId, subject, file);
          const { contextWindow, concurrency } = route.target;
          approvals.file(
            { agentId: approval.agentId, workspaceId: approval.workspaceId },
            {
              kind: PROVIDER_ROUTE,
              title: `Route spore/auto to ${route.target.model} as a local target`,
              reason: `Added ${subject.provider}/${subject.model} to Pi and probed it: the probe tested a ${contextWindow} token context window with ${concurrency} ${concurrency === 1 ? "session" : "sessions"} at once. Approving adds the target to "router.localTargets" in ${settingsPath} and keeps every other byte of that file; until then pi-spore routes to nothing new.`,
              subject: route,
            },
          );
          return message;
        } catch (error) {
          // pi-spore's own words: the ApiError's message, which names what broke, or a plain phrase. Never a file's
          // content, and never a file this change did not read.
          const said =
            error instanceof ApiError ? error.message : "pi-spore could not build the change";
          const text = `${message} It did not file the route approval: ${said}`;
          host.store.run("UPDATE providers_applies SET message = ? WHERE id = ?", text, applyId);
          host.log.warn("Provider route approval was not filed", {
            applyId,
            provider: subject.provider,
          });
          return text;
        }
      };

      approvals.register({
        kind: PROVIDER_APPLY,
        subject: ProviderApplySubject,
        approve: (subject, approval) =>
          oneAtATime(async () => {
            let applyId = "";
            const message = await applyProvider(
              {
                exec: host.exec,
                pi: piCommand,
                piTimeoutMs,
                agentDir,
                appliesDir,
                newId: host.newId,
                stored: ({ id, backupDir, existed }) => {
                  applyId = id;
                  const files: ProviderApplyFile[] = [
                    {
                      path: subject.path,
                      existed,
                      backupDir,
                      beforeName: existed ? APPLY_BACKUP.before : APPLY_BACKUP.absent,
                      afterName: APPLY_BACKUP.after,
                    },
                  ];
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
            );
            return fileRouteApproval(applyId, message, subject, approval);
          }),
      });

      // Yes 2 (ADR 0205, decisions 7 and 9): only this approve writes `settings.json`.
      approvals.register({
        kind: PROVIDER_ROUTE,
        subject: ProviderRouteSubject,
        approve: (subject, approval) =>
          oneAtATime(() =>
            routeProvider(
              {
                appliesDir,
                applyState: applyStateOf,
                routed: (file) => {
                  const { files } = findApply(subject.applyId);
                  // A second approve of the same route replaces its entry rather than listing the file twice.
                  host.store.run(
                    "UPDATE providers_applies SET files = ?, routed_at = ? WHERE id = ?",
                    JSON.stringify([...files.filter((entry) => entry.path !== file.path), file]),
                    host.now(),
                    subject.applyId,
                  );
                },
                unrouted: (applyId) => {
                  const { files } = findApply(applyId);
                  host.store.run(
                    "UPDATE providers_applies SET files = ?, routed_at = NULL WHERE id = ?",
                    JSON.stringify(files.filter((entry) => entry.path !== settingsPath)),
                    applyId,
                  );
                },
              },
              subject,
              approval,
            ),
          ),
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

      // `POST /api/providers/applies/:id/rollback` (the user's token only: no bridge route and no tool, ADR 0205
      // decision 9): put every file the apply and its route wrote back to the bytes from before it. An apply in
      // another state has nothing to undo, and a file someone edited afterwards is refused by name, so pi-spore never
      // undoes that edit.
      host.routes.post("/applies/:id/rollback", async (c) => {
        const id = c.req.param("id");
        const apply = await oneAtATime(async () => {
          const message = await rollbackApply(findApply(id));
          host.store.run(
            "UPDATE providers_applies SET state = 'rolled_back', message = ?, rolled_back_at = ? WHERE id = ?",
            message,
            host.now(),
            id,
          );
          return findApply(id);
        });
        return c.json({ apply });
      });
    },
  };
}

export const providersModule = createProvidersModule();
