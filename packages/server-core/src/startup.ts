import {
  createInterfaceBroker,
  type EventHub,
  type Exec,
  type HomePaths,
  type Logger,
  resolveModules,
  type ServerModule,
  type SqlValue,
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
  retireSupervisionState(store, services.now, services.log);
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

const RETIREMENT_MARKER = "supervision-retired";

/**
 * Settles leftover active supervision state in upgraded databases without dropping historical tables.
 */
export function retireSupervisionState(store: Store, now: () => number, log: Logger): void {
  const hasTable = (name: string) =>
    !!store.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?", name);
  const columnsOf = (table: string) =>
    new Set(store.all<{ name: string }>(`PRAGMA table_info(${table})`).map((col) => col.name));

  const summary = store.transaction(() => {
    const migrationsPresent = hasTable("core_migrations");
    if (
      migrationsPresent &&
      store.get("SELECT 1 FROM core_migrations WHERE module = ? AND version = 1", RETIREMENT_MARKER)
    ) {
      return undefined;
    }
    const at = now();
    const jobsCancelled = store.run(
      `UPDATE core_jobs
       SET state = 'cancelled', run_at = NULL, started_at = NULL, updated_at = ?
       WHERE kind GLOB 'supervision*.*' AND state NOT IN ('done', 'cancelled')`,
      at,
    ).changes;

    const pqCols = hasTable("attention_project_questions")
      ? columnsOf("attention_project_questions")
      : new Set<string>();
    const hasOrdinaryInquiries =
      pqCols.has("assignment") && pqCols.has("inquiry") && pqCols.has("delivery_id");

    let deliveryJobsCancelled = 0;
    let deliveriesRemoved = 0;
    if (hasTable("agents_deliveries")) {
      const deliveryCols = columnsOf("agents_deliveries");
      if (deliveryCols.has("id") && deliveryCols.has("state") && deliveryCols.has("options")) {
        const selectJob = deliveryCols.has("job_id") ? "job_id" : "NULL AS job_id";
        const excludeOrdinary = hasOrdinaryInquiries
          ? `AND id NOT IN (
               SELECT delivery_id FROM attention_project_questions
               WHERE assignment IS NULL AND inquiry = 1 AND state IN ('pending', 'answered')
                 AND delivery_id IS NOT NULL
             )`
          : "";
        const stale = store.all<{ id: string; job_id: string | null }>(
          `SELECT id, ${selectJob} FROM agents_deliveries
           WHERE state = 'pending' AND json_valid(options) = 1
             AND json_extract(options, '$.assigned') = 1
           ${excludeOrdinary}`,
        );
        for (const row of stale) {
          if (row.job_id !== null) {
            deliveryJobsCancelled += store.run(
              `UPDATE core_jobs
               SET state = 'cancelled', run_at = NULL, started_at = NULL, updated_at = ?
               WHERE id = ? AND state NOT IN ('done', 'cancelled')`,
              at,
              row.job_id,
            ).changes;
          }
          deliveriesRemoved += store.run(
            "DELETE FROM agents_deliveries WHERE id = ?",
            row.id,
          ).changes;
        }
      }
    }

    let assignedQuestionsCleared = 0;
    if (pqCols.has("assignment") && pqCols.has("delivery_id")) {
      assignedQuestionsCleared = store.run(
        `UPDATE attention_project_questions
         SET delivery_id = NULL
         WHERE assignment IS NOT NULL AND delivery_id IS NOT NULL`,
      ).changes;
    }

    let approvalsDeclined = 0;
    if (hasTable("attention_approvals")) {
      const approvalCols = columnsOf("attention_approvals");
      if (
        approvalCols.has("kind") &&
        approvalCols.has("state") &&
        approvalCols.has("outcome") &&
        approvalCols.has("decided_at")
      ) {
        approvalsDeclined = store.run(
          `UPDATE attention_approvals
           SET state = 'declined', outcome = 'Supervision was removed from pi-spore.', decided_at = ?
           WHERE kind IN ('supervision-plan', 'non-code-result') AND state = 'open'`,
          at,
        ).changes;
      }
    }

    let questionsClosed = 0;
    if (hasTable("attention_questions") && hasTable("attention_supervised_decisions")) {
      const questionCols = columnsOf("attention_questions");
      const decisionCols = columnsOf("attention_supervised_decisions");
      if (questionCols.has("id") && questionCols.has("state") && decisionCols.has("home_id")) {
        const filter = decisionCols.has("linked")
          ? `id IN (SELECT home_id FROM attention_supervised_decisions WHERE linked = 0)
             AND id NOT IN (SELECT home_id FROM attention_supervised_decisions WHERE linked = 1)`
          : decisionCols.has("affected")
            ? "id IN (SELECT home_id FROM attention_supervised_decisions WHERE affected IS NOT NULL)"
            : undefined;
        if (filter) {
          questionsClosed = store.run(
            `UPDATE attention_questions SET state = 'closed' WHERE state = 'open' AND ${filter}`,
          ).changes;
        }
      }
    }

    let runsPaused = 0;
    if (hasTable("pipelines_runs")) {
      const runCols = columnsOf("pipelines_runs");
      const matches: string[] = [];
      if (hasTable("supervision_dispatch_runs")) {
        matches.push("id IN (SELECT runId FROM supervision_dispatch_runs)");
      }
      for (const column of ["return_id", "return_error", "round_action"] as const) {
        if (runCols.has(column)) matches.push(`${column} IS NOT NULL`);
      }
      const sets: string[] = [];
      const dirty: string[] = [];
      const params: SqlValue[] = [];
      if (runCols.has("paused_at")) {
        sets.push("paused_at = COALESCE(paused_at, ?)");
        dirty.push("paused_at IS NULL");
        params.push(at);
      }
      for (const column of ["return_id", "return_error", "round_action"] as const) {
        if (runCols.has(column)) {
          sets.push(`${column} = NULL`);
          dirty.push(`${column} IS NOT NULL`);
        }
      }
      if (matches.length > 0 && sets.length > 0) {
        runsPaused = store.run(
          `UPDATE pipelines_runs
           SET ${sets.join(", ")}
           WHERE state IN ('running', 'waiting_user')
             AND (${matches.join(" OR ")})
             AND (${dirty.join(" OR ")})`,
          ...params,
        ).changes;
      }
    }

    let prWatchesNeutralized = 0;
    let prWatchJobsCancelled = 0;
    const wsColOf = (table: string): string | undefined => {
      if (!hasTable(table)) return undefined;
      const cols = columnsOf(table);
      if (cols.has("workspace_id")) return "workspace_id";
      if (cols.has("workspaceId")) return "workspaceId";
      return undefined;
    };
    const prSources: string[] = [];
    for (const table of ["github_pr_publications", "github_pr_holds"] as const) {
      const col = wsColOf(table);
      if (col) prSources.push(`SELECT ${col} FROM ${table}`);
    }
    if (prSources.length > 0 && hasTable("github_pr_prs")) {
      const prCols = columnsOf("github_pr_prs");
      if (
        prCols.has("workspace_id") &&
        prCols.has("watch_state") &&
        prCols.has("merge_when_ready")
      ) {
        const match = prSources.join(" UNION ");
        prWatchesNeutralized = store.run(
          `UPDATE github_pr_prs
           SET watch_state = 'off', merge_when_ready = 0
           WHERE workspace_id IN (${match})
             AND (watch_state != 'off' OR merge_when_ready != 0)`,
        ).changes;
        prWatchJobsCancelled = store.run(
          `UPDATE core_jobs
           SET state = 'cancelled', run_at = NULL, started_at = NULL, updated_at = ?
           WHERE kind = 'github-pr.watch'
             AND state NOT IN ('done', 'cancelled')
             AND key IN (${match})`,
          at,
        ).changes;
      }
    }

    if (migrationsPresent) {
      store.run(
        "INSERT INTO core_migrations (module, version, applied_at) VALUES (?, 1, ?)",
        RETIREMENT_MARKER,
        at,
      );
    }

    return {
      jobsCancelled,
      deliveryJobsCancelled,
      deliveriesRemoved,
      assignedQuestionsCleared,
      approvalsDeclined,
      questionsClosed,
      runsPaused,
      prWatchesNeutralized,
      prWatchJobsCancelled,
    };
  });

  if (summary && Object.values(summary).some((count) => count > 0)) {
    log.info("Retired legacy supervision state", summary);
  }
}
