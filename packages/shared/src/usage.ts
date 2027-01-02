import Type, { type Static } from "typebox";
import { AgentRole } from "./agents.js";
import { PipelineRunState } from "./pipelines.js";

/** One plan window as the Usage screen shows it. */
export const UsageWindow = Type.Object({
  /** `5h`, `7d`, or a length such as `60m`. */
  name: Type.String(),
  /** Share used, 0 to 1. */
  utilization: Type.Number(),
  resetsAt: Type.Optional(Type.Number()),
  seenAt: Type.Number(),
  ageMs: Type.Number(),
  /** Why the router ignores the number. Absent when it is fresh. */
  stale: Type.Optional(Type.String()),
});
export type UsageWindow = Static<typeof UsageWindow>;

export const UltraUsage = Type.Object({
  result: Type.Union([
    Type.Literal("success"),
    Type.Literal("exhausted"),
    Type.Literal("sign-in"),
    Type.Literal("transient"),
    Type.Literal("unknown"),
  ]),
  stale: Type.Boolean(),
  exhaustion: Type.Optional(
    Type.Object({
      seenAt: Type.Number(),
      estimatedResetAt: Type.Optional(Type.Number()),
      stale: Type.Boolean(),
    }),
  ),
});
export type UltraUsage = Static<typeof UltraUsage>;

export const UsagePlan = Type.Object({
  plan: Type.String(),
  status: Type.Optional(Type.String()),
  source: Type.String(),
  seenAt: Type.Number(),
  ageMs: Type.Number(),
  windows: Type.Array(UsageWindow),
  ultra: Type.Optional(UltraUsage),
});
export type UsagePlan = Static<typeof UsagePlan>;

/** A fresh window over a threshold. */
export const UsageWarning = Type.Object({
  plan: Type.String(),
  window: Type.String(),
  utilization: Type.Number(),
  message: Type.String(),
});
export type UsageWarning = Static<typeof UsageWarning>;

export const UsagePlansResponse = Type.Object({
  plans: Type.Array(UsagePlan),
  warnings: Type.Array(UsageWarning),
  thresholds: Type.Object({ weekly: Type.Number(), fiveHour: Type.Number() }),
  maxAgeMinutes: Type.Number(),
  /** Plan files that could not be read, with the reason. */
  errors: Type.Array(Type.String()),
});
export type UsagePlansResponse = Static<typeof UsagePlansResponse>;

/** Token use of one model by one role in one workspace, or in a plain Pi session. */
export const TokenUseRow = Type.Object({
  projectId: Type.Optional(Type.String()),
  projectName: Type.String(),
  /** Missing for a plain Pi session, which belongs to no workspace. */
  workspaceId: Type.Optional(Type.String()),
  workspaceName: Type.String(),
  /** The agent's role from its launch record. Missing for a plain Pi session and for one whose agent is gone. */
  role: Type.Optional(AgentRole),
  /** Seen in a plain Pi session outside pi-spore. */
  external: Type.Boolean(),
  provider: Type.String(),
  model: Type.String(),
  /** A local model: free, whatever the session file says. */
  local: Type.Boolean(),
  requests: Type.Integer(),
  input: Type.Integer(),
  output: Type.Integer(),
  cacheRead: Type.Integer(),
  cacheWrite: Type.Integer(),
  /** Dollars from the model catalog's prices. Subscription models through claude-bridge show 0. */
  cost: Type.Number(),
});
export type TokenUseRow = Static<typeof TokenUseRow>;

export const TokenUseResponse = Type.Object({
  rows: Type.Array(TokenUseRow),
  sessions: Type.Integer(),
  /** Lines in session files that were not JSON, such as a partial last line after a crash. */
  skippedLines: Type.Integer(),
});
export type TokenUseResponse = Static<typeof TokenUseResponse>;

