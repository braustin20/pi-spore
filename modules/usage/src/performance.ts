import type { Cards } from "@pi-spore/mod-kanban/server";
import type { Pipelines } from "@pi-spore/mod-pipelines/server";
import { ApiError, type SqlValue, type Store } from "@pi-spore/module-api";
import type {
  ModelPerformance,
  ModelsPerformanceResponse,
  ModelTrendPoint,
  ModelTrendResponse,
  PipelineRun,
  RunPerformance,
  RunsPerformanceResponse,
  RunTurnPerformance,
  SpeedSummary,
  UsageTokens,
  UsageTrendBucket,
} from "@pi-spore/shared";
import { DAY_MS, percentile } from "./model-calls.js";

export const MIN_SAMPLE = 10;
const NONE = "(none)";

export interface CallFilter {
  since?: number;
  projectId?: string;
  role?: string;
  place?: "local" | "cloud";
  stage?: string;
}

const badFilter = (name: string, rule: string) =>
  new ApiError(400, "bad_filter", `${name} must be ${rule}`);

const text = (name: string, value: string | undefined): string | undefined => {
  if (value === undefined) return undefined;
  if (value === "") throw badFilter(name, "not empty");
  return value;
};

/** The filters every route shares, read from query values; a bad one answers 400 naming it. */
export function parseFilter(query: (name: string) => string | undefined): CallFilter {
  const filter: CallFilter = {};
  const since = query("since");
  if (since !== undefined) {
    if (!/^\d+$/.test(since) || !Number.isSafeInteger(Number(since))) {
      throw badFilter("since", "a whole number of milliseconds, 0 or more");
    }
    filter.since = Number(since);
  }
  const projectId = text("projectId", query("projectId"));
  if (projectId !== undefined) filter.projectId = projectId;
  const role = text("role", query("role"));
  if (role !== undefined) filter.role = role;
  const stage = text("stage", query("stage"));
  if (stage !== undefined) filter.stage = stage;
  const place = query("place");
  if (place !== undefined) {
    if (place !== "local" && place !== "cloud") throw badFilter("place", "local or cloud");
    filter.place = place;
  }
  return filter;
}

