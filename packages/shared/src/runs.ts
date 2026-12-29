import Type, { type Static } from "typebox";
import { ModelRef } from "./agents.js";
import { PrReviewEvidence, ReviewAcceptance } from "./pipelines.js";
import { SettingsOverrideValues } from "./projects.js";

/** Where a lane is. `approval`: its model waits for the user. `waiting`: its wave has not come. */
export const LaneState = Type.Union([
  Type.Literal("approval"),
  Type.Literal("waiting"),
  Type.Literal("starting"),
  Type.Literal("running"),
  Type.Literal("passed"),
  Type.Literal("failed"),
  Type.Literal("changes_requested"),
  Type.Literal("declined"),
  Type.Literal("merging"),
  Type.Literal("merged"),
  Type.Literal("cancelled"),
]);
export type LaneState = Static<typeof LaneState>;

/** Where a run is. `cancelled`: the user stopped it. `finished`: its PR opened. */
export const RunState = Type.Union([
  Type.Literal("running"),
  Type.Literal("cancelled"),
  Type.Literal("finished"),
]);
export type RunState = Static<typeof RunState>;

export const Lane = Type.Object({
  id: Type.String(),
  runId: Type.String(),
  name: Type.String(),
  wave: Type.Integer({ minimum: 1 }),
  dependsOn: Type.Array(Type.String()),
  /** The artifact path of the brief, in the run workspace. */
  brief: Type.String(),
  /** The card this lane does, from kanban. */
  cardId: Type.Optional(Type.String()),
  pipeline: Type.String(),
  model: Type.Optional(ModelRef),
  state: LaneState,
  /** The lane's own workspace, once it has one. */
  workspaceId: Type.Optional(Type.String()),
  message: Type.Optional(Type.String()),
  /** The lane's current pipeline run, once it has one. */
  pipelineRunId: Type.Optional(Type.String()),
  /** Why the launch or pipeline is blocked until the user fixes the cause and presses Retry. */
  blocked: Type.Optional(Type.String()),
  /** Retry this job, not a pipeline, when launch is blocked. */
  launchJobId: Type.Optional(Type.String()),
  /** The merge job's current step while the lane is `merging`: `merging`, `gate <action>`, `committing`, `pushing`. */
  mergeStep: Type.Optional(Type.String()),
  /** The lane fixes an observed bug: its runs' regression tests need a fail-first proof. Absent when not. */
  bugFix: Type.Optional(Type.Literal(true)),
  createdAt: Type.Integer(),
});
export type Lane = Static<typeof Lane>;

/** A question a lane agent asked its coordinator. */
export const RunQuestion = Type.Object({
  id: Type.String(),
  runId: Type.String(),
  laneId: Type.String(),
  /** The lane agent that asked, and gets the answer. */
  agentId: Type.String(),
  question: Type.String(),
  answer: Type.Optional(Type.String()),
  state: Type.Union([Type.Literal("open"), Type.Literal("answered")]),
  createdAt: Type.Integer(),
});
export type RunQuestion = Static<typeof RunQuestion>;

export const Run = Type.Object({
  id: Type.String(),
  projectId: Type.String(),
  /** The run workspace, on the run's line. */
  workspaceId: Type.String(),
  line: Type.String(),
  base: Type.String(),
  /** Actions that must pass before a lane's merge is committed. */
  gates: Type.Array(Type.String()),
  state: RunState,
  coordinatorAgentId: Type.String(),
  createdAt: Type.Integer(),
  lanes: Type.Array(Lane),
  /** The questions of its lanes that wait for an answer. */
  questions: Type.Array(RunQuestion),
});
export type Run = Static<typeof Run>;

/** One lane as `run_status` gives it to the run's agents. */
export const LaneStatus = Type.Object({
  id: Type.String(),
  name: Type.String(),
  wave: Type.Integer({ minimum: 1 }),
  state: LaneState,
  /** The name of the lane's workspace. */
  workspace: Type.Optional(Type.String()),
  /** The current stage of the lane's pipeline run. */
  stage: Type.Optional(Type.String()),
  /** The highest round of that stage's turns. */
  round: Type.Optional(Type.Integer()),
  blocked: Type.Optional(Type.String()),
  message: Type.Optional(Type.String()),
  /** The artifact path of the lane's diff, once it has passed. */
  diff: Type.Optional(Type.String()),
});
export type LaneStatus = Static<typeof LaneStatus>;

/** A run and its lanes, for the coordinator and lane agents (`GET /api/bridge/run-status/:id`). */
export const RunStatus = Type.Object({
  runId: Type.String(),
  name: Type.String(),
  state: RunState,
  lanes: Type.Array(LaneStatus),
});
export type RunStatus = Static<typeof RunStatus>;

export const RunList = Type.Object({ runs: Type.Array(Run) });
export type RunList = Static<typeof RunList>;