/** One routing decision of the router. Other fields of the record are kept but not typed here. */
export const RoutingDecision = Type.Object({
  at: Type.Number(),
  kind: Type.String(),
  stage: Type.Optional(Type.String()),
  runtime: Type.Optional(Type.String()),
  route: Type.String(),
  /** Lines written before rungs and plans existed lack these two. */
  rung: Type.Optional(Type.Integer()),
  plan: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  thinking: Type.Optional(Type.String()),
  reasons: Type.Array(Type.String()),
  sessionId: Type.Optional(Type.String()),
  cwd: Type.Optional(Type.String()),
  agentId: Type.Optional(Type.String()),
  workspaceId: Type.Optional(Type.String()),
  estimate: Type.Optional(Type.Number()),
  budget: Type.Optional(Type.Number()),
  jev: Type.Optional(Type.Record(Type.String(), Type.Union([Type.Number(), Type.String()]))),
  threshold: Type.Optional(Type.Number()),
  heavyThreshold: Type.Optional(Type.Number()),
  pressure: Type.Optional(Type.Boolean()),
  usage: Type.Optional(Type.Array(Type.String())),
});
export type RoutingDecision = Static<typeof RoutingDecision>;

export const RoutingDecisionsResponse = Type.Object({
  decisions: Type.Array(RoutingDecision),
  /** Lines of the decision file that did not parse. */
  skipped: Type.Integer(),
});
export type RoutingDecisionsResponse = Static<typeof RoutingDecisionsResponse>;

/** One tenth of the 0 to 1 range for one Jev question. */
export const CalibrationBucket = Type.Object({
  from: Type.Number(),
  to: Type.Number(),
  /** Decisions whose answer to the question falls here. */
  answers: Type.Integer(),
  /** Local runs with a verdict among those decisions. */
  localOutcomes: Type.Integer(),
  passed: Type.Integer(),
  /** False under the minimum sample: too little data to read a share. */
  enough: Type.Boolean(),
});
export type CalibrationBucket = Static<typeof CalibrationBucket>;

/** What a bar between 0.1 and 0.9 would have done to the decisions Jev answered. */
export const CalibrationBar = Type.Object({
  bar: Type.Number(),
  decisions: Type.Integer(),
  /** Decisions whose cheap answers are all at or above the bar and whose heavy answers reach `heavyThreshold`. */
  wouldGoLocal: Type.Integer(),
  localOutcomes: Type.Integer(),
  passed: Type.Integer(),
  enough: Type.Boolean(),
});
export type CalibrationBar = Static<typeof CalibrationBar>;

/** Decisions on one rung that went to one place, and how the runs that followed them ended. */
export const CalibrationRung = Type.Object({
  rung: Type.Integer(),
  /** `local`, else the ladder plan (`wait` when no plan had room). */
  place: Type.String(),
  decisions: Type.Integer(),
  /** Runs with a verdict that joined these decisions. */
  outcomes: Type.Integer(),
  passed: Type.Integer(),
});
export type CalibrationRung = Static<typeof CalibrationRung>;

/** How the local outcomes of one local model ended. The means are over its outcomes. */
export const CalibrationModel = Type.Object({
  model: Type.String(),
  outcomes: Type.Integer(),
  passed: Type.Integer(),
  reviewRounds: Type.Number(),
  fixPasses: Type.Number(),
});
export type CalibrationModel = Static<typeof CalibrationModel>;

export const CalibrationResponse = Type.Object({
  /** `router.threshold` now. */
  threshold: Type.Number(),
  /** `router.heavyThreshold` now. */
  heavyThreshold: Type.Number(),
  /** `router.explore` now. */
  explore: Type.Number(),
  minSample: Type.Integer(),
  /** Router decisions with Jev answers. */
  decisions: Type.Integer(),
  /** The model the buckets, bars, and suggested bar count: the first local target now. Absent with no local target. */
  model: Type.Optional(Type.String()),
  /** Local decisions of `model` that a pipeline run with a verdict joined. */
  outcomes: Type.Integer(),
  buckets: Type.Object({
    bounded: Type.Array(CalibrationBucket),
    explicit: Type.Array(CalibrationBucket),
    visual: Type.Array(CalibrationBucket),
    straightforward: Type.Array(CalibrationBucket),
    foundational: Type.Array(CalibrationBucket),
    design: Type.Array(CalibrationBucket),
  }),
  bars: Type.Array(CalibrationBar),
  rungs: Type.Array(CalibrationRung),
  /** One row per local model with outcomes, most outcomes first. */
  localModels: Type.Array(CalibrationModel),
  /** The lowest bar with enough local outcomes and at least 90% passed. Absent when none qualifies. */
  suggestedBar: Type.Optional(Type.Number()),
  /** Lines of the decision file that did not parse. */
  skipped: Type.Integer(),
});
export type CalibrationResponse = Static<typeof CalibrationResponse>;

