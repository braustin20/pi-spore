import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Agents } from "@pi-spore/mod-agents/server";
import type { Pipelines } from "@pi-spore/mod-pipelines/server";
import type { Workspaces } from "@pi-spore/mod-workspaces/server";
import type { ServerHost } from "@pi-spore/module-api";
import { loadSettings, readRecords } from "@pi-spore/router";
import {
  type CallValues,
  DAY_MS,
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
export const BACKFILL_KEY = "model-calls-backfill";

export interface BackfillTotal {
  files: number;
  /** Rows added. */
  rows: number;
  /** Messages and lines left out: not JSON, no usage or times, or older than the keep window. */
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

/**
 * Fills `usage_model_calls` from every assistant message in `<sessions>/<workspace id>/*.jsonl` (ADR 0207), with
 * `backfilled = 1` and no first token or speeds. Messages that have a row already, live or backfilled, are left as
 * they are, so it is safe to run again. Messages before the raw keep window are skipped: the prune rolled up those
 * days already. One transaction per file. Settings and routing decisions are read once, runs once per workspace.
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
  const total = { files: 0, rows: 0, skipped: 0 };
  for (const workspaceId of await listDir(host.home.sessions)) {
    const dir = join(host.home.sessions, workspaceId);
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
      const info = await stat(path).catch(vanished);
      if (!info?.isFile()) continue;
      const text = await readFile(path, "utf8").catch(vanished);
      if (text === undefined) continue;
      total.files++;
      const agent = agents.get(path);
      const seen: SessionSeen = { skippedLines: 0 };
      const calls: CallValues[] = [];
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
          typeof message.stopReason !== "string" ||
          startedAt < cutoff
        ) {
          total.skipped++;
          continue;
        }
        // Pi writes the entry when the message ends.
        const written =
          typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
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
      const added = host.store.transaction(() => {
        // The prune runs beside this job, and its cutoff can be newer than ours (a new day, a smaller keepDays).
        // A day it rolled up must get no raw rows again, or the next prune counts them twice.
        const rolled = host.store.get<{ day: string | null }>(
          "SELECT MAX(day) AS day FROM usage_model_days",
        )?.day;
        const floor = rolled ? Date.parse(rolled) + DAY_MS : Number.NEGATIVE_INFINITY;
        const kept = calls.filter((call) => call.startedAt >= floor);
        return {
          rows: kept.filter((call) => insertCall(host, call)).length,
          skipped: calls.length - kept.length,
        };
      });
      total.rows += added.rows;
      total.skipped += added.skipped;
    }
  }
  const bytes =
    host.store.all<{ bytes: number | null }>(
      `SELECT SUM(pgsize) AS bytes FROM dbstat
       WHERE name IN (SELECT name FROM sqlite_master WHERE tbl_name = 'usage_model_calls')`,
    )[0]?.bytes ?? 0;
  const done = { ...total, bytes };
  host.log.info("Model calls backfilled", { ...done });
  return done;
}
