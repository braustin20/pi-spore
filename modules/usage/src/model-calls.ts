import { stat } from "node:fs/promises";
import type { Agents, ModelCall } from "@pi-spore/mod-agents/server";
import type { Pipelines } from "@pi-spore/mod-pipelines/server";
import type { Workspaces } from "@pi-spore/mod-workspaces/server";
import { ApiError, type ServerHost } from "@pi-spore/module-api";
import { loadSettings, type RoutingRecord, readRecords, routingFile } from "@pi-spore/router";
import type { PipelineTurn } from "@pi-spore/shared";

/** One row per model call (ADR 0207). The unique key on session file and start makes a message one row. */
export const MODEL_CALLS_MIGRATION = `
CREATE TABLE usage_model_calls (
  id TEXT PRIMARY KEY,
  agent_id TEXT,
  workspace_id TEXT,
  project_id TEXT,
  session_file TEXT,
  role TEXT,
  chat_kind TEXT,
  run_id TEXT,
  stage TEXT,
  turn_id TEXT,
  turn_kind TEXT,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  requested_model TEXT,
  rung INTEGER,
  thinking_level TEXT,
  started_at INTEGER NOT NULL,
  first_token_at INTEGER,
  ended_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  input INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  output INTEGER NOT NULL,
  reasoning INTEGER NOT NULL,
  prefill_tps REAL,
  decode_tps REAL,
  stop_reason TEXT NOT NULL,
  error TEXT,
  local INTEGER NOT NULL,
  backfilled INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX usage_model_calls_message ON usage_model_calls (session_file, started_at);
CREATE INDEX usage_model_calls_model ON usage_model_calls (provider, model, started_at);
CREATE INDEX usage_model_calls_run ON usage_model_calls (run_id);
CREATE INDEX usage_model_calls_agent ON usage_model_calls (agent_id);
`;

const ERROR_LENGTH = 200;

/**
 * A call's duration and speeds in tokens per second. Pi's `input` is already the uncached part; cache writes are
 * processed too, so both count toward prefill. A speed is null without a first token or over an empty span.
 */
export function speeds(call: {
  startedAt: number;
  firstTokenAt?: number | undefined;
  endedAt: number;
  input: number;
  cacheWrite: number;
  output: number;
}): { durationMs: number; prefillTps: number | null; decodeTps: number | null } {
  const rate = (tokens: number, from: number, to: number) =>
    to - from > 0 ? tokens / ((to - from) / 1000) : null;
  const first = call.firstTokenAt;
  return {
    durationMs: Math.max(0, call.endedAt - call.startedAt),
    prefillTps:
      first === undefined ? null : rate(call.input + call.cacheWrite, call.startedAt, first),
    decodeTps: first === undefined ? null : rate(call.output, first, call.endedAt),
  };
}

const notFound = (error: unknown) => error instanceof ApiError && error.status === 404;
/** Only the name: an error's message can quote the call's error text. */
const errorName = (error: unknown) => (error instanceof Error ? error.name : typeof error);

