import {
  createInterfaceBroker,
  type EventHub,
  type Exec,
  type HomePaths,
  type Logger,
  resolveModules,
  type ServerModule,
  type Store,
} from "@pi-spore/module-api";
import { Hono } from "hono";
import Type from "typebox";
import type { AgentTokenStore } from "./agent-tokens.js";
import type { RemoteAccess } from "./guards.js";
import type { JobService } from "./jobs.js";
import { createSettings } from "./settings.js";
import type { SocketRouter } from "./sockets.js";

export interface HostServices {
  events: EventHub;
  log: Logger;
  store: Store;
  home: HomePaths;
  exec: Exec;
  now: () => number;
  newId: () => string;
  /** The server's base URL, for agent processes. */
  url: string;
  agentTokens: AgentTokenStore;
  /** WebSocket routes; each module adds its own through `host.sockets`. */
  sockets: SocketRouter;
  jobs: JobService;
}

export interface SetUpModule {
  id: string;
  routes: Hono;
}

/**
 * Validates the registry and sets modules up in dependency order. Any registry error stops startup: a server with a
 * half-valid module set would fail later in harder-to-read ways.
 */
export async function setupModules(
  registry: readonly ServerModule[],
  disabled: readonly string[],
  services: HostServices,
): Promise<{ modules: SetUpModule[]; remoteAccess: RemoteAccess }> {
  const ordered = resolveModules(registry, disabled);
  const { store } = services;
  const hasTable = (name: string) =>
    !!store.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?", name);
  for (const module of registry) {
    if (!module.retirementBlocker) continue;
    const blocker = module.retirementBlocker({ store, hasTable });
    if (
      blocker ||
      store.get(
        "SELECT 1 FROM core_jobs WHERE kind GLOB ? AND state NOT IN ('done', 'cancelled')",
        `${module.id}.*`,
      )
    ) {
      throw new Error(
        `Unresolved ${module.id} ${blocker ?? "job"}. Resolve it with the previous version of pi-spore and retry.`,
      );
    }
  }
  const broker = createInterfaceBroker();
  const result: SetUpModule[] = [];
  const settings = createSettings(services.home.root);
  // Read once at startup: a restart applies a change, so a running server never widens access on its own.
  const hostsSetting = settings.declare({
    key: "server.allowedHosts",
    schema: Type.Array(Type.String({ minLength: 1 }), {
      title: "Allowed hosts",
      description:
        "Tailnet host names, such as box.tail1234.ts.net, that pi-spore answers for through tailscale serve. Empty means only this computer can open pi-spore. Needs allowed logins too: with hosts set and no logins, the whole server refuses to start, even on this computer. A wrong value can lock you out of phone access. Applies after a restart.",
    }),
    default: [] as string[],
    scope: "global",
  });
  const loginsSetting = settings.declare({
    key: "server.allowedLogins",
    schema: Type.Array(Type.String({ minLength: 1 }), {
      title: "Allowed logins",
      description:
        "Tailscale logins, such as me@example.com, that may open pi-spore from the allowed hosts. Anyone else is refused. Required when allowed hosts is set: add a login before you restart with hosts set, or the server will not start. A wrong value can lock you out of phone access. Applies after a restart.",
    }),
    default: [] as string[],
    scope: "global",
  });
  const startedListeners: (() => Promise<void> | void)[] = [];
  // Core owns core_idempotency, so modules prune it through the host and never query it.
  const pruneResponses = (before: number): number =>
    services.store.run("DELETE FROM core_idempotency WHERE created_at < ?", before).changes;
  for (const module of ordered) {
    const routes = new Hono();
    await module.setup({
      ...broker.forModule(module),
      ...services,
      routes,
      sockets: services.sockets.forModule(module.id),
      jobs: services.jobs.forModule(module.id),
      settings,
      onStarted: (listener) => {
        startedListeners.push(listener);
      },
      pruneResponses,
    });
    result.push({ id: module.id, routes });
  }
  // Every key is declared by now, so a bad settings file stops startup here.
  const resolved = await settings.finishDeclaring();
  const remoteAccess: RemoteAccess = {
    allowedHosts: resolved.get(hostsSetting).value,
    allowedLogins: resolved.get(loginsSetting).value,
  };
  // An allowed host with no login would refuse every request; a clear error beats a silent lockout.
  if (remoteAccess.allowedHosts.length > 0 && remoteAccess.allowedLogins.length === 0) {
    throw new Error(
      "server.allowedHosts is set but server.allowedLogins is empty; add the Tailscale logins that may connect",
    );
  }
  // Every kind is defined by now, so jobs of a disabled module are the only ones left untouched.
  services.jobs.resume();
  for (const listener of startedListeners) {
    try {
      await listener();
    } catch (error) {
      services.log.error("A start listener failed", { error: String(error) });
    }
  }
  return { modules: result, remoteAccess };
}
