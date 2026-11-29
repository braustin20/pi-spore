import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ArtifactsKey } from "@pi-spore/mod-artifacts/server";
import { ApiError, type ServerModule } from "@pi-spore/module-api";
import {
  type ProviderCheck,
  type ProviderManifest,
  type ProviderProbe,
  ProviderProbeRequest,
  parseJsonBody,
  parseProviderManifest,
} from "@pi-spore/shared";
import { type Providers, ProvidersKey } from "./contract.js";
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
];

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
}

/** The `secretRef` form that names a key file in pi-spore's providers folder (ADR 0204, decision 3). */
const KEY_PREFIX = "file:~/.pi-spore/providers/";

/** What a header value holds verbatim: printable ASCII, so a line break never reaches a request. */
const HEADER_SAFE = /^[ -~]+$/;

/**
 * The provider probe (ADR 0205, decisions 1 and 2, card Hermes 3.2). It reads the manifest from the project
 * artifacts, resolves the key the manifest names, runs every readiness check, and stores the result. It changes no
 * config: applying a provider is a later slice, behind the user's yes on Home.
 */
export function createProvidersModule(options: ProvidersModuleOptions = {}): ServerModule {
  const timeoutMs = options.timeoutMs ?? 60_000;
  return {
    id: "providers",
    // A probe reads a project artifact, so the projects module comes first.
    requires: ["projects", "artifacts"],
    core: false,
    setup(host) {
      host.store.migrate("providers", MIGRATIONS);
      const artifacts = host.use(ArtifactsKey);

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
        const name = secretRef.slice(KEY_PREFIX.length, -".key".length);
        const missing = () =>
          new ApiError(
            422,
            "provider_key_missing",
            `No provider key at ${secretRef}: put the key in that file and probe again`,
          );
        const text = await readFile(join(host.home.root, "providers", `${name}.key`), "utf8").catch(
          () => {
            throw missing();
          },
        );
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

      const providers: Providers = {
        async probe(projectId: string, manifestPath: string): Promise<ProviderProbe> {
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
          return findProbe(probe.id);
        },
      };
      host.provide(ProvidersKey, providers);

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
    },
  };
}

export const providersModule = createProvidersModule();