/** Splits `provider/model` at the first `/`: a model id can hold more. */
export function splitModel(ref: string, errorCode: string, what: string) {
  const slash = ref.indexOf("/");
  if (slash < 1 || slash === ref.length - 1) {
    throw new ApiError(400, errorCode, `${what} must be provider/model`);
  }
  return { provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
}

interface CallRow {
  run_id: string | null;
  workspace_id: string | null;
  project_id: string | null;
  agent_id: string | null;
  role: string | null;
  stage: string | null;
  turn_id: string | null;
  turn_kind: string | null;
  provider: string;
  model: string;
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
  backfilled: number;
  cost: number | null;
}

const CALL_COLUMNS = `run_id, workspace_id, project_id, agent_id, role, stage, turn_id, turn_kind, provider, model,
  local, started_at, first_token_at, duration_ms, input, cache_read, cache_write, output, reasoning, prefill_tps,
  decode_tps, stop_reason, backfilled, cost`;

/** The WHERE clause of the filters, with `extra` clauses first. Values only ever go in as parameters. */
function whereOf(filter: CallFilter, extra: string[] = [], extraParams: SqlValue[] = []) {
  const clauses = [...extra];
  const params = [...extraParams];
  const add = (clause: string, value: SqlValue | undefined) => {
    if (value === undefined) return;
    clauses.push(clause);
    params.push(value);
  };
  add("started_at >= ?", filter.since);
  add("project_id = ?", filter.projectId);
  add("role = ?", filter.role);
  add("stage = ?", filter.stage);
  add("local = ?", filter.place === undefined ? undefined : filter.place === "local" ? 1 : 0);
  return { where: clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`, params };
}

function selectCalls(
  store: Store,
  filter: CallFilter,
  extra: string[] = [],
  params: SqlValue[] = [],
) {
  const { where, params: all } = whereOf(filter, extra, params);
  return store.all<CallRow>(
    `SELECT ${CALL_COLUMNS} FROM usage_model_calls ${where} ORDER BY started_at`,
    ...all,
  );
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group) group.push(item);
    else groups.set(key(item), [item]);
  }
  return groups;
}

const count = (map: Record<string, number>, key: string) => {
  map[key] = (map[key] ?? 0) + 1;
};
const sum = (numbers: number[]) => numbers.reduce((total, n) => total + n, 0);
const modelRef = (row: CallRow) => `${row.provider}/${row.model}`;
const distinctModels = (rows: CallRow[]) => [...new Set(rows.map(modelRef))];
const failed = (row: Pick<CallRow, "stop_reason">) =>
  row.stop_reason === "error" || row.stop_reason === "aborted";

type TokenColumns = Pick<CallRow, "input" | "cache_read" | "cache_write" | "output" | "reasoning">;

const tokensOf = (rows: TokenColumns[]): UsageTokens => ({
  input: sum(rows.map((row) => row.input)),
  cacheRead: sum(rows.map((row) => row.cache_read)),
  cacheWrite: sum(rows.map((row) => row.cache_write)),
  output: sum(rows.map((row) => row.output)),
  reasoning: sum(rows.map((row) => row.reasoning)),
});

const cacheShare = (tokens: UsageTokens): number | null => {
  const all = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  return all === 0 ? null : tokens.cacheRead / all;
};

/** A local row counts 0 whatever its price. */
const costOf = (rows: Pick<CallRow, "local" | "cost">[]) =>
  sum(rows.map((row) => (row.local === 1 ? 0 : (row.cost ?? 0))));

/** Tokens, cache share, and cost: the same three numbers for a model, a run, and a turn. */
function totals(rows: CallRow[]) {
  const tokens = tokensOf(rows);
  return { tokens, cacheShare: cacheShare(tokens), cost: costOf(rows) };
}

const summary = (values: number[]): SpeedSummary => ({
  p50: percentile(values, 0.5),
  p90: percentile(values, 0.9),
  n: values.length,
});
const present = (values: (number | null)[]) => values.filter((value) => value !== null);

function speedsOf(rows: CallRow[]) {
  return {
    decodeTps: summary(present(rows.map((row) => row.decode_tps))),
    prefillTps: summary(present(rows.map((row) => row.prefill_tps))),
    firstTokenMs: summary(
      present(
        rows.map((row) =>
          row.first_token_at === null ? null : row.first_token_at - row.started_at,
        ),
      ),
    ),
  };
}

function modelPerformance(rows: CallRow[]): ModelPerformance {
  const [first] = rows as [CallRow];
  const stopReasons: Record<string, number> = {};
  const roles: Record<string, number> = {};
  const stages: Record<string, number> = {};
  for (const row of rows) {
    count(stopReasons, row.stop_reason);
    count(roles, row.role ?? NONE);
    count(stages, row.stage ?? NONE);
  }
  return {
    provider: first.provider,
    model: first.model,
    local: rows.some((row) => row.local === 1),
    calls: rows.length,
    backfilledCalls: rows.filter((row) => row.backfilled === 1).length,
    timedCalls: rows.filter((row) => row.first_token_at !== null).length,
    ...speedsOf(rows),
    ...totals(rows),
    stopReasons,
    failures: rows.filter(failed).length,
    pricedCalls: rows.filter((row) => row.local === 1 || row.cost !== null).length,
    mix: { roles, stages },
  };
}

/** Bytes of `usage_model_calls` and its indexes, measured as the backfill measures them. */
function tableOf(store: Store) {
  const rows = store.get<{ n: number }>("SELECT COUNT(*) AS n FROM usage_model_calls")?.n ?? 0;
  const bytes =
    store.get<{ bytes: number | null }>(
      `SELECT SUM(pgsize) AS bytes FROM dbstat
       WHERE name IN (SELECT name FROM sqlite_master WHERE tbl_name = 'usage_model_calls')`,
    )?.bytes ?? 0;
  return { rows, bytes };
}

export function modelsPerformance(store: Store, filter: CallFilter): ModelsPerformanceResponse {
  const groups = groupBy(selectCalls(store, filter), (row) =>
    JSON.stringify([row.provider, row.model]),
  );
  const models = [...groups.values()]
    .map(modelPerformance)
    .sort(
      (a, b) =>
        b.calls - a.calls || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
    );
  return {
    models,
    minSample: MIN_SAMPLE,
    oldestRawAt:
      store.get<{ first: number | null }>("SELECT MIN(started_at) AS first FROM usage_model_calls")
        ?.first ?? null,
    table: tableOf(store),
  };
}

interface DayRow extends TokenColumns {
  day: string;
  local: number;
  calls: number;
  errors: number;
  timed_calls: number;
  decode_p50: number | null;
  decode_p90: number | null;
  prefill_p50: number | null;
  prefill_p90: number | null;
  first_token_p50: number | null;
  first_token_p90: number | null;
  cost: number | null;
}

/**
 * The day rows of one model that have no raw row of that model on the same UTC day. The filters `projectId` and
 * `stage` are not columns of the rollup, so it is not read with either. A day counts when it starts at or after `since`.
 */
function rollupDays(store: Store, provider: string, model: string, filter: CallFilter): DayRow[] {
  if (filter.projectId !== undefined || filter.stage !== undefined) return [];
  const clauses = ["d.provider = ?", "d.model = ?"];
  const params: SqlValue[] = [provider, model];
  if (filter.role !== undefined) {
    clauses.push("d.role = ?");
    params.push(filter.role);
  }
  if (filter.place !== undefined) {
    clauses.push("d.local = ?");
    params.push(filter.place === "local" ? 1 : 0);
  }
  const rows = store.all<DayRow>(
    `SELECT d.day, d.local, d.calls, d.errors, d.input, d.cache_read, d.cache_write, d.output, d.reasoning,
      d.timed_calls, d.decode_p50, d.decode_p90, d.prefill_p50, d.prefill_p90, d.first_token_p50,
      d.first_token_p90, d.cost
     FROM usage_model_days d
     WHERE ${clauses.join(" AND ")}
      AND NOT EXISTS (
        SELECT 1 FROM usage_model_calls c
        WHERE c.provider = d.provider AND c.model = d.model
          AND c.started_at >= CAST(strftime('%s', d.day) AS INTEGER) * 1000
          AND c.started_at < (CAST(strftime('%s', d.day) AS INTEGER) + 86400) * 1000)
     ORDER BY d.day`,
    ...params,
  );
  return rows.filter((row) => filter.since === undefined || dayStart(row) >= filter.since);
}

const dayStart = (row: DayRow) => Date.parse(`${row.day}T00:00:00Z`);

/** UTC midnight of the bucket's first day; a week starts on Monday, and day 0 of the epoch was a Thursday. */
function bucketStart(at: number, bucket: UsageTrendBucket): number {
  const day = Math.floor(at / DAY_MS);
  return (bucket === "day" ? day : day - ((day + 3) % 7)) * DAY_MS;
}

/** The mean of the parts' percentiles, each weighted by its number of values. */
function weighted(parts: SpeedSummary[]): SpeedSummary {
  const used = parts.filter((part) => part.n > 0 && part.p50 !== null && part.p90 !== null);
  const n = sum(used.map((part) => part.n));
  if (n === 0) return { p50: null, p90: null, n: 0 };
  const mean = (pick: (part: SpeedSummary) => number | null) =>
    sum(used.map((part) => (pick(part) ?? 0) * part.n)) / n;
  return { p50: mean((part) => part.p50), p90: mean((part) => part.p90), n };
}

function trendPoint(start: number, rows: CallRow[], days: DayRow[]): ModelTrendPoint {
  const tokens = tokensOf([...rows, ...days]);
  const raw = speedsOf(rows);
  const speed = (
    pick: (speeds: typeof raw) => SpeedSummary,
    p50: (day: DayRow) => number | null,
    p90: (day: DayRow) => number | null,
  ) =>
    days.length === 0
      ? pick(raw)
      : weighted([
          pick(raw),
          ...days.map((day) => ({ p50: p50(day), p90: p90(day), n: day.timed_calls })),
        ]);
  return {
    start,
    calls: rows.length + sum(days.map((day) => day.calls)),
    failures: rows.filter(failed).length + sum(days.map((day) => day.errors)),
    output: tokens.output,
    cost: costOf([...rows, ...days]),
    cacheShare: cacheShare(tokens),
    decodeTps: speed(
      (s) => s.decodeTps,
      (d) => d.decode_p50,
      (d) => d.decode_p90,
    ),
    prefillTps: speed(
      (s) => s.prefillTps,
      (d) => d.prefill_p50,
      (d) => d.prefill_p90,
    ),
    firstTokenMs: speed(
      (s) => s.firstTokenMs,
      (d) => d.first_token_p50,
      (d) => d.first_token_p90,
    ),
    approximate: days.length > 0,
  };
}

export function modelTrend(
  store: Store,
  ref: { provider: string; model: string },
  filter: CallFilter,
  bucket: UsageTrendBucket,
): ModelTrendResponse {
  const raw = selectCalls(store, filter, ["provider = ?", "model = ?"], [ref.provider, ref.model]);
  const days = rollupDays(store, ref.provider, ref.model, filter);
  const buckets = new Map<number, { rows: CallRow[]; days: DayRow[] }>();
  const at = (start: number) => {
    const found = buckets.get(start) ?? { rows: [], days: [] };
    buckets.set(start, found);
    return found;
  };
  for (const row of raw) at(bucketStart(row.started_at, bucket)).rows.push(row);
  for (const day of days) at(bucketStart(dayStart(day), bucket)).days.push(day);
  const points = [...buckets]
    .sort(([a], [b]) => a - b)
    .map(([start, found]) => trendPoint(start, found.rows, found.days));
  return { ...ref, bucket, points };
}

export interface RunFilter extends Pick<CallFilter, "since" | "projectId"> {
  model?: { provider: string; model: string };
}

interface OutcomeRow {
  run_id: string;
  state: string;
  verdict: string | null;
  review_rounds: number;
  fix_passes: number;
}

function runOf(pipelines: Pipelines, runId: string): PipelineRun | undefined {
  try {
    return pipelines.get(runId);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return undefined;
    throw error;
  }
}

function turnsOf(rows: CallRow[], run: PipelineRun | undefined): RunTurnPerformance[] {
  const known = new Map((run?.turns ?? []).map((turn) => [turn.id, turn]));
  const groups = groupBy(
    rows.filter((row) => row.turn_id !== null),
    (row) => row.turn_id as string,
  );
  return [...groups]
    .map(([turnId, turnRows]) => {
      const [first] = turnRows as [CallRow];
      const turn = known.get(turnId);
      const agentId = turn?.agentId ?? first.agent_id;
      return {
        at: turn?.createdAt ?? first.started_at,
        entry: {
          turnId,
          stage: turn?.stage ?? first.stage ?? NONE,
          kind: turn?.kind ?? first.turn_kind ?? NONE,
          ...(agentId === null ? {} : { agentId }),
          ...(turn === undefined ? {} : { round: turn.round, attempts: turn.attempts ?? 1 }),
          calls: turnRows.length,
          modelMs: sum(turnRows.map((row) => row.duration_ms)),
          ...totals(turnRows),
          models: distinctModels(turnRows),
        },
      };
    })
    .sort((a, b) => a.at - b.at)
    .map((turn) => turn.entry);
}

export function runsPerformance(
  store: Store,
  deps: { pipelines: Pipelines; cards: Cards; now: number },
  filter: RunFilter,
): RunsPerformanceResponse {
  const outcomes = new Map(
    store
      .all<OutcomeRow>(
        "SELECT run_id, state, verdict, review_rounds, fix_passes FROM usage_outcomes",
      )
      .map((row) => [row.run_id, row]),
  );
  const { model } = filter;
  const groups = groupBy(
    selectCalls(store, filter, ["run_id IS NOT NULL"]),
    (row) => row.run_id as string,
  );
  const runs = [...groups]
    .filter(
      ([, rows]) =>
        model === undefined ||
        rows.some((row) => row.provider === model.provider && row.model === model.model),
    )
    .sort(([, a], [, b]) => (b[0]?.started_at ?? 0) - (a[0]?.started_at ?? 0))
    .map(([runId, rows]): RunPerformance => {
      const [first] = rows as [CallRow];
      const run = runOf(deps.pipelines, runId);
      const card =
        first.workspace_id === null ? undefined : deps.cards.forWorkspace(first.workspace_id)[0];
      const outcome = outcomes.get(runId);
      const wallMs = run === undefined ? undefined : (run.endedAt ?? deps.now) - run.createdAt;
      const workerModelMs =
        run?.workerAgentId === undefined
          ? undefined
          : sum(
              rows
                .filter((row) => row.agent_id === run.workerAgentId)
                .map((row) => row.duration_ms),
            );
      return {
        runId,
        ...(first.workspace_id === null ? {} : { workspaceId: first.workspace_id }),
        ...(first.project_id === null ? {} : { projectId: first.project_id }),
        ...(run === undefined
          ? {}
          : {
              ...(run.name === undefined ? {} : { name: run.name }),
              pipelineId: run.pipelineId,
              state: run.state,
              createdAt: run.createdAt,
              ...(run.endedAt === undefined ? {} : { endedAt: run.endedAt }),
              wallMs: wallMs as number,
              retries: sum(run.turns.map((turn) => (turn.attempts ?? 1) - 1)),
            }),
        ...(card === undefined ? {} : { card: { id: card.id, title: card.title } }),
        ...(outcome === undefined
          ? {}
          : {
              outcome: {
                state: outcome.state,
                verdict: outcome.verdict,
                reviewRounds: outcome.review_rounds,
                fixPasses: outcome.fix_passes,
              },
            }),
        calls: rows.length,
        ...totals(rows),
        models: distinctModels(rows),
        modelMs: sum(rows.map((row) => row.duration_ms)),
        ...(workerModelMs === undefined || wallMs === undefined
          ? {}
          : { workerModelMs, workerWaitMs: wallMs - workerModelMs }),
        turns: turnsOf(rows, run),
      };
    });
  return { runs };
}