/** Apply a suggested bar, or turn exploring off. Exploring can only be turned off here. */
export const UsageRouterRequest = Type.Object(
  { threshold: Type.Optional(Type.Number()), explore: Type.Optional(Type.Literal(0)) },
  { additionalProperties: false },
);
export type UsageRouterRequest = Static<typeof UsageRouterRequest>;

/** One model call's numbers for the stats line under a reply. No text, and no ids. */
export const CallStats = Type.Object({
  /** The message's `timestamp`. */
  startedAt: Type.Integer(),
  provider: Type.String(),
  model: Type.String(),
  firstTokenAt: Type.Union([Type.Number(), Type.Null()]),
  durationMs: Type.Number(),
  // Numbers, not integers: a backfilled count can be fractional, and SQLite keeps it so.
  input: Type.Number(),
  cacheRead: Type.Number(),
  cacheWrite: Type.Number(),
  output: Type.Number(),
  reasoning: Type.Number(),
  prefillTps: Type.Union([Type.Number(), Type.Null()]),
  decodeTps: Type.Union([Type.Number(), Type.Null()]),
  stopReason: Type.String(),
  /** Read back from a session file, so it has no first token or speeds. */
  backfilled: Type.Boolean(),
});
export type CallStats = Static<typeof CallStats>;

/**
 * Events of the `usage:calls:<agentId>` topic: the calls at subscribe time, then each new call. A call stored while
 * the snapshot is read can arrive twice, so a consumer keeps one entry per `startedAt`.
 */
export const CallStatsEvent = Type.Union([
  Type.Object({
    type: Type.Literal("snapshot"),
    show: Type.Boolean(),
    calls: Type.Array(CallStats),
  }),
  Type.Object({ type: Type.Literal("call"), call: CallStats }),
]);
export type CallStatsEvent = Static<typeof CallStatsEvent>;

const NumberOrNull = Type.Union([Type.Number(), Type.Null()]);

/** The nearest-rank p50 and p90 of `n` values; both null when `n` is 0. */
export const SpeedSummary = Type.Object({
  p50: NumberOrNull,
  p90: NumberOrNull,
  n: Type.Integer(),
});
export type SpeedSummary = Static<typeof SpeedSummary>;

export const UsageTokens = Type.Object({
  input: Type.Number(),
  cacheRead: Type.Number(),
  cacheWrite: Type.Number(),
  output: Type.Number(),
  reasoning: Type.Number(),
});
export type UsageTokens = Static<typeof UsageTokens>;

/** How many calls a model made, per role and per stage (a call without one counts under `(none)`). */
export const ModelMix = Type.Object({
  roles: Type.Record(Type.String(), Type.Integer()),
  stages: Type.Record(Type.String(), Type.Integer()),
});
export type ModelMix = Static<typeof ModelMix>;

export const ModelPerformance = Type.Object({
  provider: Type.String(),
  model: Type.String(),
  /** Any of its rows is local. */
  local: Type.Boolean(),
  calls: Type.Integer(),
  /** Rows read back from session files: no first token, no speeds. */
  backfilledCalls: Type.Integer(),
  /** Rows with a first token. */
  timedCalls: Type.Integer(),
  decodeTps: SpeedSummary,
  prefillTps: SpeedSummary,
  firstTokenMs: SpeedSummary,
  tokens: UsageTokens,
  /** cacheRead ÷ (input + cacheRead + cacheWrite); null when that sum is 0. */
  cacheShare: NumberOrNull,
  stopReasons: Type.Record(Type.String(), Type.Integer()),
  /** Calls that ended in `error` or `aborted`. */
  failures: Type.Integer(),
  /** Dollars; a local row counts 0, and a row without a price adds 0. */
  cost: Type.Number(),
  /** Rows with a price, or local. */
  pricedCalls: Type.Integer(),
  mix: ModelMix,
});
export type ModelPerformance = Static<typeof ModelPerformance>;

export const ModelsPerformanceResponse = Type.Object({
  /** Most calls first. */
  models: Type.Array(ModelPerformance),
  /** Fewest calls before a percentile means much. */
  minSample: Type.Integer(),
  /** The oldest `startedAt` still held as a raw row, whatever the filters; null for an empty table. */
  oldestRawAt: Type.Union([Type.Integer(), Type.Null()]),
  table: Type.Object({ rows: Type.Integer(), bytes: Type.Number() }),
});
export type ModelsPerformanceResponse = Static<typeof ModelsPerformanceResponse>;

