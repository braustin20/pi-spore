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

const FILTER_NAMES = ["since", "projectId", "role", "place", "stage"] as const;

const badFilter = (name: string, rule: string) =>
  new ApiError(400, "bad_filter", `${name} must be ${rule}`);

const text = (name: string, value: string | undefined): string | undefined => {
  if (value === undefined) return undefined;
  if (value === "") throw badFilter(name, "not empty");
  return value;
};

/**
 * The filters of a route, read from query values; a bad one answers 400 naming it. A filter the route does not
 * support is refused too, so a total is never scoped by a filter that was ignored.
 */
export function parseFilter(
  query: (name: string) => string | undefined,
  supported: readonly (typeof FILTER_NAMES)[number][] = FILTER_NAMES,
): CallFilter {
  for (const name of FILTER_NAMES) {
    if (!supported.includes(name) && query(name) !== undefined) {
      throw new ApiError(400, "bad_filter", `${name} is not a filter of this route`);
    }
  }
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

interface TokenColumns {
  input: number;
  cache_read: number;
  cache_write: number;
  output: number;
  reasoning: number;
}

/** What one SQL group of calls adds up to. `cost` is null when none of its calls has a price. */
interface Sums extends TokenColumns {
  calls: number;
  duration_ms: number;
  cost: number | null;
  /** Calls with a price. */
  costed: number;
  local: number;
}

const SUMS = `COUNT(*) AS calls, SUM(input) AS input, SUM(cache_read) AS cache_read,
  SUM(cache_write) AS cache_write, SUM(output) AS output, SUM(reasoning) AS reasoning,
  SUM(duration_ms) AS duration_ms, SUM(cost) AS cost, COUNT(cost) AS costed`;

const sum = (numbers: number[]) => numbers.reduce((total, n) => total + n, 0);
const failed = (reason: string) => reason === "error" || reason === "aborted";

/** Counts per key, as a plain object with own keys only: a stage called `constructor` is a key like any other. */
function tally<T extends { calls: number }>(groups: T[], key: (group: T) => string) {
  const counts = new Map<string, number>();
  for (const group of groups) counts.set(key(group), (counts.get(key(group)) ?? 0) + group.calls);
  return Object.fromEntries(counts);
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
const costOf = (rows: Pick<Sums, "local" | "cost">[]) =>
  sum(rows.map((row) => (row.local === 1 ? 0 : (row.cost ?? 0))));

/** Calls whose price is known or not needed: a local call counts as priced. */
const pricedOf = (groups: Sums[]) =>
  sum(groups.map((group) => (group.local === 1 ? group.calls : group.costed)));

/** Tokens, cache share, cost, and priced calls: the same four numbers for a model, a run, and a turn. */
function totals(groups: Sums[]) {
  const tokens = tokensOf(groups);
  return {
    tokens,
    cacheShare: cacheShare(tokens),
    cost: costOf(groups),
    pricedCalls: pricedOf(groups),
  };
}

const summary = (values: number[]): SpeedSummary => ({
  p50: percentile(values, 0.5),
  p90: percentile(values, 0.9),
  n: values.length,
});

interface SpeedValues {
  decodeTps: number[];
  prefillTps: number[];
  firstTokenMs: number[];
}

const speedSummaries = (values: SpeedValues | undefined) => ({
  decodeTps: summary(values?.decodeTps ?? []),
  prefillTps: summary(values?.prefillTps ?? []),
  firstTokenMs: summary(values?.firstTokenMs ?? []),
});

interface SpeedRow {
  provider: string;
  model: string;
  started_at: number;
  first_token_ms: number | null;
  decode_tps: number | null;
  prefill_tps: number | null;
}

/** The speeds of the matching calls, per `key`: three numbers a call. */
function speedsOf(
  store: Store,
  filter: CallFilter,
  extra: string[],
  extraParams: SqlValue[],
  key: (row: SpeedRow) => string,
): Map<string, SpeedValues> {
  const { where, params } = whereOf(
    filter,
    [...extra, "(first_token_at IS NOT NULL OR decode_tps IS NOT NULL OR prefill_tps IS NOT NULL)"],
    extraParams,
  );
  const rows = store.all<SpeedRow>(
    `SELECT provider, model, started_at, first_token_at - started_at AS first_token_ms, decode_tps, prefill_tps
     FROM usage_model_calls ${where}`,
    ...params,
  );
  const found = new Map<string, SpeedValues>();
  for (const row of rows) {
    const values = found.get(key(row)) ?? { decodeTps: [], prefillTps: [], firstTokenMs: [] };
    found.set(key(row), values);
    if (row.decode_tps !== null) values.decodeTps.push(row.decode_tps);
    if (row.prefill_tps !== null) values.prefillTps.push(row.prefill_tps);
    if (row.first_token_ms !== null) values.firstTokenMs.push(row.first_token_ms);
  }
  return found;
}

interface ModelGroup extends Sums {
  provider: string;
  model: string;
  role: string | null;
  stage: string | null;
  stop_reason: string;
  backfilled: number;
  timed: number;
}

function modelPerformance(groups: ModelGroup[], values: SpeedValues | undefined): ModelPerformance {
  const [first] = groups as [ModelGroup];
  const calls = (picked: ModelGroup[]) => sum(picked.map((group) => group.calls));
  return {
    provider: first.provider,
    model: first.model,
    local: groups.some((group) => group.local === 1),
    calls: calls(groups),
    backfilledCalls: calls(groups.filter((group) => group.backfilled === 1)),
    timedCalls: calls(groups.filter((group) => group.timed === 1)),
    ...speedSummaries(values),
    ...totals(groups),
    stopReasons: tally(groups, (group) => group.stop_reason),
    failures: calls(groups.filter((group) => failed(group.stop_reason))),
    mix: {
      roles: tally(groups, (group) => group.role ?? NONE),
      stages: tally(groups, (group) => group.stage ?? NONE),
    },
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
  const modelKey = (row: { provider: string; model: string }) =>
    JSON.stringify([row.provider, row.model]);
  const { where, params } = whereOf(filter);
  const groups = store.all<ModelGroup>(
    `SELECT provider, model, role, stage, stop_reason, local, backfilled, first_token_at IS NOT NULL AS timed, ${SUMS}
     FROM usage_model_calls ${where}
     GROUP BY provider, model, role, stage, stop_reason, local, backfilled, timed`,
    ...params,
  );
  const values = speedsOf(store, filter, [], [], modelKey);
  const models = [...groupBy(groups, modelKey)]
    .map(([key, modelGroups]) => modelPerformance(modelGroups, values.get(key)))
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
  aborted: number;
  priced_calls: number;
  timed_calls: number;
  decode_p50: number | null;
  decode_p90: number | null;
  prefill_p50: number | null;
  prefill_p90: number | null;
  first_token_p50: number | null;
  first_token_p90: number | null;
  cost: number | null;
}

const dayStart = (row: DayRow) => Date.parse(`${row.day}T00:00:00Z`);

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
    `SELECT d.day, d.local, d.calls, d.errors, d.aborted, d.priced_calls, d.input, d.cache_read, d.cache_write,
      d.output, d.reasoning, d.timed_calls, d.decode_p50, d.decode_p90, d.prefill_p50, d.prefill_p90,
      d.first_token_p50, d.first_token_p90, d.cost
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

interface TrendGroup extends Sums {
  /** Days since the epoch. */
  day: number;
  stop_reason: string;
}

interface Bucket {
  groups: TrendGroup[];
  days: DayRow[];
  values: SpeedValues;
}

function trendPoint(start: number, found: Bucket): ModelTrendPoint {
  const { groups, days, values } = found;
  const tokens = tokensOf([...groups, ...days]);
  const raw = speedSummaries(values);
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
    calls: sum(groups.map((group) => group.calls)) + sum(days.map((day) => day.calls)),
    failures:
      sum(groups.filter((group) => failed(group.stop_reason)).map((group) => group.calls)) +
      sum(days.map((day) => day.errors + day.aborted)),
    output: tokens.output,
    cost: costOf([...groups, ...days]),
    pricedCalls: pricedOf(groups) + sum(days.map((day) => day.priced_calls)),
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
  const extra = ["provider = ?", "model = ?"];
  const { where, params } = whereOf(filter, extra, [ref.provider, ref.model]);
  const groups = store.all<TrendGroup>(
    `SELECT started_at / ${DAY_MS} AS day, stop_reason, local, ${SUMS}
     FROM usage_model_calls ${where} GROUP BY day, stop_reason, local`,
    ...params,
  );
  const values = speedsOf(store, filter, extra, [ref.provider, ref.model], (row) =>
    String(bucketStart(row.started_at, bucket)),
  );
  const buckets = new Map<number, Bucket>();
  const at = (start: number) => {
    const found = buckets.get(start) ?? {
      groups: [],
      days: [],
      values: values.get(String(start)) ?? { decodeTps: [], prefillTps: [], firstTokenMs: [] },
    };
    buckets.set(start, found);
    return found;
  };
  for (const group of groups) at(bucketStart(group.day * DAY_MS, bucket)).groups.push(group);
  for (const day of rollupDays(store, ref.provider, ref.model, filter)) {
    at(bucketStart(dayStart(day), bucket)).days.push(day);
  }
  const points = [...buckets]
    .sort(([a], [b]) => a - b)
    .map(([start, found]) => trendPoint(start, found));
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

/** The calls of one run on one model and agent, in one turn. */
interface RunGroup extends Sums {
  run_id: string;
  workspace_id: string | null;
  project_id: string | null;
  agent_id: string | null;
  turn_id: string | null;
  stage: string | null;
  turn_kind: string | null;
  provider: string;
  model: string;
  first_at: number;
}

const distinctModels = (groups: RunGroup[]) => [
  ...new Set(groups.map((group) => `${group.provider}/${group.model}`)),
];

function runOf(pipelines: Pipelines, runId: string): PipelineRun | undefined {
  try {
    return pipelines.get(runId);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return undefined;
    throw error;
  }
}

function turnsOf(groups: RunGroup[], run: PipelineRun | undefined): RunTurnPerformance[] {
  const known = new Map((run?.turns ?? []).map((turn) => [turn.id, turn]));
  const byTurn = groupBy(
    groups.filter((group) => group.turn_id !== null),
    (group) => group.turn_id as string,
  );
  return [...byTurn]
    .map(([turnId, turnGroups]) => {
      const [first] = turnGroups as [RunGroup];
      const turn = known.get(turnId);
      const agentId = turn?.agentId ?? first.agent_id;
      return {
        at: turn?.createdAt ?? first.first_at,
        entry: {
          turnId,
          stage: turn?.stage ?? first.stage ?? NONE,
          kind: turn?.kind ?? first.turn_kind ?? NONE,
          ...(agentId === null ? {} : { agentId }),
          ...(turn === undefined ? {} : { round: turn.round, attempts: turn.attempts ?? 1 }),
          calls: sum(turnGroups.map((group) => group.calls)),
          modelMs: sum(turnGroups.map((group) => group.duration_ms)),
          ...totals(turnGroups),
          models: distinctModels(turnGroups),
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
  const model = filter.model;
  // A run counts when any of its calls in range is on the model, and then all its calls in range are summed.
  const inModel =
    model === undefined
      ? undefined
      : whereOf(filter, ["provider = ?", "model = ?"], [model.provider, model.model]);
  const { where, params } = whereOf(
    filter,
    [
      "run_id IS NOT NULL",
      ...(inModel === undefined
        ? []
        : [`run_id IN (SELECT run_id FROM usage_model_calls ${inModel.where})`]),
    ],
    inModel?.params ?? [],
  );
  const groups = store.all<RunGroup>(
    `SELECT run_id, workspace_id, project_id, agent_id, turn_id, stage, turn_kind, provider, model, local,
      MIN(started_at) AS first_at, ${SUMS}
     FROM usage_model_calls ${where}
     GROUP BY run_id, workspace_id, project_id, agent_id, turn_id, stage, turn_kind, provider, model, local
     ORDER BY first_at`,
    ...params,
  );
  const runs = [...groupBy(groups, (group) => group.run_id)]
    .sort(([, a], [, b]) => (b[0]?.first_at ?? 0) - (a[0]?.first_at ?? 0))
    .map(([runId, runGroups]): RunPerformance => {
      const [first] = runGroups as [RunGroup];
      const run = runOf(deps.pipelines, runId);
      const card =
        first.workspace_id === null ? undefined : deps.cards.forWorkspace(first.workspace_id)[0];
      const outcome = outcomes.get(runId);
      const wallMs = run === undefined ? undefined : (run.endedAt ?? deps.now) - run.createdAt;
      const workerModelMs =
        run?.workerAgentId === undefined
          ? undefined
          : sum(
              runGroups
                .filter((group) => group.agent_id === run.workerAgentId)
                .map((group) => group.duration_ms),
            );
      return {
        runId,
        ...(first.workspace_id === null ? {} : { workspaceId: first.workspace_id }),
        ...(first.project_id === null ? {} : { projectId: first.project_id }),
        ...(run === undefined || wallMs === undefined
          ? {}
          : {
              ...(run.name === undefined ? {} : { name: run.name }),
              pipelineId: run.pipelineId,
              state: run.state,
              createdAt: run.createdAt,
              ...(run.endedAt === undefined ? {} : { endedAt: run.endedAt }),
              wallMs,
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
        calls: sum(runGroups.map((group) => group.calls)),
        ...totals(runGroups),
        models: distinctModels(runGroups),
        modelMs: sum(runGroups.map((group) => group.duration_ms)),
        ...(workerModelMs === undefined || wallMs === undefined
          ? {}
          : { workerModelMs, workerWaitMs: wallMs - workerModelMs }),
        turns: turnsOf(runGroups, run),
      };
    });
  return { runs };
}
