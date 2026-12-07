import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Agents } from "@pi-spore/mod-agents/server";
import type { Pipelines } from "@pi-spore/mod-pipelines/server";
import type { Workspaces } from "@pi-spore/mod-workspaces/server";
import type { ServerHost } from "@pi-spore/module-api";
import { loadSettings, readRecords } from "@pi-spore/router";
import {
  type CallValues,
  insertCall,
  isLocal,
  keepCutoff,
  projectOf,
  routingSize,
  rungOf,
  turnOf,
} from "./model-calls.js";
import { count, listDir, type SessionSeen, sessionMessages } from "./tokens.js";

/** Marks a done backfill, so it never runs again (jobs that ended are pruned, so the job list cannot tell). */
export const STATE_MIGRATION =
  "CREATE TABLE usage_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)";
/** A new key makes a server that ran the first backfill run it once more, to fill the cost column. */
export const BACKFILL_KEY = "model-calls-backfill-2";
/** The first backfill's mark: a server that has it gets a pass that only fills costs. */
const FIRST_BACKFILL_KEY = "model-calls-backfill";

export interface BackfillTotal {
  files: number;
  /** Rows added. */
  rows: number;
  /** Rows that had no cost and got one from the session file. */
  costs: number;
  /** Messages and lines left out: not JSON, no usage or times, past the keep window, or a pass that adds no row. */
  skipped: number;
  /** The size of `usage_model_calls` and its indexes after the backfill. */
  bytes: number;
}

/** The largest time a Date holds, in ms. */
const MAX_DATE = 8.64e15;

const vanished = (error: NodeJS.ErrnoException): undefined => {
  if (error.code === "ENOENT") return undefined;
  throw error;
};

/** A message read back from a session file, as far as the backfill reads it. Every field is checked before use. */
interface SessionCall {
  role?: unknown;
  provider?: unknown;
  model?: unknown;
  timestamp?: unknown;
  durationMs?: unknown;
  thinkingLevel?: unknown;
  stopReason?: unknown;
  errorMessage?: unknown;
  usage?: { [field: string]: unknown };
}

/** The dollars a session message reports, null when it has no finite `usage.cost.total`. */
const costOf = (usage: { [field: string]: unknown }): number | null => {
  const total = (usage.cost as { total?: unknown } | undefined)?.total;
  return typeof total === "number" && Number.isFinite(total) ? total : null;
};

/**
 * The cost of a message whose row exists already: only a row with no cost gets one, and no other column moves.
 * Nothing happens when the message reports no price, or no row of it is still without one.
 */
const fillCost = (
  host: ServerHost,
  sessionFile: string,
  startedAt: number,
  cost: number | null,
): number =>
  cost === null
    ? 0
    : host.store.run(
        `UPDATE usage_model_calls SET cost = ?
         WHERE session_file = ? AND started_at = ? AND cost IS NULL`,
        cost,
        sessionFile,
        startedAt,
      ).changes;

/**
 * The cost of a chat's rows that have none, read from the session files named on them. Retention deletes a chat's
 * session file, so a caller runs this while the file is still on disk. It returns the rows it priced.
 */
export async function fillCostsOfChat(host: ServerHost, agentId: string): Promise<number> {
  const files = host.store
    .all<{ session_file: string }>(
      `SELECT DISTINCT session_file FROM usage_model_calls
       WHERE agent_id = ? AND cost IS NULL AND session_file IS NOT NULL`,
      agentId,
    )
    .map((row) => row.session_file);
  let costs = 0;
  for (const file of files) {
    // The chat may never have had a file, and retention can be the one taking it away.
    const text = await readFile(file, "utf8").catch(vanished);
    if (text === undefined) continue;
    const seen: SessionSeen = { skippedLines: 0 };
    for (const { message: raw } of sessionMessages(text, seen)) {
      const message = raw as SessionCall;
      const startedAt = message.timestamp;
      if (
        message.role !== "assistant" ||
        typeof startedAt !== "number" ||
        !Number.isInteger(startedAt) ||
        typeof message.usage !== "object" ||
        message.usage === null ||
        Array.isArray(message.usage)
      ) {
        continue;
      }
      costs += fillCost(host, file, startedAt, costOf(message.usage));
    }
  }
  return costs;
}

/**
 * Fills `usage_model_calls` from every assistant message in `<sessions>/<workspace id>/*.jsonl`, with
 * `backfilled = 1` and no first token or speeds. A message whose row exists already keeps every other column, and a
 * row with no cost yet gets one from the file, so it is safe to run again. A server that finished the first backfill
 * gets a pass that adds no row at all: usage that retention deleted stays deleted, and a day summed up under a
 * shorter keep window does not come back. A message past the raw keep window gets no row of its own for the same
 * reason. One transaction per file. Settings and routing decisions are read
 * once, runs once per workspace. It writes no marker and logs nothing: the job does both once its run is committed.
 */
