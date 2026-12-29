import type { TaskPlan } from "@pi-spore/mod-attention/server";
import { type BridgeCaller, defineInterface } from "@pi-spore/module-api";
import type {
  AnswerStageRequest,
  AskStageRequest,
  CodingReport,
  LatestPipeline,
  NativeEffort,
  NativeWorkerReport,
  PipelineRun,
  PipelineStage,
  PipelineTurn,
  PrReviewEvidence,
  ReviewAcceptance,
  ReviewDecision,
  Run,
  StageQuestion,
  StageReport,
  TaskPrGrant,
  TestProof,
  Workspace,
} from "@pi-spore/shared";
import type { ConflictRequest } from "./pr-conflict.js";

export interface PrDecline {
  workspaceId: string;
  approvalId: string;
  agentId: string;
  line: string | null;
  base: string;
  headId?: string | null;
  /** Changed work needs evidence after this decision. */
  declinedAt: number;
}

export interface PrRevision {
  line: string;
  base: string;
  headId: string;
}

export interface StartRunRequest {
  requireCurrent?: () => void;
  pipeline: string;
  brief: string;
  /** Workspace artifact the bridge read for this run. */
  briefPath?: string;
  /** The slice's name, a label only. */
  name?: string;
  /** The slice fixes an observed bug: its regression tests need fail-first proofs. Default false. */
  bugFix?: boolean;
  /** The agent that asked for the run and gets its approvals. Defaults to the workspace's active worker chat. */
  askingAgentId?: string;
  /** `provider/id`. The model of the worker stage (stage 0) for this run only, instead of the stage's own. */
  workerModel?: string;
  /** Exact finished pass to correct. Independent of worker reuse. */
  previousRunId?: string;
  /** Other finished passes in the proposed comparison. Not correction links. */
  contributingRunIds?: string[];
  freshWorker?: boolean;
  /**
   * A run of the same workspace whose test manifest this run starts with, so a redo keeps the earlier tests and their
   * proofs. A missing run, or one of another workspace, is 404 `run_not_found`.
   */
  testsFrom?: string;
  /** Only the bridge's originating chat can review a declined proposal without a worker. */
  review?: { approvalId: string; tests: TestProof[] };
  taskReview?: { tests: TestProof[] };
}

export interface TaskPrContext {
  grant: TaskPrGrant;
  integration?: {
    run: Run;
    lanes: { id: string; planId: string | null; mergeId: string | null }[];
  };
}

/** A fresh verified destination, including proof of forward-only base movement from the requested ancestor. */
export type TaskPrRemote = {
  repository: string;
  pushDestination: string;
  line: string;
  base: string;
  baseOid: string;
  baseAncestor: string;
} & ({ kind: "open" } | { kind: "update"; number: number; postedHead: string });

export interface TaskBaseAdvance extends BridgeCaller {
  runId: string;
  digest: string;
  headId: string;
  oldBase: string;
  newBase: string;
}

export type TaskPrIssue = { reason: string; advance?: TaskBaseAdvance };

export interface TaskPrReader {
  checkAdvance(
    workspaceId: string,
    oldBase: string,
    newBase: string,
    head: string,
  ): Promise<"clean" | "conflict" | "changed" | "unknown">;
  advanced(advance: TaskBaseAdvance): void;
  recovering(workspaceId: string): boolean;
  context(caller: BridgeCaller): TaskPrContext | undefined;
  resolve(grant: TaskPrGrant, baseAncestor: string): Promise<TaskPrRemote>;
}

export interface TaskPrEvidence extends TaskPrContext {
  remote: TaskPrRemote;
  plans: TaskPlan[];
  headId: string;
  mergeBase: string;
  comparison: string;
  pipeline: PipelineRun;
  gates: Record<string, { hash: string; repeatable: boolean; localOnly?: true }>;
  sessions: { agentId: string; session: string; models: string[]; effort?: NativeEffort }[];
  manifests: {
    runId: string;
    workspaceId: string;
    pipelineId: string;
    name?: string;
    planId?: string;
    tests: TestProof[];
  }[];
  proofs: { workspaceId: string; path: string; revision: string; hash: string }[];
  implementerResponses?: PrReviewEvidence["implementerResponses"];
  decision?: ReviewDecision;
  digest: string;
}

export interface PrConflictTarget extends ConflictRequest {
  url: string;
  line: string;
  ownerId: string;
  workspaceId: string;
  workerLine: string;
  laneId?: string;
}

