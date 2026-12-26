import type { TaskPrContext } from "@pi-spore/mod-pipelines/server";
import { type BridgeCaller, defineInterface } from "@pi-spore/module-api";
import type {
  AnswerLaneRequest,
  Approval,
  AskCoordinatorRequest,
  CreateRunRequest,
  CutLaneRequest,
  DeclineLaneRequest,
  Lane,
  MergeLaneRequest,
  OpenRunPrRequest,
  PullRequest,
  ReviseLaneRequest,
  Run,
  RunQuestion,
  RunStatus,
  StartLaneRequest,
} from "@pi-spore/shared";

/**
 * Runs for the bridge. `startLane`, `reviseLane`, `mergeLane`, and `declineLane` answer 403 `not_coordinator`
 * when the caller's workspace is not a run workspace.
 */
export interface Runs {
  /** Creates a run, the same as POST /api/runs. The model is the coordinator chat's. */
  create(
    request: CreateRunRequest,
    options?: { model?: string; requireSetup?: boolean },
  ): Promise<Run>;
  /**
   * Adds a lane to the caller's run. 404 when the brief artifact does not exist; 400 when a `dependsOn` id is not a
   * lane of the run. A model above the worker role default's tier files a `lane-model` approval and the lane waits in
   * `approval`; any other lane is `waiting` and its job starts.
   */
  startLane(caller: BridgeCaller, request: StartLaneRequest): Promise<Lane>;
  /**
   * Sends a `passed` or `failed` lane of the caller's run back with a new brief and starts a new pipeline run in its
   * workspace. With a `model`, the lane runs its own pipeline with a new worker on that model. 409
   * `lane_not_revisable` for a lane in another state.
   */
  reviseLane(caller: BridgeCaller, request: ReviseLaneRequest): Promise<Lane>;
  /**
   * Sends leftover cuts of a `passed` lane of the caller's run to that lane's worker agent, with no review, then the
   * gates. The lane's last pipeline run gets a linked cut run, and the lane is `running` until it ends. 404
   * `lane_not_found` for a lane outside the run; 409 `lane_not_passed` for a lane in another state; the cut run's own
   * refusals (`worker_gone`, `cut_limit`, `run_not_newest`) go up as they are.
   */
  cutLane(caller: BridgeCaller, request: CutLaneRequest): Promise<Lane>;
  /**
   * Merges a `passed` lane of the caller's run into the run line, but commits the merge only when the run's gates
   * pass on the merged tree. The lane is `merging` until then, and `merged` after. A conflict or a failed
   * gate puts it back to `passed` and tells the coordinator. 404 `lane_not_found` for a lane outside the run; 409
   * `lane_not_mergeable` for a lane that is not `passed`.
   */
  mergeLane(caller: BridgeCaller, request: MergeLaneRequest): Promise<Lane>;
  /**
   * Drops a lane of the caller's run that will not be merged, with the reason as its message. Only a
   * `waiting`, `passed`, or `failed` lane: anything else answers 409 `lane_not_declinable` naming the state. A
   * `waiting` lane's lane job is cancelled, and lanes that waited on the declined lane wake. It merges and deletes
   * nothing: the lane's workspace and branch stay. 404 `lane_not_found` for a lane outside the run; 409
   * `run_cancelled` for a cancelled run.
   */
  declineLane(caller: BridgeCaller, request: DeclineLaneRequest): Lane;
  /**
   * Files a question of the caller's lane for its run's coordinator and delivers it to the coordinator chat in the
   * same transaction. 403 `not_in_lane` when the caller's workspace is not a lane.
   */
  askCoordinator(caller: BridgeCaller, request: AskCoordinatorRequest): RunQuestion;
  /**
   * Stores the coordinator's answer and delivers it to the asking lane agent in the same transaction. 403
   * `not_coordinator` for a caller outside the run workspace; 404 `question_not_found` for a question outside the
   * run; 409 `question_answered` for a second answer.
   */
  answerLane(caller: BridgeCaller, request: AnswerLaneRequest): RunQuestion;
  /**
   * Files a `run-pr` approval for the caller's run, so the user decides whether its one PR opens.
   * The PR opens on approve; pi-spore never merges it. 403 `not_coordinator` and 409 `run_cancelled` as above; 409
   * `run_finished` when the PR is already open; 409 `run_not_finished` while a lane is not `merged` or `declined`, or
   * none is `merged`; 409 `run_pr_asked` while an earlier request waits for the user; 409 `uncommitted_changes`, which
   * names them, while the run's workspace has files no commit names.
   */
  requestPr(caller: BridgeCaller, request: OpenRunPrRequest): Promise<Approval>;
  /**
   * The run's state and each lane's status, for its coordinator and lane agents, in every run state. 403 `not_in_run`
   * when the caller's workspace is not the run's or one of its lanes'; 404 `run_not_found` for an unknown run.
   */
  status(caller: BridgeCaller, runId: string): RunStatus;
  /** The lane whose workspace this is. */
  laneOf(workspaceId: string): { runId: string; laneId: string } | undefined;
  /** The run whose workspace this is. */
  runOf(workspaceId: string): Run | undefined;
  pendingPr(runId: string): string | null;
  taskIntegration(runId: string): NonNullable<TaskPrContext["integration"]>;
  /** Runs after each change that `runs:list` publishes, so a reader of runs follows them without polling. */
  onChange(listener: () => void): void;
  /**
   * Sets how a run's PR opens when the user approves a `run-pr` approval. The github-pr module sets it, so runs
   * does not depend on it (kanban requires runs, and github-pr requires kanban). At most one opener.
   */
  setPrOpener(
    open: (
      workspaceId: string,
      request: { title: string; body: string; base: string },
      approval: Approval,
    ) => Promise<PullRequest>,
    prepare?: (caller: BridgeCaller) => Promise<((approval: Approval) => void) | undefined>,
    needsReviewedUpdate?: (workspaceId: string) => boolean,
  ): void;
  /**
   * Sets how a lane that names a card links it: the kanban module sets it, so runs does not depend on kanban.
   * At most one linker. `startLane` calls it inside the lane's transaction, before the lane is stored, so
   * it must be synchronous and throws `ApiError` to refuse the lane. The result carries the card's labels,
   * which give the lane its `bugFix` when the request has none.
   */
  setCardLinker(
    link: (card: { cardId: string; projectId: string; runWorkspaceId: string }) => {
      labels: string[];
    },
  ): void;
}

export const RunsKey = defineInterface<Runs>("runs", "runs");