/** The only event of topic `runs:list`: every run, newest first. */
export const RunEvent = Type.Object({
  type: Type.Literal("runs"),
  runs: Type.Array(Run),
});
export type RunEvent = Static<typeof RunEvent>;

export const CreateRunRequest = Type.Object(
  {
    projectId: Type.String({ minLength: 1 }),
    name: Type.String({ minLength: 1, maxLength: 120 }),
    /** Default: the main copy's current line. */
    base: Type.Optional(Type.String({ minLength: 1 })),
    /** Default: `check` and `test`. */
    gates: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
    /** The settings override of the run workspace and every lane workspace. */
    settings: Type.Optional(SettingsOverrideValues),
  },
  { additionalProperties: false },
);
export type CreateRunRequest = Static<typeof CreateRunRequest>;

export const StartLaneRequest = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 120 }),
    /** The artifact path of the brief, in the run workspace. */
    brief: Type.String({ minLength: 1 }),
    /** The id of the card this lane does; pi-spore moves it with the run. */
    cardId: Type.Optional(Type.String({ minLength: 1 })),
    wave: Type.Integer({ minimum: 1 }),
    /** Lane ids of the same run. */
    dependsOn: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    /** Default: `default`. */
    pipeline: Type.Optional(Type.String({ minLength: 1 })),
    model: Type.Optional(ModelRef),
    /**
     * The lane fixes an observed bug, so its regression tests need a fail-first proof.
     * Default: true when the lane's card has the `bug` label, else false.
     */
    bugFix: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type StartLaneRequest = Static<typeof StartLaneRequest>;

export const ReviseLaneRequest = Type.Object(
  {
    laneId: Type.String({ minLength: 1 }),
    brief: Type.String({ minLength: 1 }),
    model: Type.Optional(ModelRef),
  },
  { additionalProperties: false },
);
export type ReviseLaneRequest = Static<typeof ReviseLaneRequest>;

export const MergeLaneRequest = Type.Object(
  {
    laneId: Type.String({ minLength: 1 }),
    ...ReviewAcceptance.properties,
  },
  { additionalProperties: false },
);
export type MergeLaneRequest = Static<typeof MergeLaneRequest>;

/**
 * Drops a lane that will not merge. `reason` says why, so the run PR approval can show the user the
 * dropped work before its PR opens.
 */
export const DeclineLaneRequest = Type.Object(
  {
    laneId: Type.String({ minLength: 1 }),
    reason: Type.String({ minLength: 1, maxLength: 2_000 }),
  },
  { additionalProperties: false },
);
export type DeclineLaneRequest = Static<typeof DeclineLaneRequest>;

/** The user's decline on the Runs page, where the lane id is in the route. */
export const DeclineLaneBody = Type.Object(
  { reason: Type.String({ minLength: 1, maxLength: 2_000 }) },
  { additionalProperties: false },
);
export type DeclineLaneBody = Static<typeof DeclineLaneBody>;

export const AskCoordinatorRequest = Type.Object(
  { question: Type.String({ minLength: 1, maxLength: 4_000 }) },
  { additionalProperties: false },
);
export type AskCoordinatorRequest = Static<typeof AskCoordinatorRequest>;

export const AnswerLaneRequest = Type.Object(
  {
    questionId: Type.String({ minLength: 1 }),
    answer: Type.String({ minLength: 1, maxLength: 8_000 }),
  },
  { additionalProperties: false },
);
export type AnswerLaneRequest = Static<typeof AnswerLaneRequest>;

export const OpenRunPrRequest = Type.Object(
  {
    reviewRunId: Type.Optional(Type.String({ minLength: 1 })),
    title: Type.String({ minLength: 1, maxLength: 256 }),
    body: Type.String({ maxLength: 65_536 }),
    ...ReviewAcceptance.properties,
  },
  { additionalProperties: false },
);
export type OpenRunPrRequest = Static<typeof OpenRunPrRequest>;

export const DeclinedLaneSummary = Type.Object(
  {
    id: Type.String(),
    name: Type.String(),
    reason: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type DeclinedLaneSummary = Static<typeof DeclinedLaneSummary>;

/** What a `run-pr` approval holds. The user may edit `title` and `body` on approve, not the rest. */
export const RunPrSubject = Type.Object(
  {
    runId: Type.String(),
    title: Type.String(),
    body: Type.String(),
    base: Type.String(),
    head: Type.String(),
    /** Trusted server-verified review summary; separate from editable text and declined-lane notes. */
    evidence: Type.Optional(PrReviewEvidence),
    /** Untrusted or user-written reasons for lanes that were not merged. */
    declinedLanes: Type.Optional(Type.Array(DeclinedLaneSummary)),
  },
  { additionalProperties: false },
);
export type RunPrSubject = Static<typeof RunPrSubject>;
