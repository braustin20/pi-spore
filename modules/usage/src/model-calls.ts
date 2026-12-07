import { stat } from "node:fs/promises";
import type { Agents, ModelCall } from "@pi-spore/mod-agents/server";
import type { Pipelines } from "@pi-spore/mod-pipelines/server";
import type { Workspaces } from "@pi-spore/mod-workspaces/server";
import { ApiError, type ServerHost, type SqlValue } from "@pi-spore/module-api";
import {
  loadSettings,
  type RouterSettings,
  type RoutingRecord,
  readRecords,
  routingFile,
} from "@pi-spore/router";
import type { CallStats, PipelineRun, PipelineTurn } from "@pi-spore/shared";

/** One row per model call. The unique key on session file and start makes a message one row. */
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

/** The largest time a Date holds, in ms: past it a day has no name, and the day scans cannot step on. */
export const MAX_DATE = 8.64e15;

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

/** The routing file's size, 0 when there is none. */
export async function routingSize(home: string): Promise<number> {
  const stats = await stat(routingFile(home)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  // A read of a FIFO waits for a writer, and every later write waits behind it.
  if (stats && !stats.isFile()) throw new Error("The routing file is not a regular file");
  return stats?.size ?? 0;
}

export const isLocal = (tiers: RouterSettings["tiers"], provider: string, model: string): boolean =>
  tiers[`${provider}/${model}`] === "local";

export function projectOf(workspaces: Workspaces, workspaceId: string): string | null {
  try {
    return workspaces.get(workspaceId).projectId;
  } catch (error) {
    if (notFound(error)) return null;
    throw error;
  }
}

/** The agent's newest turn created at or before `at`, across the workspace's runs. */
export function turnOf(
  runs: readonly PipelineRun[],
  agentId: string,
  at: number,
): PipelineTurn | null {
  let found: PipelineTurn | null = null;
  for (const run of runs) {
    for (const turn of run.turns) {
      if (turn.agentId !== agentId || turn.createdAt > at) continue;
      if (!found || turn.createdAt > found.createdAt) found = turn;
    }
  }
  return found;
}

/** The rung of the agent's newest routing decision at or before `at`. */
export function rungOf(
  records: readonly RoutingRecord[],
  agentId: string,
  at: number,
): number | null {
  let found: RoutingRecord | undefined;
  for (const record of records) {
    if (record.agentId !== agentId || record.at > at) continue;
    if (!found || record.at > found.at) found = record;
  }
  return found?.rung ?? null;
}

/** The values of one row: a live call, or a message read back from a session file (no agent when it is unknown). */
export type CallValues = Omit<ModelCall, "agentId" | "role" | "kind"> &
  Partial<Pick<ModelCall, "agentId" | "role" | "kind">> & {
    projectId: string | null;
    turn: PipelineTurn | null;
    rung: number | null;
    local: boolean;
    backfilled: boolean;
  };

const COLUMNS = [
  "id",
  "agent_id",
  "workspace_id",
  "project_id",
  "session_file",
  "role",
  "chat_kind",
  "run_id",
  "stage",
  "turn_id",
  "turn_kind",
  "provider",
  "model",
  "requested_model",
  "rung",
  "thinking_level",
  "started_at",
  "first_token_at",
  "ended_at",
  "duration_ms",
  "input",
  "cache_read",
  "cache_write",
  "output",
  "reasoning",
  "prefill_tps",
  "decode_tps",
  "stop_reason",
  "error",
  "local",
  "backfilled",
  "cost",
];
// A live row replaces a backfilled one: the backfill can read a message from the file before its live write lands,
// and only the live row has the first token and the chat's model. Any other repeat is left as it is.
const INSERT_CALL = `INSERT INTO usage_model_calls (${COLUMNS.join(", ")})
  VALUES (${COLUMNS.map(() => "?").join(", ")})
  ON CONFLICT (session_file, started_at) DO UPDATE SET
  ${COLUMNS.slice(1)
    .map((column) => `${column} = excluded.${column}`)
    .join(", ")}
  WHERE usage_model_calls.backfilled = 1 AND excluded.backfilled = 0`;

/** The columns of `callStats`, in the order it reads them. */
export const STATS_COLUMNS = `started_at, provider, model, first_token_at, duration_ms, input, cache_read,
  cache_write, output, reasoning, prefill_tps, decode_tps, stop_reason, backfilled`;

export interface StatsRow {
  started_at: number;
  provider: string;
  model: string;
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
  backfilled: number;
}

/** One row as the stats line and the topic carry it. */
export function callStats(row: StatsRow): CallStats {
  return {
    startedAt: row.started_at,
    provider: row.provider,
    model: row.model,
    firstTokenAt: row.first_token_at,
    durationMs: row.duration_ms,
    input: row.input,
    cacheRead: row.cache_read,
    cacheWrite: row.cache_write,
    output: row.output,
    reasoning: row.reasoning,
    prefillTps: row.prefill_tps,
    decodeTps: row.decode_tps,
    stopReason: row.stop_reason,
    backfilled: row.backfilled === 1,
  };
}

function insertParams(host: ServerHost, call: CallValues): SqlValue[] {
  const { usage, turn } = call;
  const { durationMs, prefillTps, decodeTps } = speeds({ ...call, ...usage });
  return [
    host.newId(),
    call.agentId ?? null,
    call.workspaceId,
    call.projectId,
    call.sessionFile ?? null,
    call.role ?? null,
    call.kind ?? null,
    turn?.runId ?? null,
    turn?.stage ?? null,
    turn?.id ?? null,
    turn?.kind ?? null,
    call.provider,
    call.model,
    call.requestedModel ?? null,
    call.rung,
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
    call.local ? 1 : 0,
    call.backfilled ? 1 : 0,
    usage.cost ?? null,
  ];
}

/** Inserts one row unless the message has one already. True when a row was added or a backfilled one replaced. */
export function insertCall(host: ServerHost, call: CallValues): boolean {
  return host.store.run(INSERT_CALL, ...insertParams(host, call)).changes > 0;
}

/** Stores a live call and returns the row it wrote, or undefined when the message has a row already. */
function storeCall(host: ServerHost, call: CallValues): StatsRow | undefined {
  return host.store.get<StatsRow>(
    `${INSERT_CALL} RETURNING ${STATS_COLUMNS}`,
    ...insertParams(host, call),
  );
}

/** Stores each model call of every agent as one `usage_model_calls` row. No prompt, reply, or tool text. */
export function recordModelCalls(
  host: ServerHost,
  deps: { agents: Agents; pipelines: Pipelines; workspaces: Workspaces },
): void {
  let routing: { size: number; records: RoutingRecord[] } = { size: -1, records: [] };
  // The router appends from other Pi processes; a new size means new lines.
  const routingRecords = async (): Promise<RoutingRecord[]> => {
    const size = await routingSize(host.home.root);
    if (size !== routing.size) {
      const { records } = await readRecords(host.home.root, Number.POSITIVE_INFINITY);
      routing = { size, records };
    }
    return routing.records;
  };

  const settingsErrors = new Set<string>();
  const localModel = async (provider: string, model: string): Promise<boolean> => {
    try {
      const { tiers } = await loadSettings(host.home.root);
      return isLocal(tiers, provider, model);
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

  // A failed lookup leaves its field null; the call is still stored.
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

  const store = async (call: ModelCall): Promise<void> => {
    if (Math.abs(call.startedAt) > MAX_DATE) throw new RangeError("startedAt is out of range");
    const local = await localModel(call.provider, call.model);
    const rung =
      call.requestedModel === "spore/auto"
        ? await orNull(call, "rung", async () =>
            rungOf(await routingRecords(), call.agentId, call.startedAt),
          )
        : null;
    const turn =
      call.kind === "stage"
        ? await orNull(call, "turn", () =>
            turnOf(deps.pipelines.runsOf(call.workspaceId), call.agentId, call.startedAt),
          )
        : null;
    const projectId = await orNull(call, "project", () =>
      projectOf(deps.workspaces, call.workspaceId),
    );
    const stored = storeCall(host, { ...call, projectId, turn, rung, local, backfilled: false });
    if (stored === undefined) return;
    host.events.publish(`usage:calls:${call.agentId}`, { type: "call", call: callStats(stored) });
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
/** One row per UTC day, model, role, and place. Raw rows older than the keep window are summed into it. */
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
 * Dollars per call, added after both tables existed: null means unknown, either because Pi reported no price or
 * because the row predates the column. The backfill fills the null costs of rows it cannot write again.
 */
export const MODEL_COST_MIGRATION = `
ALTER TABLE usage_model_calls ADD COLUMN cost REAL;
ALTER TABLE usage_model_days ADD COLUMN cost REAL;
`;

/**
 * Aborted and priced calls of a day, added after the other columns existed: null means unknown, because the row was
 * summed before the columns did. A later sum into a row with a null stays null. A row without a price on any call
 * has none priced; one with a price on some calls is left unknown.
 */
export const MODEL_DAYS_COUNTS_MIGRATION = `
ALTER TABLE usage_model_days ADD COLUMN aborted INTEGER;
ALTER TABLE usage_model_days ADD COLUMN priced_calls INTEGER;
UPDATE usage_model_days SET priced_calls = CASE WHEN local = 1 THEN calls WHEN cost IS NULL THEN 0 END;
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
  cost: number | null;
}

interface Group {
  provider: string;
  model: string;
  role: string;
  local: number;
  calls: number;
  errors: number;
  aborted: number;
  /** Calls with a price, or local. */
  priced: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  durationMs: number;
  /** Dollars; null only when no row of the group had a cost. */
  cost: number | null;
  decode: number[];
  prefill: number[];
  firstToken: number[];
}

/** Nearest rank; null without values. */
export function percentile(values: number[], p: number): number | null {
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
        aborted: 0,
        priced: 0,
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        reasoning: 0,
        durationMs: 0,
        cost: null,
        decode: [],
        prefill: [],
        firstToken: [],
      };
      groups.set(key, group);
    }
    group.calls += 1;
    if (row.stop_reason === "error") group.errors += 1;
    if (row.stop_reason === "aborted") group.aborted += 1;
    if (row.local === 1 || row.cost !== null) group.priced += 1;
    group.input += row.input;
    group.cacheRead += row.cache_read;
    group.cacheWrite += row.cache_write;
    group.output += row.output;
    group.reasoning += row.reasoning;
    group.durationMs += row.duration_ms;
    if (row.cost !== null) group.cost = (group.cost ?? 0) + row.cost;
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
  // Each pass starts after the last day, so a day that was not emptied can never make the loop repeat.
  let from = Number.MIN_SAFE_INTEGER;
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
          output, reasoning, prefill_tps, decode_tps, stop_reason, cost
         FROM usage_model_calls WHERE started_at >= ? AND started_at < ?`,
        dayStart,
        dayEnd,
      );
      const groups = groupCalls(rows);
      for (const g of groups) {
        host.store.run(
          `INSERT INTO usage_model_days (day, provider, model, role, local, calls, errors, input, cache_read,
            cache_write, output, reasoning, duration_ms, timed_calls, decode_p50, decode_p90, prefill_p50,
            prefill_p90, first_token_p50, first_token_p90, cost, aborted, priced_calls)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (day, provider, model, role, local) DO UPDATE SET
            calls = calls + excluded.calls, errors = errors + excluded.errors, input = input + excluded.input,
            cache_read = cache_read + excluded.cache_read, cache_write = cache_write + excluded.cache_write,
            output = output + excluded.output, reasoning = reasoning + excluded.reasoning,
            duration_ms = duration_ms + excluded.duration_ms, timed_calls = timed_calls + excluded.timed_calls,
            cost = CASE WHEN cost IS NULL AND excluded.cost IS NULL THEN NULL
              ELSE COALESCE(cost, 0) + COALESCE(excluded.cost, 0) END,
            aborted = CASE WHEN aborted IS NULL THEN NULL ELSE aborted + excluded.aborted END,
            priced_calls = CASE WHEN priced_calls IS NULL THEN NULL ELSE priced_calls + excluded.priced_calls END`,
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
          g.cost,
          g.aborted,
          g.priced,
        );
      }
      host.store.run(
        "DELETE FROM usage_model_calls WHERE started_at >= ? AND started_at < ?",
        dayStart,
        dayEnd,
      );
      return { rows: rows.length, groups: groups.length };
    });
    total.days += 1;
    total.rows += done.rows;
    total.groups += done.groups;
  }
}

/**
 * One prune run: raw rows older than `modelCallsKeepDays` are rolled up and deleted, then rollup rows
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
  if (daysCutoff !== undefined) {
    const { changes } = host.store.run(
      "DELETE FROM usage_model_days WHERE day < ?",
      utcDate(daysCutoff),
    );
    if (changes > 0) host.log.info("Model day rollups deleted", { rows: changes });
  }
}