/** Stores each model call of every agent as one `usage_model_calls` row. No prompt, reply, or tool text. */
export function recordModelCalls(
  host: ServerHost,
  deps: { agents: Agents; pipelines: Pipelines; workspaces: Workspaces },
): void {
  let routing: { size: number; records: RoutingRecord[] } = { size: -1, records: [] };
  // The router appends from other Pi processes; a new size means new lines.
  const routingRecords = async (): Promise<RoutingRecord[]> => {
    const stats = await stat(routingFile(host.home.root)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    // A read of a FIFO waits for a writer, and every later write waits behind it.
    if (stats && !stats.isFile()) throw new Error("The routing file is not a regular file");
    const size = stats?.size ?? 0;
    if (size !== routing.size) {
      const { records } = await readRecords(host.home.root, Number.POSITIVE_INFINITY);
      routing = { size, records };
    }
    return routing.records;
  };

  const settingsErrors = new Set<string>();
  const isLocal = async (provider: string, model: string): Promise<boolean> => {
    try {
      const { tiers } = await loadSettings(host.home.root);
      return tiers[`${provider}/${model}`] === "local";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!settingsErrors.has(message)) {
        settingsErrors.add(message);
        host.log.warn("Model calls are stored as not local: the settings file is bad", {
          message,
        });
      }
      return false;
    }
  };

  // A failed lookup leaves its field null; the call is still stored (plan model-metrics-1).
  const orNull = async <T>(
    call: ModelCall,
    field: string,
    lookup: () => T | Promise<T>,
  ): Promise<T | null> => {
    try {
      return await lookup();
    } catch (error) {
      host.log.error("A model call field was not filled", {
        agent: call.agentId,
        field,
        error: errorName(error),
      });
      return null;
    }
  };

  const projectOf = (workspaceId: string): string | null => {
    try {
      return deps.workspaces.get(workspaceId).projectId;
    } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
  };

  /** The agent's newest turn created at or before the call's start, across the workspace's runs. */
  const turnOf = (call: ModelCall): PipelineTurn | undefined => {
    let found: PipelineTurn | undefined;
    for (const run of deps.pipelines.runsOf(call.workspaceId)) {
      for (const turn of run.turns) {
        if (turn.agentId !== call.agentId || turn.createdAt > call.startedAt) continue;
        if (!found || turn.createdAt > found.createdAt) found = turn;
      }
    }
    return found;
  };

  const rungOf = async (call: ModelCall): Promise<number | null> => {
    let found: RoutingRecord | undefined;
    for (const record of await routingRecords()) {
      if (record.agentId !== call.agentId || record.at > call.startedAt) continue;
      if (!found || record.at > found.at) found = record;
    }
    return found?.rung ?? null;
  };

  const store = async (call: ModelCall): Promise<void> => {
    const local = await isLocal(call.provider, call.model);
    const rung =
      call.requestedModel === "spore/auto" ? await orNull(call, "rung", () => rungOf(call)) : null;
    const turn = call.kind === "stage" ? await orNull(call, "turn", () => turnOf(call)) : null;
    const projectId = await orNull(call, "project", () => projectOf(call.workspaceId));
    const { usage } = call;
    const { durationMs, prefillTps, decodeTps } = speeds({ ...call, ...usage });
    host.store.run(
      `INSERT OR IGNORE INTO usage_model_calls (id, agent_id, workspace_id, project_id, session_file, role, chat_kind,
        run_id, stage, turn_id, turn_kind, provider, model, requested_model, rung, thinking_level, started_at,
        first_token_at, ended_at, duration_ms, input, cache_read, cache_write, output, reasoning, prefill_tps,
        decode_tps, stop_reason, error, local)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      host.newId(),
      call.agentId,
      call.workspaceId,
      projectId,
      call.sessionFile ?? null,
      call.role,
      call.kind,
      turn?.runId ?? null,
      turn?.stage ?? null,
      turn?.id ?? null,
      turn?.kind ?? null,
      call.provider,
      call.model,
      call.requestedModel ?? null,
      rung,
      call.thinkingLevel ?? null,
      call.startedAt,
      call.firstTokenAt ?? null,
      call.endedAt,
      durationMs,
      usage.input,
      usage.cacheRead,
      usage.cacheWrite,
      usage.output,
      usage.reasoning,
      prefillTps,
      decodeTps,
      call.stopReason,
      // Code points, so a cut never splits a surrogate pair.
      call.errorMessage === undefined
        ? null
        : Array.from(call.errorMessage).slice(0, ERROR_LENGTH).join(""),
      local ? 1 : 0,
    );
  };

  // The listener must be synchronous; the chain keeps rows in call order. A failure never reaches the chat.
  let writing: Promise<void> = Promise.resolve();
  deps.agents.onModelCall((call) => {
    writing = writing
      .then(() => store(call))
      .catch((error: unknown) => {
        host.log.error("A model call was not stored", {
          agent: call.agentId,
          error: errorName(error),
        });
      });
  });
}

export const DAY_MS = 86_400_000;
/**
 * The first instant whose UTC date has a four-digit year. Before it `toISOString` writes an expanded year, and two
 * days would share one `YYYY-MM-DD` key, or the Date range would end and it would throw.
 */
const MIN_DAY_MS = Date.parse("0000-01-01T00:00:00Z");

/** One row per UTC day, model, role, and place. Raw rows older than the keep window are summed into it (ADR 0207). */
export const MODEL_DAYS_MIGRATION = `
CREATE TABLE usage_model_days (
  day TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  role TEXT NOT NULL,
  local INTEGER NOT NULL,
  calls INTEGER NOT NULL,
  errors INTEGER NOT NULL,
  input INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  output INTEGER NOT NULL,
  reasoning INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  timed_calls INTEGER NOT NULL,
  decode_p50 REAL, decode_p90 REAL,
  prefill_p50 REAL, prefill_p90 REAL,
  first_token_p50 REAL, first_token_p90 REAL,
  PRIMARY KEY (day, provider, model, role, local)
);
-- The prune reads the oldest rows by start time; the other indexes lead with something else.
CREATE INDEX usage_model_calls_started ON usage_model_calls (started_at);
`;

/**
 * The UTC midnight before which raw rows go: `keepDays` whole days before today's midnight. Undefined when
 * `keepDays` is 0, which keeps everything. Whole days, so a day is rolled up once.
 */
export function keepCutoff(now: number, keepDays: number): number | undefined {
  return keepDays === 0 ? undefined : (Math.floor(now / DAY_MS) - keepDays) * DAY_MS;
}

interface RollUpTotal {
  days: number;
  rows: number;
  groups: number;
}

const utcDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

interface CallRow {
  provider: string;
  model: string;
  role: string | null;
  local: number;
  started_at: number;
  first_token_at: number | null;
  duration_ms: number;
  input: number;
  cache_read: number;
  cache_write: number;
  output: number;
  reasoning: number;
  prefill_tps: number | null;
  decode_tps: number | null;
  stop_reason: string;
}

interface Group {
  provider: string;
  model: string;
  role: string;
  local: number;
  calls: number;
  errors: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  durationMs: number;
  decode: number[];
  prefill: number[];
  firstToken: number[];
}

/** Nearest rank; null without values. */
function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(p * sorted.length) - 1] ?? null;
}

function groupCalls(rows: CallRow[]): Group[] {
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const role = row.role ?? "";
    const key = JSON.stringify([row.provider, row.model, role, row.local]);
    let group = groups.get(key);
    if (!group) {
      group = {
        provider: row.provider,
        model: row.model,
        role,
        local: row.local,
        calls: 0,
        errors: 0,
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        reasoning: 0,
        durationMs: 0,
        decode: [],
        prefill: [],
        firstToken: [],
      };
      groups.set(key, group);
    }
    group.calls += 1;
    if (row.stop_reason === "error") group.errors += 1;
    group.input += row.input;
    group.cacheRead += row.cache_read;
    group.cacheWrite += row.cache_write;
    group.output += row.output;
    group.reasoning += row.reasoning;
    group.durationMs += row.duration_ms;
    if (row.decode_tps !== null) group.decode.push(row.decode_tps);
    if (row.prefill_tps !== null) group.prefill.push(row.prefill_tps);
    if (row.first_token_at !== null) group.firstToken.push(row.first_token_at - row.started_at);
  }
  return [...groups.values()];
}

/**
 * Sums the raw rows before `cutoff` into `usage_model_days` and deletes them, one UTC day per transaction, so the
 * rollup and the delete commit together and memory stays bounded.
 */
function rollUp(host: ServerHost, cutoff: number, total: RollUpTotal): void {
  // Each pass starts after the last day, so a day that was not emptied can never make the loop repeat. The first
  // pass starts at MIN_DAY_MS: an older started_at has no `YYYY-MM-DD` key and would block every later day, so such
  // a row stays.
  let from = MIN_DAY_MS;
  for (;;) {
    const oldest = host.store.all<{ first: number | null }>(
      "SELECT MIN(started_at) AS first FROM usage_model_calls WHERE started_at >= ? AND started_at < ?",
      from,
      cutoff,
    )[0]?.first;
    if (oldest === null || oldest === undefined) return;
    const dayStart = Math.floor(oldest / DAY_MS) * DAY_MS;
    const dayEnd = dayStart + DAY_MS;
    from = dayEnd;
    const day = utcDate(dayStart);
    const done = host.store.transaction(() => {
      const rows = host.store.all<CallRow>(
        `SELECT provider, model, role, local, started_at, first_token_at, duration_ms, input, cache_read, cache_write,
          output, reasoning, prefill_tps, decode_tps, stop_reason
         FROM usage_model_calls WHERE started_at >= ? AND started_at < ?`,
        dayStart,
        dayEnd,
      );
      const groups = groupCalls(rows);
      for (const g of groups) {
        const written = host.store.run(
          `INSERT INTO usage_model_days (day, provider, model, role, local, calls, errors, input, cache_read,
            cache_write, output, reasoning, duration_ms, timed_calls, decode_p50, decode_p90, prefill_p50,
            prefill_p90, first_token_p50, first_token_p90)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (day, provider, model, role, local) DO UPDATE SET
            calls = calls + excluded.calls, errors = errors + excluded.errors, input = input + excluded.input,
            cache_read = cache_read + excluded.cache_read, cache_write = cache_write + excluded.cache_write,
            output = output + excluded.output, reasoning = reasoning + excluded.reasoning,
            duration_ms = duration_ms + excluded.duration_ms, timed_calls = timed_calls + excluded.timed_calls`,
          day,
          g.provider,
          g.model,
          g.role,
          g.local,
          g.calls,
          g.errors,
          g.input,
          g.cacheRead,
          g.cacheWrite,
          g.output,
          g.reasoning,
          g.durationMs,
          g.firstToken.length,
          percentile(g.decode, 0.5),
          percentile(g.decode, 0.9),
          percentile(g.prefill, 0.5),
          percentile(g.prefill, 0.9),
          percentile(g.firstToken, 0.5),
          percentile(g.firstToken, 0.9),
        );
        // A write that SQLite skipped without an error would let the delete below drop the calls.
        if (written.changes !== 1) {
          throw new Error(`Rolling up ${day} did not write the rollup of ${g.provider}/${g.model}`);
        }
      }
      const { changes } = host.store.run(
        "DELETE FROM usage_model_calls WHERE started_at >= ? AND started_at < ?",
        dayStart,
        dayEnd,
      );
      // A short delete would leave rows that the next run adds a second time, so it undoes the day.
      if (changes !== rows.length) {
        throw new Error(`Rolling up ${day} read ${rows.length} model calls but deleted ${changes}`);
      }
      return { rows: rows.length, groups: groups.length };
    });
    total.days += 1;
    total.rows += done.rows;
    total.groups += done.groups;
  }
}

/**
 * One prune run (ADR 0207): raw rows older than `modelCallsKeepDays` are rolled up and deleted, then rollup rows
 * older than `modelDaysKeepDays` are deleted. 0 keeps everything of that table.
 */
export function pruneModelCalls(
  host: ServerHost,
  keep: { modelCallsKeepDays: number; modelDaysKeepDays: number },
): void {
  const now = host.now();
  const rawCutoff = keepCutoff(now, keep.modelCallsKeepDays);
  if (rawCutoff !== undefined) {
    const rolled: RollUpTotal = { days: 0, rows: 0, groups: 0 };
    try {
      rollUp(host, rawCutoff, rolled);
    } finally {
      // Days before a failure are committed, so they are reported even when a later day throws.
      if (rolled.days > 0) host.log.info("Model calls rolled up", { ...rolled });
    }
  }
  const daysCutoff = keepCutoff(now, keep.modelDaysKeepDays);
  // A cutoff before the first four-digit year matches no rollup row.
  if (daysCutoff !== undefined && daysCutoff >= MIN_DAY_MS) {
    const { changes } = host.store.run(
      "DELETE FROM usage_model_days WHERE day < ?",
      utcDate(daysCutoff),
    );
    if (changes > 0) host.log.info("Model day rollups deleted", { rows: changes });
  }
}
