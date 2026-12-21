import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { ApiError } from "@pi-spore/module-api";
import {
  type AgentModel,
  CATALOG_API,
  catalogModels,
  type ModelServerFailure,
  ModelServerIds,
  type ModelServerList,
  ModelServerSnapshot,
  type ModelServerState,
  type ModelServerView,
  modelServerBaseUrl,
  modelServerView,
  type TrustedModelServer,
} from "@pi-spore/shared";
import Type from "typebox";
import { Check } from "typebox/value";

const OpenAIList = Type.Object({
  object: Type.Literal("list"),
  data: Type.Array(
    Type.Object({ id: Type.String(), object: Type.Optional(Type.Literal("model")) }),
  ),
});

async function discover(
  home: string,
  { endpoint, secretRef }: TrustedModelServer,
): Promise<string[] | ModelServerFailure> {
  let key: string | undefined;
  if (secretRef && secretRef !== "none") {
    try {
      key = (await readFile(join(home, "providers", basename(secretRef)), "utf8")).trim();
    } catch {
      return "key";
    }
    if (!/^[ -~]+$/.test(key)) return "key";
  }

  const signal = AbortSignal.timeout(10_000);
  const chunks: Uint8Array[] = [];
  try {
    const response = await fetch(`${modelServerBaseUrl(endpoint)}/models`, {
      method: "GET",
      headers: key ? { authorization: `Bearer ${key}` } : {},
      redirect: "manual",
      cache: "no-store",
      signal,
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      return "http";
    }
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > 2 * 1024 * 1024) return "oversized";
      chunks.push(chunk);
    }
  } catch {
    return signal.aborted ? "timeout" : "network";
  }

  try {
    const body: unknown = JSON.parse(
      new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)),
    );
    if (!Check(OpenAIList, body)) return "invalid";
    const ids = body.data.map(({ id }) => id);
    if (!Check(ModelServerIds, ids) || (key && ids.some((id) => id.includes(key))))
      return "invalid";
    return ids;
  } catch {
    return "invalid";
  }
}

interface Refresh {
  again: boolean;
  done: Promise<ModelServerView>;
}

export class ModelCatalog {
  private readonly path: string;
  private current?: ModelServerSnapshot;
  private readonly pending = new Map<TrustedModelServer, Refresh>();

  constructor(
    private readonly home: string,
    private readonly now: () => number,
  ) {
    this.path = join(home, "model-servers.json");
  }

  private snapshot(): ModelServerSnapshot {
    if (this.current) return this.current;
    try {
      const value: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      if (!Check(ModelServerSnapshot, value)) throw new Error();
      this.current = value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new ApiError(422, "invalid_catalog", "Cannot read a valid model-servers.json");
      }
      this.current = { version: 1, generation: 0, servers: [] };
    }
    return this.current;
  }

  // Only discovery yields. Each commit replaces one entry in the latest snapshot, never a pre-fetch copy.
  private saveServers(servers: ModelServerState[], removed = this.snapshot().removed ?? []) {
    this.writeSnapshot({
      version: 1,
      generation: this.snapshot().generation + 1,
      servers,
      removed,
    });
  }

  private writeSnapshot(next: ModelServerSnapshot) {
    const temp = `${this.path}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
      renameSync(temp, this.path);
    } catch {
      rmSync(temp, { force: true });
      throw new ApiError(500, "catalog_write_failed", "Cannot save model-servers.json");
    }
    this.current = next;
  }

  private find(name: string) {
    const server = this.snapshot().servers.find(({ config }) => config.name === name);
    if (!server) throw new ApiError(404, "unknown_model_server", "Unknown model server");
    return server;
  }

  list(): ModelServerList {
    const { generation, servers } = this.snapshot();
    const now = this.now();
    return { generation, servers: servers.map((server) => modelServerView(server, now)) };
  }

  releaseManualNames(models: readonly AgentModel[]) {
    const snapshot = this.snapshot();
    if (!snapshot.removed?.length) return;
    const names = new Set(models.map((model) => model.provider));
    const remaining = snapshot.removed.filter((name) => !names.has(name));
    // Reclaiming a manual name must not invalidate a concurrent sync of the unchanged managed models.
    if (remaining.length !== snapshot.removed.length)
      this.writeSnapshot({ ...snapshot, removed: remaining });
  }

  project(models: readonly (AgentModel & { api?: string })[]): AgentModel[] {
    const { servers } = this.list();
    const names = new Set(servers.map(({ config }) => config.name));
    return [
      ...models.filter((model) => model.api !== CATALOG_API && !names.has(model.provider)),
      ...servers.flatMap((server) =>
        catalogModels(server).map(
          (model): AgentModel => ({
            ...model,
            thinkingLevels: ["off"],
          }),
        ),
      ),
    ];
  }

  /** Unknown manual references remain legal. Removed aliases are not manual overrides. */
  selection(ref: string | null): TrustedModelServer | undefined {
    if (!ref) return;
    const name = ref.slice(0, ref.indexOf("/"));
    const server = this.list().servers.find((s) => s.config.name === name);
    if (!server && !this.snapshot().removed?.includes(name)) return;
    if (!server?.selectableIds.includes(ref.slice(name.length + 1)))
      throw new ApiError(
        422,
        "model_unavailable",
        `${ref} is not available. Refresh models or choose another model.`,
      );
    return server.config;
  }

  add(config: TrustedModelServer, models: readonly AgentModel[]) {
    const { servers } = this.snapshot();
    if (
      servers.some((s) => s.config.name === config.name) ||
      models.some((m) => m.provider === config.name)
    ) {
      throw new ApiError(409, "provider_in_use", "Choose an unused provider name");
    }
    this.saveServers(
      [...servers, { config }],
      this.snapshot().removed?.filter((name) => name !== config.name),
    );
    return this.refresh(config.name, true);
  }

  remove(name: string) {
    const server = this.find(name);
    this.saveServers(
      this.snapshot().servers.filter((s) => s !== server),
      [...(this.snapshot().removed ?? []), name],
    );
    return this.list();
  }

  refresh(name: string, force: boolean): Promise<ModelServerView> {
    const server = this.find(name);
    const { config } = server;
    const active = this.pending.get(config);
    if (active) {
      if (force) active.again = true;
      return active.done;
    }
    const view = modelServerView(server, this.now());
    if (!force && !view.stale) return Promise.resolve(view);

    const refresh: Refresh = {
      again: false,
      done: Promise.resolve().then(() => this.runRefresh(server, refresh)),
    };
    this.pending.set(config, refresh);
    return refresh.done;
  }

  private async runRefresh(server: ModelServerState, refresh: Refresh): Promise<ModelServerView> {
    const { config } = server;
    let latest = server;
    try {
      do {
        refresh.again = false;
        const result = await discover(this.home, config);
        // A re-add has a new config object even when the name and endpoint are identical.
        if (this.find(config.name).config !== config) {
          throw new ApiError(409, "server_replaced", "Model server was replaced during refresh");
        }
        const at = this.now();
        latest = Array.isArray(result)
          ? { config, lastSuccess: { at, ids: result } }
          : { ...latest, failure: { at, reason: result } };
        this.saveServers(this.snapshot().servers.map((s) => (s.config === config ? latest : s)));
      } while (refresh.again);
      return modelServerView(latest, this.now());
    } finally {
      this.pending.delete(config);
    }
  }
}