export interface TaskPrReviews {
  setTaskPrReader(reader: TaskPrReader): void;
  /** Recheck the source and reserve the replacement in the transaction starting review. */
  reviewAdvance(advance: TaskBaseAdvance, started: (id: string) => void): Promise<void>;
  /** Pin the certification by ID at filing and by digest before dispatch. Never permission to send. */
  taskPrEvidence(
    workspaceId: string,
    expectedDigest?: string,
    acceptance?: { caller: BridgeCaller; input?: ReviewAcceptance },
    issue?: (issue: TaskPrIssue) => void,
    reviewRunId?: string,
  ): Promise<TaskPrEvidence | undefined>;
}
export const TaskPrReviewsKey = defineInterface<TaskPrReviews>("pipelines", "task-pr-reviews");

export interface Pipelines {
  /** Returns the tracked URL only if the current open PR still matches the request. */
  setPrConflictReader(read: (owner: Workspace, request: ConflictRequest) => Promise<string>): void;
  /** Undefined only for an unmarked initial brief. Rechecks keep the published head pinned. */
  verifyPrConflict(
    workspaceId: string,
    brief: string,
    previous?: {
      target: PrConflictTarget;
      revision: string;
      phase?: "resolution" | "prepare" | "pending";
      ancestor?: string;
    },
  ): Promise<PrConflictTarget | undefined>;
  conflictOf(runId: string): { target: PrConflictTarget; revision?: string } | undefined;
  conflictDiff(runId: string): Promise<string>;
  setPrDeclineReader(
    read: (workspaceId: string, reviewing: boolean) => PrDecline | undefined,
  ): void;
  /** A dirty checkout observed at filing cannot reuse its old evidence after cleanup. */
  invalidateReview(workspaceId: string): void;
  /** Verifies and optionally records a responsible-agent decision on the selected review. */
  reviewEvidence(
    workspaceId: string,
    caller: BridgeCaller,
    current: PrRevision,
    acceptance?: ReviewAcceptance,
    options?: { afterDecline?: PrDecline; require?: boolean; reviewRunId?: string },
  ): Promise<PrReviewEvidence | undefined>;
  /** Validates and records a responsible-agent decision on a lane's reviewed pipeline before merge. */
  acceptLaneReview(
    runId: string,
    caller: BridgeCaller,
    acceptance?: ReviewAcceptance,
  ): Promise<ReviewDecision | undefined>;
  /** True when a valid review covers this clean PR diff after the decline (or unchanged). */
  reviewedPr(decline: PrDecline, current: PrRevision, reviewRunId?: string): Promise<boolean>;
  /**
   * Starts a run as `POST /api/pipelines/workspaces/:id/runs` does, with the same errors: 409 `workspace_not_active`,
   * 409 `pipeline_running`, 404 `pipeline_not_found`, 422 `bad_pipeline`.
   */
  start(workspaceId: string, request: StartRunRequest): Promise<PipelineRun>;
  recheck(runId: string, failureId: string, caller: BridgeCaller): Promise<PipelineRun>;
  runDeferredGates(runId: string, caller: BridgeCaller): Promise<PipelineRun>;
  requireCorrectionStrategy(runId: string, brief: string): void;
  /**
   * Refuses a model (`provider/id`) Pi cannot run: 400 `unknown_model`, naming the model and any model Pi has with
   * the same id under another provider. `spore/auto` always passes. Pi's 502 `models_unavailable` goes up as it is.
   * `callerAgentId` is the agent that waits on the answer; see `Agents.availableModels`.
   */
  requireModel(model: string, callerAgentId?: string): Promise<void>;
  /** The run as `GET /api/pipelines/runs/:id` returns it. Throws 404 `run_not_found`. */
  get(runId: string): PipelineRun;
  /** The workspace's runs, newest first, as `GET /api/pipelines/workspaces/:id/runs` returns them. */
  runsOf(workspaceId: string): PipelineRun[];
  /**
   * Runs for every run that ends (passed, failed, or stopped), inside the transaction that ends it, with the run as it
   * is after the update. A throw rolls the end back.
   */
  afterRunEnded(listener: (run: PipelineRun, retrySummary?: string) => void): void;
  /**
   * Runs whenever a workspace's runs change as the browser sees them, `blocked` included. It may run inside a
   * transaction.
   */
  onChange(listener: (workspaceId: string) => void): void;
  /**
   * Ends a `running` or `waiting_user` run as `stopped` with the message and cancels its stage jobs, as
   * `POST /api/pipelines/runs/:id/cancel` does. It joins the caller's `store.transaction`. Throws 404 `run_not_found`;
   * 409 `run_ended` when the run has ended.
   */
  stop(runId: string, message: string): void;
  stopRevision(runId: string, caller: BridgeCaller): PipelineRun;
  stageTurn(caller: BridgeCaller):
    | {
        runId: string;
        turn: string;
        stage: number;
        role: PipelineTurn["role"];
        attempt: number;
        workerFile?: string;
        isolated?: PipelineStage;
        reported: boolean;
      }
    | undefined;
  /**
   * Records the report and wakes the job together. Native reviews only stage the report for the live prompt
   * until prepareNativeReport returns the synchronous transaction. A worker turn also keeps
   * the router's newest decision for its agent. Throws 404
   * `turn_not_found`; 403 `not_your_turn` when the caller is not the turn's agent; 409 `turn_closed` for a turn that is
   * not the run's latest; 409 `run_ended` when the run is not running; 400 `bad_report` when the report breaks its
   * role's rules. Legacy unkeyed repeats return the stored turn. Keyed retries use bridge receipts.
   */
  report(
    caller: BridgeCaller,
    report: StageReport,
    keyed?: boolean,
  ): Promise<{ turn: PipelineTurn }>;
  openIsolated(
    caller: BridgeCaller,
    deadline: number,
  ): Promise<{
    check(): Promise<void>;
    operate(value: unknown): Promise<string>;
    prepare(report: CodingReport): Promise<() => void>;
  }>;
  prepareNativeReport(signal: AbortSignal): Promise<() => void>;
  prepareNativeWorker(
    caller: BridgeCaller,
    proposal: NativeWorkerReport,
    deadline: number,
  ): Promise<() => void>;
  /**
   * A stage agent outside a lane asks the chat that started its run, and the pipeline's `await` step waits
   * for the answer. Read-only callers may ask. Throws 403 `not_a_stage` when the caller is not a stage agent; 403
   * `in_lane` for a stage agent of a lane (it asks with `ask_coordinator`); 409 `turn_closed` when the caller is not the
   * agent of its run's open turn. The question goes to the run's asking chat, or to the workspace's active worker chat
   * when the asking chat is closed; that chat then becomes the run's asking chat.
   */
  askStage(caller: BridgeCaller, request: AskStageRequest): Promise<StageQuestion>;
  /**
   * The asked chat answers a stage question, and the answer goes to the stage agent. Throws 404 `question_not_found`;
   * 403 `not_asked` when the caller is not the chat that was asked; 409 `question_answered`; 409 `turn_closed` when the
   * question's turn is no longer the run's open turn.
   */
  answerStage(caller: BridgeCaller, request: AnswerStageRequest): Promise<StageQuestion>;
  /**
   * Marks the chat of each running run as working again. The runs module calls it after a run's coordinator changed,
   * because a lane's run belongs to its coordinator and nothing in the pipelines module changed.
   */
  refreshWorking(): void;
  /** The runs module calls it after a lane question is asked or answered, so the lane's runs publish again. */
  laneQuestionChanged(workspaceId: string): void;
  /**
   * Sets how a run's approvals name a lane workspace, which chat hears that a lane's run is blocked, and which open
   * lane question holds a turn's `await` step. `openQuestion` gives the oldest open question the agent
   * asked since `since`, the turn's start, so a reused agent's old question never holds a later turn. The runs module
   * sets it, because runs requires pipelines. At most one.
   */
  setLaneLookup(
    lookup: (workspaceId: string) =>
      | {
          laneId: string;
          lane: string;
          coordinatorAgentId: string;
          runningPipelineId: string | null;
          resumeGates?(runId: string): void;
          launchFrom?: string | null;
          runWorkspaceId: string;
          runGates: string[];
          conflictRun?: { projectId: string; line: string; base: string; fresh: boolean };
          openQuestion(
            agentId: string,
            since: number,
          ): { id: string; question: string } | undefined;
        }
      | undefined,
  ): void;
  /** Returns coordinator run gates for a run workspace itself (empty for ordinary workspaces). */
  setRunGatesLookup(lookup: (workspaceId: string) => string[] | undefined): void;
}

/** The newest run without loading past runs, reports or live chat state. */
export const LatestPipelineKey = defineInterface<
  (workspaceId: string) => LatestPipeline | undefined
>("pipelines", "latest");

export const PipelinesKey = defineInterface<Pipelines>("pipelines", "pipelines");