export const UsageTrendBucket = Type.Union([Type.Literal("day"), Type.Literal("week")]);
export type UsageTrendBucket = Static<typeof UsageTrendBucket>;

export const ModelTrendPoint = Type.Object({
  /** UTC start of the day, or of the week (Monday), in epoch ms. */
  start: Type.Integer(),
  calls: Type.Integer(),
  /** `error` and `aborted` calls. */
  failures: Type.Integer(),
  output: Type.Number(),
  /** Dollars. Calls without a price add 0: compare `pricedCalls` with `calls`. */
  cost: Type.Number(),
  /** Calls with a price, or local; a rolled-up day adds its `priced_calls`. */
  pricedCalls: Type.Integer(),
  cacheShare: NumberOrNull,
  decodeTps: SpeedSummary,
  prefillTps: SpeedSummary,
  firstTokenMs: SpeedSummary,
  /** Some of its days come from the daily rollup: its percentiles are call-weighted means of day percentiles. */
  approximate: Type.Boolean(),
});
export type ModelTrendPoint = Static<typeof ModelTrendPoint>;

export const ModelTrendResponse = Type.Object({
  provider: Type.String(),
  model: Type.String(),
  bucket: UsageTrendBucket,
  /** Oldest first; a bucket without calls has no point. */
  points: Type.Array(ModelTrendPoint),
});
export type ModelTrendResponse = Static<typeof ModelTrendResponse>;

export const RunTurnPerformance = Type.Object({
  turnId: Type.String(),
  stage: Type.String(),
  kind: Type.String(),
  agentId: Type.Optional(Type.String()),
  /** From the run's turn; absent when the run is gone. */
  round: Type.Optional(Type.Integer()),
  attempts: Type.Optional(Type.Integer()),
  calls: Type.Integer(),
  modelMs: Type.Number(),
  tokens: UsageTokens,
  cacheShare: NumberOrNull,
  cost: Type.Number(),
  pricedCalls: Type.Integer(),
  /** Distinct `provider/model`. */
  models: Type.Array(Type.String()),
});
export type RunTurnPerformance = Static<typeof RunTurnPerformance>;

export const RunPerformance = Type.Object({
  runId: Type.String(),
  workspaceId: Type.Optional(Type.String()),
  projectId: Type.Optional(Type.String()),
  /** `name` to `retries` come from the run itself and are absent when it is gone. */
  name: Type.Optional(Type.String()),
  pipelineId: Type.Optional(Type.String()),
  state: Type.Optional(PipelineRunState),
  createdAt: Type.Optional(Type.Integer()),
  endedAt: Type.Optional(Type.Integer()),
  /** Ended or now, minus created. */
  wallMs: Type.Optional(Type.Number()),
  /** Σ of each turn's attempts − 1. */
  retries: Type.Optional(Type.Integer()),
  card: Type.Optional(Type.Object({ id: Type.String(), title: Type.String() })),
  outcome: Type.Optional(
    Type.Object({
      state: Type.String(),
      verdict: Type.Union([Type.String(), Type.Null()]),
      reviewRounds: Type.Integer(),
      fixPasses: Type.Integer(),
    }),
  ),
  calls: Type.Integer(),
  tokens: UsageTokens,
  cacheShare: NumberOrNull,
  cost: Type.Number(),
  pricedCalls: Type.Integer(),
  models: Type.Array(Type.String()),
  /** Σ of `durationMs` of all its calls. */
  modelMs: Type.Number(),
  /** Σ of `durationMs` of the worker's calls; absent when the run is gone or has no worker. */
  workerModelMs: Type.Optional(Type.Number()),
  /** `wallMs` − `workerModelMs`. */
  workerWaitMs: Type.Optional(Type.Number()),
  turns: Type.Array(RunTurnPerformance),
});
export type RunPerformance = Static<typeof RunPerformance>;

export const RunsPerformanceResponse = Type.Object({
  /** Newest first, by the run's first call. */
  runs: Type.Array(RunPerformance),
});
export type RunsPerformanceResponse = Static<typeof RunsPerformanceResponse>;
