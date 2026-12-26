import Type, { type Static } from "typebox";
import { ActionRunStatus } from "./actions.js";
import { ModelRef, StageRole } from "./agents.js";

/** The line that starts the log tail in a failed gate's message; the web splits the message here. */
export const GATE_LOG_HEADING = "Log (last 4 KB):";

/** Ids and stage names of a pipeline file. */
export const PIPELINE_ID_PATTERN = "^[a-z0-9][a-z0-9_-]{0,63}$";
const PipelineName = Type.String({ pattern: PIPELINE_ID_PATTERN });

/**
 * One `[[stage]]` of a pipeline file, as written. A stage is an agent stage (`role`) or a gate stage (`gates`); the
 * keys of the other kind are refused when the file is read. Defaults (`rounds` 1, `fix_passes` 0) apply when the
 * stage runs.
 */
export const PipelineStage = Type.Object(
  {
    name: PipelineName,
    role: Type.Optional(StageRole),
    /** The worker stage makes no new agent: it gives the brief to the worker of the run named by `previousRunId`. */
    worker: Type.Optional(Type.Literal("reuse")),
    model: Type.Optional(ModelRef),
    /** Only `route` is built: the model `spore/auto`. */
    tier: Type.Optional(Type.String()),
    rounds: Type.Optional(Type.Integer({ minimum: 1 })),
    fix_passes: Type.Optional(Type.Union([Type.Literal(0), Type.Literal(1)])),
    early_stop: Type.Optional(Type.Literal("jev")),
    /** @deprecated Accepted in pipeline files and saved runs, but ignored. */
    min_strength_over: Type.Optional(PipelineName),
    gates: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
    fail_first: Type.Optional(Type.Literal("artifact")),
    /** The stage joins the parallel group of the stage before it. */
    with_previous: Type.Optional(Type.Boolean()),
    /** Reviewer stages only: an approved review's findings get a polish turn. A missing key means `true`. */
    polish: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type PipelineStage = Static<typeof PipelineStage>;

/** The parallel groups of a pipeline's stages: each group lists its stage indexes in order. A stage
 * without `with_previous = true` starts a new group. */
export function stageGroups(stages: readonly PipelineStage[]): number[][] {
  const groups: number[][] = [];
  stages.forEach((stage, index) => {
    const last = groups.at(-1);
    if (stage.with_previous === true && last) last.push(index);
    else groups.push([index]);
  });
  return groups;
}

/** A pipeline file (`<id>.toml`) after TOML parsing. */
export const PipelineFile = Type.Object(
  { id: PipelineName, stage: Type.Array(PipelineStage, { minItems: 1 }) },
  { additionalProperties: false },
);
export type PipelineFile = Static<typeof PipelineFile>;

export const PipelineSource = Type.Union([
  Type.Literal("user"),
  Type.Literal("project"),
  Type.Literal("built-in"),
]);
export type PipelineSource = Static<typeof PipelineSource>;

/** A pipeline a workspace can start. A bad file has `error` in place of `hash` and `stages`. */
export const PipelineView = Type.Object({
  id: Type.String(),
  source: PipelineSource,
  path: Type.Optional(Type.String()),
  /** SHA-256 of the file's bytes, in hex. */
  hash: Type.Optional(Type.String()),
  stages: Type.Optional(Type.Array(PipelineStage)),
  error: Type.Optional(Type.String()),
});
export type PipelineView = Static<typeof PipelineView>;

export const PipelineList = Type.Object({ pipelines: Type.Array(PipelineView) });
export type PipelineList = Static<typeof PipelineList>;

const RunName = Type.Optional(Type.String({ minLength: 1, maxLength: 80 }));

export const StartPipelineRequest = Type.Object(
  {
    pipeline: Type.String(),
    brief: Type.String({ minLength: 1 }),
    name: RunName,
    bugFix: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type StartPipelineRequest = Static<typeof StartPipelineRequest>;

/** The leftover cuts of a passed run, for its worker: one removal or simplification each. */
export const Cuts = Type.Array(Type.String({ minLength: 1, maxLength: 500 }), {
  minItems: 1,
  maxItems: 20,
});

export const BridgeCutRunRequest = Type.Object({ cuts: Cuts }, { additionalProperties: false });
export type BridgeCutRunRequest = Static<typeof BridgeCutRunRequest>;

const Finding = Type.Object(
  {
    severity: Type.Union([
      Type.Literal("blocking"),
      Type.Literal("important"),
      Type.Literal("minor"),
    ]),
    title: Type.String({ minLength: 1 }),
    detail: Type.Optional(Type.String()),
    file: Type.Optional(Type.String()),
    line: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false },
);

/**
 * A new test or an existing regression test. A regression test needs a workspace artifact showing it fail for
 * the observed bug before the fix (or with the fix reverted), then pass with the fix. Other tests need no proof.
 */
export const TestProof = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    regression: Type.Optional(Type.Boolean()),
    proof: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
export type TestProof = Static<typeof TestProof>;

export const isPrConflictBrief = (brief: string) => /^PR-conflict\b/.test(brief);

export const defaultPipelineForBrief = (brief: string) =>
  isPrConflictBrief(brief) ? "pr-conflict" : "default";

export const BridgeStartPipelineRequest = Type.Object(
  {
    brief: Type.String({ minLength: 1 }),
    pipeline: Type.Optional(Type.String({ minLength: 1 })),
    name: RunName,
    bugFix: Type.Optional(Type.Boolean()),
    review: Type.Optional(
      Type.Object({ tests: Type.Array(TestProof) }, { additionalProperties: false }),
    ),
    taskReview: Type.Optional(
      Type.Object({ tests: Type.Array(TestProof) }, { additionalProperties: false }),
    ),
  },
  { additionalProperties: false },
);
export type BridgeStartPipelineRequest = Static<typeof BridgeStartPipelineRequest>;

/**
 * The worker's answer to one finding of a polish turn or a last fix, or to one cut of a cut task, by its 1-based
 * number in the prompt.
 */
export const PolishResponse = Type.Object(
  {
    finding: Type.Integer({ minimum: 1 }),
    status: Type.Union([Type.Literal("fixed"), Type.Literal("declined")]),
    reason: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
  },
  { additionalProperties: false },
);
export type PolishResponse = Static<typeof PolishResponse>;

/** What a stage agent sends through the `report` tool, and the only way its turn ends. */
export const StageReport = Type.Object(
  {
    /** The turn id the prompt names. */
    turn: Type.String(),
    summary: Type.String({ minLength: 1, maxLength: 20_000 }),
    /** Required for reviewer roles, refused for the worker. */
    verdict: Type.Optional(Type.Union([Type.Literal("approve"), Type.Literal("revise")])),
    findings: Type.Optional(Type.Array(Finding)),
    /** Reviewer confirms inspection of every omission and applicable visual checks for this digest. */
    inspectedOmissions: Type.Optional(Type.String({ pattern: "^[0-9a-f]{64}$" })),
    /** Worker only. */
    tests: Type.Optional(Type.Array(TestProof)),
    /** Polish turn, last fix, or cut task only: one response per finding or cut number. */
    responses: Type.Optional(Type.Array(PolishResponse)),
    /** Reviewer only: Jev's answer on stopping early. */
    earlyStop: Type.Optional(
      Type.Object(
        {
          stop: Type.Boolean(),
          probability: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
          error: Type.Optional(Type.String()),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type StageReport = Static<typeof StageReport>;

export const PipelineTurnKind = Type.Union([
  Type.Literal("task"),
  Type.Literal("fix"),
  Type.Literal("review"),
  Type.Literal("polish"),
]);
export type PipelineTurnKind = Static<typeof PipelineTurnKind>;

/** What a stage agent sends through `ask_orchestrator`. */
export const AskStageRequest = Type.Object(
  { question: Type.String({ minLength: 1, maxLength: 4_000 }) },
  { additionalProperties: false },
);
export type AskStageRequest = Static<typeof AskStageRequest>;

/** What the asking chat sends through `answer_stage`. */
export const AnswerStageRequest = Type.Object(
  {
    questionId: Type.String({ minLength: 1 }),
    answer: Type.String({ minLength: 1, maxLength: 8_000 }),
  },
  { additionalProperties: false },
);
export type AnswerStageRequest = Static<typeof AnswerStageRequest>;

/** A stage agent's question to the chat that answers it. */
export const StageQuestion = Type.Object({
  id: Type.String(),
  runId: Type.String(),
  turnId: Type.String(),
  /** The stage agent that asked. */
  agentId: Type.String(),
  /** The chat that answers. */
  askedAgentId: Type.String(),
  question: Type.String(),
  answer: Type.Optional(Type.String()),
  state: Type.Union([Type.Literal("open"), Type.Literal("answered")]),
  createdAt: Type.Integer(),
  answeredAt: Type.Optional(Type.Integer()),
});
export type StageQuestion = Static<typeof StageQuestion>;

/** One prompt to a stage agent and the report that answered it. */
export const PipelineTurn = Type.Object({
  id: Type.String(),
  runId: Type.String(),
  stageIndex: Type.Integer(),
  stage: Type.String(),
  round: Type.Integer(),
  kind: PipelineTurnKind,
  role: StageRole,
  agentId: Type.String(),
  report: Type.Optional(StageReport),
  /** The router's newest decision for a worker turn's agent. Absent for a stage on a fixed model. */
  routing: Type.Optional(
    Type.Object({
      route: Type.Union([
        Type.Literal("local"),
        Type.Literal("cloud"),
        Type.Literal("spill"),
        Type.Literal("wait"),
      ]),
      model: Type.Optional(Type.String()),
      reasons: Type.Array(Type.String()),
    }),
  ),
  /**
   * The physical model the turn's agent answered on (`provider/id`). Before its first answer: the model the stage
   * started it on.
   */
  model: Type.Optional(Type.String()),
  createdAt: Type.Integer(),
  reportedAt: Type.Optional(Type.Integer()),
  /** Why the turn's agent failed. Fresh agent started a new agent in its place. */
  error: Type.Optional(Type.String()),
  /** How many times Retry sent this turn back to its agent, counting the first try. Absent for 1. */
  attempts: Type.Optional(Type.Integer()),
  /** Why a review turn's agent runs on another model than its role default: the default's plan was full. */
  modelNote: Type.Optional(Type.String()),
  /**
   * The open question of the run's open turn: the run waits for the chat `askedTitle` to answer it. That chat lives in
   * workspace `askedWorkspaceId`: a lane's coordinator lives in the run workspace, not the lane.
   */
  question: Type.Optional(
    Type.Object({
      id: Type.String(),
      question: Type.String(),
      askedAgentId: Type.String(),
      askedWorkspaceId: Type.String(),
      askedTitle: Type.String(),
    }),
  ),
  /** A fix turn's member stages whose findings it holds. Absent on fix turns from before parallel groups. */
  fixFor: Type.Optional(Type.Array(Type.String())),
});
export type PipelineTurn = Static<typeof PipelineTurn>;

export const PipelineRunState = Type.Union([
  Type.Literal("running"),
  Type.Literal("waiting_user"),
  Type.Literal("passed"),
  Type.Literal("failed"),
  Type.Literal("stopped"),
]);
export type PipelineRunState = Static<typeof PipelineRunState>;

/** One gate round of one gate member: `running` from when its round opens until its gates end. */
export const PipelineGateRun = Type.Object({
  stage: Type.String(),
  round: Type.Integer(),
  state: Type.Union([Type.Literal("running"), Type.Literal("passed"), Type.Literal("failed")]),
  attempts: Type.Optional(
    Type.Array(
      Type.Object({
        gate: Type.Integer(),
        action: Type.String(),
        runId: Type.String(),
        retry: Type.Boolean(),
        recheck: Type.Optional(Type.Literal(true)),
        status: ActionRunStatus,
        exitCode: Type.Optional(Type.Integer()),
        log: Type.Optional(Type.String()),
      }),
    ),
  ),
});
export type PipelineGateRun = Static<typeof PipelineGateRun>;

export const RecheckGateRequest = Type.Object(
  { failureId: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);

const GateRecheck = Type.Object({
  failureId: Type.String(),
  stage: Type.String(),
  round: Type.Integer(),
  action: Type.String(),
});
export type GateRecheck = Static<typeof GateRecheck>;

/** One execution of a pipeline on a workspace. `stages` and `hash` are those of the file when the run started. */
export const PipelineRun = Type.Object({
  id: Type.String(),
  workspaceId: Type.String(),
  pipelineId: Type.String(),
  /** The slice's name, a label only. */
  name: Type.Optional(Type.String()),
  source: PipelineSource,
  path: Type.Optional(Type.String()),
  hash: Type.String(),
  stages: Type.Array(PipelineStage),
  brief: Type.String(),
  /** The orchestrator chat that started the run. */
  askingAgentId: Type.String(),
  workerAgentId: Type.Optional(Type.String()),
  state: PipelineRunState,
  stageIndex: Type.Integer(),
  /** Why the run failed, stopped, or waits. */
  message: Type.Optional(Type.String()),
  /** Why a running run does not move: the error of its stage job, which waits for a fix and a retry. */
  blocked: Type.Optional(Type.String()),
  recheck: Type.Optional(GateRecheck),
  /** The user paused the run. Set only on a `running` run. */
  paused: Type.Optional(Type.Literal(true)),
  /** The run fixes an observed bug, so its regression tests need fail-first proofs. Set only when true. */
  bugFix: Type.Optional(Type.Literal(true)),
  /** The cuts a cut run sends to the worker of the passed run it follows. Set only on a cut run. */
  cuts: Type.Optional(Type.Array(Type.String())),
  /** Every test a worker reported, with its proof path when it has one. */
  tests: Type.Array(TestProof),
  turns: Type.Array(PipelineTurn),
  /**
   * One entry per gate member and gate round that started, in start order. A run that ended while a round ran keeps
   * that entry `running`.
   */
  gateRuns: Type.Array(PipelineGateRun),
  createdAt: Type.Integer(),
  endedAt: Type.Optional(Type.Integer()),
});
export type PipelineRun = Static<typeof PipelineRun>;

/** The lines that tell how the worker answered a cut run's cuts; none for a run without cuts. */
export const cutAnswerLines = (run: PipelineRun): string[] => {
  if (!run.cuts) return [];
  const task = run.turns.findLast(
    (turn) => turn.kind === "task" && !turn.error && turn.report !== undefined,
  );
  return [
    "Cuts:",
    ...run.cuts.map((cut, index) => {
      const response = task?.report?.responses?.find((r) => r.finding === index + 1);
      const answer =
        response === undefined
          ? "No response"
          : response.status === "fixed"
            ? "Done"
            : `Declined: ${response.reason}`;
      return `- ${index + 1}. ${cut}. ${answer}`;
    }),
  ];
};

export const PipelineRunList = Type.Object({ runs: Type.Array(PipelineRun) });
export type PipelineRunList = Static<typeof PipelineRunList>;

/** The only event of topic `pipelines:<workspace id>`: the workspace's runs, newest first. */
export const PipelineEvent = Type.Object({
  type: Type.Literal("runs"),
  runs: Type.Array(PipelineRun),
});
export type PipelineEvent = Static<typeof PipelineEvent>;