export async function backfillModelCalls(
  host: ServerHost,
  deps: { agents: Agents; pipelines: Pipelines; workspaces: Workspaces },
  keepDays: number,
): Promise<BackfillTotal> {
  const cutoff = keepCutoff(host.now(), keepDays) ?? Number.NEGATIVE_INFINITY;
  const { tiers } = await loadSettings(host.home.root);
  // Only for its check: it refuses a FIFO, which the read would wait on forever.
  await routingSize(host.home.root);
  const { records } = await readRecords(host.home.root, Number.POSITIVE_INFINITY);
  const updateOnly =
    host.store.get("SELECT 1 FROM usage_state WHERE key = ?", FIRST_BACKFILL_KEY) !== undefined;
  const total = { files: 0, rows: 0, costs: 0, skipped: 0 };
  for (const workspaceId of await listDir(host.home.sessions)) {
    const dir = join(host.home.sessions, workspaceId);
    // Not through a link: it could lead to Pi's plain sessions, or to a file read under another name already.
    const folder = await lstat(dir).catch(vanished);
    if (!folder?.isDirectory()) continue;
    const names = (await listDir(dir)).filter((name) => name.endsWith(".jsonl"));
    if (names.length === 0) continue;
    const agents = new Map(
      deps.agents.sessionRoles(workspaceId).map((agent) => [agent.sessionFile, agent]),
    );
    const runs = deps.pipelines.runsOf(workspaceId);
    const projectId = projectOf(deps.workspaces, workspaceId);
    for (const name of names) {
      const path = join(dir, name);
      // Retention can delete the file between the list and the read. Any other error fails the run, so no file is
      // left out for good: the marker is written only after a run that read them all.
      const info = await lstat(path).catch(vanished);
      if (!info?.isFile()) continue;
      const text = await readFile(path, "utf8").catch(vanished);
      if (text === undefined) continue;
      total.files++;
      const agent = agents.get(path);
      const seen: SessionSeen = { skippedLines: 0 };
      const calls: CallValues[] = [];
      const past: { at: number; cost: number }[] = [];
      for (const { entry, message: raw } of sessionMessages(text, seen)) {
        const message = raw as SessionCall;
        if (message.role !== "assistant") continue;
        const { provider, model, timestamp: startedAt, usage, durationMs } = message;
        if (
          typeof provider !== "string" ||
          typeof model !== "string" ||
          typeof startedAt !== "number" ||
          !Number.isInteger(startedAt) ||
          // Out of the Date range, the prune could not name its day.
          Math.abs(startedAt) > MAX_DATE ||
          typeof usage !== "object" ||
          usage === null ||
          Array.isArray(usage) ||
          typeof message.stopReason !== "string"
        ) {
          total.skipped++;
          continue;
        }
        // Past the keep window, or a pass that adds no row: no row of its own, and a row that survived takes its cost.
        if (updateOnly || startedAt < cutoff) {
          total.skipped++;
          const cost = costOf(usage);
          if (cost !== null) past.push({ at: startedAt, cost });
          continue;
        }
        // Pi writes the entry when the message ends.
        const written =
          typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
        const cost = costOf(usage);
        calls.push({
          workspaceId,
          sessionFile: path,
          ...(agent ? { agentId: agent.agentId, role: agent.role, kind: agent.kind } : {}),
          provider,
          model,
          ...(typeof message.thinkingLevel === "string"
            ? { thinkingLevel: message.thinkingLevel }
            : {}),
          startedAt,
          endedAt:
            typeof durationMs === "number" && Number.isFinite(durationMs)
              ? startedAt + durationMs
              : Number.isNaN(written)
                ? startedAt
                : written,
          usage: {
            input: count(usage.input),
            output: count(usage.output),
            cacheRead: count(usage.cacheRead),
            cacheWrite: count(usage.cacheWrite),
            reasoning: count(usage.reasoning),
            ...(cost === null ? {} : { cost }),
          },
          stopReason: message.stopReason,
          ...(typeof message.errorMessage === "string"
            ? { errorMessage: message.errorMessage }
            : {}),
          projectId,
          turn: agent?.kind === "stage" ? turnOf(runs, agent.agentId, startedAt) : null,
          rung: agent ? rungOf(records, agent.agentId, startedAt) : null,
          local: isLocal(tiers, provider, model),
          backfilled: true,
        });
      }
      total.skipped += seen.skippedLines;
      const filled = host.store.transaction(() => {
        let rows = 0;
        let costs = 0;
        for (const call of calls) {
          if (insertCall(host, call)) {
            rows++;
            continue;
          }
          costs += fillCost(host, path, call.startedAt, call.usage.cost ?? null);
        }
        for (const message of past) costs += fillCost(host, path, message.at, message.cost);
        return { rows, costs };
      });
      total.rows += filled.rows;
      total.costs += filled.costs;
    }
  }
  const bytes =
    host.store.all<{ bytes: number | null }>(
      `SELECT SUM(pgsize) AS bytes FROM dbstat
       WHERE name IN (SELECT name FROM sqlite_master WHERE tbl_name = 'usage_model_calls')`,
    )[0]?.bytes ?? 0;
  return { ...total, bytes };
}
