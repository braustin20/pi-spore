import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ActionsKey } from "@pi-spore/mod-actions/server";
import { AgentsKey } from "@pi-spore/mod-agents/server";
import { ArtifactsKey } from "@pi-spore/mod-artifacts/server";
import { ApprovalsKey, ProjectQuestionsKey } from "@pi-spore/mod-attention/server";
import { PipelinesKey } from "@pi-spore/mod-pipelines/server";
import { ProjectsKey, type WorkspaceLocation } from "@pi-spore/mod-projects/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import {
  ApiError,
  type BridgeCaller,
  type JobStep,
  type JobView,
  type ServerModule,
  type StepOutcome,
} from "@pi-spore/module-api";
import { loadSettings, TIERS, tierOf } from "@pi-spore/router";
import {
  type AnswerLaneRequest,
  type Approval,
  type AskCoordinatorRequest,
  CreateRunRequest,
  type DeclinedLaneSummary,
  DeclineLaneBody,
  defaultPipelineForBrief,
  isPrConflictBrief,
  type Lane,
  type LaneState,
  type LaneStatus,
  type MergeLaneRequest,
  type OpenRunPrRequest,
  type PipelineRun,
  type PipelineStage,
  type Project,
  parseJsonBody,
  type ReviewAcceptance,
  type ReviseLaneRequest,
  type Run,
  type RunEvent,
  RunPrSubject,
  type RunQuestion,
  type RunState,
  type RunStatus,
  type StartLaneRequest,
  slugify,
} from "@pi-spore/shared";
import Type, { type Static } from "typebox";
import { type Runs, RunsKey } from "./contract.js";

export * from "./contract.js";

/**
 * The coordinator's tools: read tools, artifacts, questions, the run tools, the
 * kanban tools that list, read, and add cards, and `start_helper` for read-only scouts and researchers. No write or
 * shell tool, no tool that changes or starts a card, and no `subagent`: that could start a writing `worker`.
 */
export const COORDINATOR_TOOLS: readonly string[] = [
  "read",
  "grep",
  "find",
  "ls",
  "request_human_input",
  "ask_project_agent",
  "update_tasks",
  "artifacts_list",
  "artifacts_read",
  "artifacts_write",
  "kanban_list_cards",
  "kanban_read_card",
  "kanban_add_card",
  "start_lane",
  "revise_lane",
  "recheck_gate",
  "run_deferred_gates",
  "review_task_pr",
  "merge_lane",
  "decline_lane",
  "answer_lane",
  "open_run_pr",
  "run_status",
  "start_helper",
];

const LAUNCH_NOTICE = "ALTER TABLE runs_lanes ADD COLUMN launch_notice TEXT";
const TASK_EVIDENCE = `ALTER TABLE runs_lanes ADD COLUMN task_plan TEXT;
   ALTER TABLE runs_lanes ADD COLUMN task_merge TEXT;`;

const migrations = (hasTaskPlan: boolean) => [
  `CREATE TABLE runs_runs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    line TEXT NOT NULL,
    base TEXT NOT NULL,
    gates TEXT NOT NULL,
    coordinator_agent_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  "CREATE UNIQUE INDEX runs_runs_by_workspace ON runs_runs (workspace_id)",
  `CREATE TABLE runs_lanes (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    name TEXT NOT NULL,
    wave INTEGER NOT NULL,
    depends_on TEXT NOT NULL,
    brief TEXT NOT NULL,
    pipeline TEXT NOT NULL,
    model TEXT,
    state TEXT NOT NULL,
    workspace_id TEXT,
    pipeline_run_id TEXT,
    approval_id TEXT,
    message TEXT,
    created_at INTEGER NOT NULL
  )`,
  "CREATE INDEX runs_lanes_by_run ON runs_lanes (run_id, created_at)",
  "CREATE INDEX runs_lanes_by_workspace ON runs_lanes (workspace_id)",
  `CREATE TABLE runs_questions (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    lane_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    question TEXT NOT NULL,
    answer TEXT,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    answered_at INTEGER
  )`,
  "ALTER TABLE runs_runs ADD COLUMN state TEXT NOT NULL DEFAULT 'running'",
  "ALTER TABLE runs_runs ADD COLUMN pr_approval_id TEXT",
  "ALTER TABLE runs_runs ADD COLUMN settings TEXT",
  // The card this lane does, from kanban. NULL when the lane names none.
  "ALTER TABLE runs_lanes ADD COLUMN card_id TEXT",
  // The model a revise moves the lane to. `launch` moves it into `model`. NULL when none is pending.
  "ALTER TABLE runs_lanes ADD COLUMN new_model TEXT",
  // The lane fixes an observed bug, so each run it starts needs fail-first proofs.
  "ALTER TABLE runs_lanes ADD COLUMN bug_fix INTEGER NOT NULL DEFAULT 0",
  // Both changes shipped as version 13. Version 14 adds the other columns.
  ...(hasTaskPlan ? [TASK_EVIDENCE, LAUNCH_NOTICE] : [LAUNCH_NOTICE, TASK_EVIDENCE]),
];

// JSON columns are written by this module only: the database is inside the boundary.
interface RunRow {
  id: string;
  project_id: string;
  workspace_id: string;
  line: string;
  base: string;
  gates: string;
  state: RunState;
  coordinator_agent_id: string;
  pr_approval_id: string | null;
  settings: string | null;
  created_at: number;
}

interface LaneRow {
  id: string;
  run_id: string;
  name: string;
  wave: number;
  depends_on: string;
  brief: string;
  pipeline: string;
  model: string | null;
  state: LaneState;
  workspace_id: string | null;
  pipeline_run_id: string | null;
  approval_id: string | null;
  message: string | null;
  card_id: string | null;
  new_model: string | null;
  bug_fix: number;
  task_plan: string | null;
  task_merge: string | null;
  created_at: number;
}

interface QuestionRow {
  id: string;
  run_id: string;
  lane_id: string;
  agent_id: string;
  question: string;
  answer: string | null;
  state: RunQuestion["state"];
  created_at: number;
}

/** The only topic: every run, newest first. */
const RUNS_TOPIC = "runs:list";

/** The job kind of a lane, keyed by the lane id. */
const LANE_JOB = "runs.lane";

interface LaneSubject {
  laneId: string;
}

/** The job kind of a lane merge, keyed by the run id so the merges of one run go one at a time, in order. */
const MERGE_JOB = "runs.merge";

const NOT_ENDED = ["running", "waiting", "interrupted"] as const;

/**
 * `gate` and `attempt` are the place in the actions to run; `failure` is the first one that failed, for `finish`.
 * `setup` says the merge changed a dependency file, so `setup` runs first; every checkpoint of that merge keeps it,
 * so the index still names the same action after a gate or an interrupt.
 */
interface MergeCheckpoint {
  gate: number;
  attempt: number;
  setup?: true;
  failure?: { action: string; logTail: string };
  verifiedLane?: string;
}

/** How much of a failed gate's log goes to the coordinator. */
const LOG_TAIL_CHARS = 4096;

/** The approval kind filed when a lane asks for a model above the worker role default. */
const LANE_MODEL = "lane-model";
const LaneModelSubject = Type.Object({ laneId: Type.String() }, { additionalProperties: false });
type LaneModelSubject = Static<typeof LaneModelSubject>;

/** The approval kind filed when the coordinator asks to open the run's PR. */
const RUN_PR = "run-pr";

const DEFAULT_GATES = ["check", "test"];

/**
 * A merge that changes one of these needs the project's `setup` action before the run's gates. The run's worktree
 * installed its dependencies once, when it was made, so a lane that adds a package fails `check` on the merged tree
 * and the lane's code cannot fix it. npm's two files only: a change to `yarn.lock` or `pnpm-lock.yaml` runs no setup.
 */
const DEPENDENCY_FILES = ["package.json", "package-lock.json"];

/** How many files of a merge to list. A truncated list runs `setup`, so a big merge plays safe. */
const MERGE_FILES_LIMIT = 500;

/** How many uncommitted files the `open_run_pr` refusal reads, and how many it names. */
const UNCOMMITTED_LIMIT = 1000;
const LISTED_FILES = 20;

const failedLaunch = (job: JobView) =>
  job.step === "launch" && job.state === "waiting" && job.runAt === null && job.error !== null;

function launchGuidance(job: JobView) {
  const missingOwner = ["integration owner", "lane"].find(
    (role) =>
      job.error ===
      `Expected the original active ${role} worktree: its legacy ownership record is missing.`,
  );
  const cause = missingOwner
    ? `The ${missingOwner} worktree lacks an ownership record.`
    : "The pipeline could not start. Check the job error locally.";
  return `${cause} Fix the cause and confirm required approvals before choosing Retry in Runs.`;
}

const laneToView = (row: LaneRow): Lane => ({
  id: row.id,
  runId: row.run_id,
  name: row.name,
  wave: row.wave,
  dependsOn: JSON.parse(row.depends_on) as string[],
  brief: row.brief,
  ...(row.card_id === null ? {} : { cardId: row.card_id }),
  pipeline: row.pipeline,
  ...(row.model === null ? {} : { model: row.model }),
  state: row.state,
  ...(row.workspace_id === null ? {} : { workspaceId: row.workspace_id }),
  ...(row.message === null ? {} : { message: row.message }),
  ...(row.bug_fix === 1 ? { bugFix: true as const } : {}),
  createdAt: row.created_at,
});

const questionToView = (row: QuestionRow): RunQuestion => ({
  id: row.id,
  runId: row.run_id,
  laneId: row.lane_id,
  agentId: row.agent_id,
  question: row.question,
  ...(row.answer === null ? {} : { answer: row.answer }),
  state: row.state,
  createdAt: row.created_at,
});

const runToView = (row: RunRow, lanes: Lane[], questions: readonly QuestionRow[]): Run => ({
  id: row.id,
  projectId: row.project_id,
  workspaceId: row.workspace_id,
  line: row.line,
  base: row.base,
  gates: JSON.parse(row.gates) as string[],
  state: row.state,
  coordinatorAgentId: row.coordinator_agent_id,
  createdAt: row.created_at,
  lanes,
  questions: questions.map(questionToView),
});

const questionMessage = (lane: LaneRow, question: QuestionRow) =>
  [
    `Lane "${lane.name}" (${lane.id}) asks (question ${question.id}):`,
    question.question,
    "Answer from the spec with answer_lane. For unresolved routine gaps consult ask_project_agent first. Use request_human_input for known user-only decisions. Never duplicate a pending question.",
  ].join("\n");

const answerMessage = (question: QuestionRow, answer: string) =>
  [
    `Your coordinator answered your question ${question.id}.`,
    `Question: ${question.question}`,
    `Answer: ${answer}`,
  ].join("\n");

const freshConflict =
  "For another repair, get a fresh approved PR conflict lane. Do not revise this one.";

const reviewSummaryLines = (pipeline: PipelineRun): string[] => {
  const lines: string[] = [];
  for (const stage of pipeline.stages.slice(1)) {
    if (stage.gates) continue;
    const turn = pipeline.turns.findLast(
      (item) => item.stage === stage.name && item.kind === "review" && !item.error && item.report,
    );
    if (!turn?.report?.verdict) continue;
    lines.push(`- Stage "${stage.name}": ${turn.report.verdict} — ${turn.report.summary}`);
    for (const finding of turn.report.findings ?? []) {
      const where = finding.file
        ? ` (${finding.file}${finding.line ? `:${finding.line}` : ""})`
        : "";
      lines.push(`  - [${finding.severity}] ${finding.title}${where}`);
    }
  }
  return lines;
};

const passedMessage = (lane: LaneRow, diffPath: string, conflict: boolean) =>
  [
    `Lane "${lane.name}" (${lane.id}) passed its pipeline. Its diff is the artifact ${diffPath}.`,
    conflict
      ? `Review both pinned comparisons before merge_lane. ${freshConflict}`
      : "Review it, then call merge_lane to merge it or revise_lane for a follow-up.",
    ...(lane.message ? [lane.message] : []),
  ].join("\n");

const failedMessage = (
  lane: LaneRow,
  conflict = false,
  diffPath?: string,
  reviewLines: readonly string[] = [],
) =>
  [
    `Lane "${lane.name}" (${lane.id}) ${lane.state === "changes_requested" ? "needs your decision: Changes requested" : "failed its pipeline"}.${diffPath ? ` Its diff is the artifact ${diffPath}.` : ""}`,
    ...(lane.pipeline_run_id ? [`Pipeline pass ${lane.pipeline_run_id}.`] : []),
    ...(lane.message ? [lane.message] : []),
    ...(reviewLines.length > 0 ? ["Reviews:", ...reviewLines] : []),
    conflict
      ? freshConflict
      : "Call revise_lane to fix findings or decline_lane to stop work on this lane. To dispute findings, call merge_lane with an attributable explanation. Failed nonmandatory local diagnostics require diagnosticNotes. Mandatory checks must pass.",
  ].join("\n");

const workerGoneMessage = (lane: LaneRow) =>
  `Lane "${lane.name}" (${lane.id}): its worker chat is gone, so the revise runs the full pipeline "${lane.pipeline}" with a new worker.`;

const modelMovedMessage = (lane: LaneRow, model: string) =>
  `Lane "${lane.name}" (${lane.id}): the revise moves it to model ${model}, so it runs the full pipeline "${lane.pipeline}" with a new worker.`;

const hasReview = (pipeline: PipelineRun) =>
  pipeline.stages.some(
    (stage) => stage.role === "reviewer" || stage.role === "adversarial-reviewer",
  );

const conflictMessage = (lane: LaneRow, line: string, files: readonly string[]) =>
  [
    `Lane "${lane.name}" (${lane.id}) conflicts with ${line} in: ${files.join(", ")}.`,
    "The run line did not move. A revise_lane brief cannot authorize a merge. Stop and agree on a new lane from the current tip.",
  ].join("\n");

const emptyLaneMessage = (lane: LaneRow, line: string) =>
  [
    `Lane "${lane.name}" (${lane.id}) adds no commits to ${line}, so nothing was merged. The run line did not move.`,
    "Its worker may have left its work uncommitted in its workspace. You can call revise_lane with a brief that tells the worker to commit its work.",
  ].join("\n");

const gateFailedMessage = (
  lane: LaneRow,
  failure: { action: string; logTail: string },
  diffPath: string,
  conflict: boolean,
) =>
  [
    `Lane "${lane.name}" (${lane.id}) merged, but the gate ${failure.action} failed on the merged tree. The run line did not move.`,
    `The lane's diff is the artifact ${diffPath}. The end of the gate log:`,
    failure.logTail,
    conflict ? freshConflict : "You can call revise_lane with a new brief to fix it.",
  ].join("\n");

/** What the coordinator of a `running` run is told once every lane is merged or declined. */
const OPEN_PR_MESSAGE =
  "All lanes of the run are merged or declined. For a task PR grant, complete the approved cumulative review of the integration first. Call open_run_pr with a title and a body for the run's one PR. Never send it yourself.";

/** The user's decline of a lane, as the coordinator hears it. */
const userDeclineMessage = (lane: LaneRow, reason: string) =>
  `The user declined lane "${lane.name}" (${lane.id}): ${reason}`;

/** What the lane diff artifact is called once a lane has passed; `report` and `merge` write it. */
const laneDiffPath = (runId: string, laneId: string) => `runs/${runId}/lanes/${laneId}.diff`;

const HAS_LANE_DIFF: readonly LaneState[] = ["passed", "merging", "merged"];

/** The states a lane can be declined from. The others are asked about, at work, merging, or over. */
const DECLINABLE: readonly LaneState[] = ["waiting", "passed", "failed", "changes_requested"];

/** The states a lane can be revised from: a revise sends a lane that finished its run back for one more turn. */
const REVISABLE: readonly LaneState[] = ["passed", "failed", "changes_requested"];

const handoverMessage = (
  run: RunRow,
  runName: string,
  lanes: readonly LaneRow[],
  questions: readonly (QuestionRow & { laneName: string })[],
) =>
  [
    `The user started a new chat. This chat is now the coordinator of the run "${runName}" (${run.id}).`,
    `The run line is ${run.line}. Its base is ${run.base}.${run.state === "finished" ? " Its PR is open." : ""}`,
    lanes.length === 0 ? "The run has no lanes yet." : "The lanes:",
    ...lanes.map(
      (lane) =>
        `- "${lane.name}" (${lane.id}), wave ${lane.wave}, ${lane.state}, brief ${lane.brief}${
          HAS_LANE_DIFF.includes(lane.state) ? `, diff ${laneDiffPath(run.id, lane.id)}` : ""
        }`,
    ),
    ...(questions.length === 0
      ? ["No lane question is open."]
      : [
          "Open lane questions. Answer each with answer_lane:",
          ...questions.map(
            (question) =>
              `- ${question.id}: lane "${question.laneName}" asks: ${question.question}`,
          ),
        ]),
    "Messages for the old chat follow.",
  ].join("\n");

export const runsModule: ServerModule = {
  id: "runs",
  requires: ["projects", "workspaces", "agents", "artifacts", "attention", "actions", "pipelines"],
  core: false,
  setup(host) {
    const hasTaskPlan = host.store.get(
      "SELECT 1 FROM pragma_table_info('runs_lanes') WHERE name = 'task_plan'",
    );
    host.store.migrate("runs", migrations(!!hasTaskPlan));
    const projects = host.use(ProjectsKey);
    const workspaces = host.use(WorkspacesKey);
    const agents = host.use(AgentsKey);
    const artifacts = host.use(ArtifactsKey);
    const approvals = host.use(ApprovalsKey);
    const pipelines = host.use(PipelinesKey);
    const confirmations = host.use(ProjectQuestionsKey);
    const actions = host.use(ActionsKey);
    let openPr: Parameters<Runs["setPrOpener"]>[0] | undefined;
    let preparePr: Parameters<Runs["setPrOpener"]>[1];
    let needsReviewedUpdate: Parameters<Runs["setPrOpener"]>[2];
    let linkCard: Parameters<Runs["setCardLinker"]>[0] | undefined;

    const loadRun = (id: string) =>
      host.store.get<RunRow>("SELECT * FROM runs_runs WHERE id = ?", id);
    const requireRun = (id: string): RunRow => {
      const run = loadRun(id);
      if (!run) throw new ApiError(404, "run_not_found", `No run ${id}`);
      return run;
    };
    // A job step's commit reads it again: the user may have started a new coordinator chat during the step's async work.
    const coordinatorOf = (runId: string) => requireRun(runId).coordinator_agent_id;
    const tellCoordinator = (runId: string, message: string) =>
      agents.deliver(coordinatorOf(runId), message, "continuation");
    const runByWorkspace = (workspaceId: string) =>
      host.store.get<RunRow>("SELECT * FROM runs_runs WHERE workspace_id = ?", workspaceId);
    const loadLane = (id: string) =>
      host.store.get<LaneRow>("SELECT * FROM runs_lanes WHERE id = ?", id);
    const laneByWorkspace = (workspaceId: string) =>
      host.store.get<LaneRow>("SELECT * FROM runs_lanes WHERE workspace_id = ?", workspaceId);
    const loadQuestion = (id: string) =>
      host.store.get<QuestionRow>("SELECT * FROM runs_questions WHERE id = ?", id);
    const lanesOf = (runId: string) =>
      host.store.all<LaneRow>(
        "SELECT * FROM runs_lanes WHERE run_id = ? ORDER BY created_at, id",
        runId,
      );
    const openQuestionsOf = (runId: string) =>
      host.store.all<QuestionRow>(
        "SELECT * FROM runs_questions WHERE run_id = ? AND state = 'open' ORDER BY created_at, id",
        runId,
      );
    const blockedLaunch = (lane: LaneRow) => {
      if (lane.state !== "starting" || requireRun(lane.run_id).state === "cancelled") return;
      return host.jobs
        .list({ kind: LANE_JOB, key: lane.id, states: ["waiting"] })
        .find(failedLaunch);
    };
    const progressOf = (lane: LaneRow) => {
      const launch = blockedLaunch(lane);
      // A starting revision keeps the previous pipeline for worker reuse, not for status or retry.
      const pipelineRun =
        lane.state !== "starting" && lane.pipeline_run_id
          ? pipelines.get(lane.pipeline_run_id)
          : undefined;
      return {
        pipelineRun,
        launch,
        blocked: launch ? launchGuidance(launch) : pipelineRun?.blocked,
      };
    };
    // The merge job's current step for each merging lane. In memory only: a restart repeats the steps.
    const mergeSteps = new Map<string, string>();
    const laneView = (lane: LaneRow) => {
      const step = lane.state === "merging" ? mergeSteps.get(lane.id) : undefined;
      const { pipelineRun, launch, blocked } = progressOf(lane);
      return {
        ...laneToView(lane),
        ...(pipelineRun && { pipelineRunId: pipelineRun.id }),
        ...(launch && { launchJobId: launch.id }),
        ...(blocked !== undefined && { blocked }),
        ...(step === undefined ? {} : { mergeStep: step }),
      };
    };
    const viewOf = (row: RunRow): Run =>
      runToView(row, lanesOf(row.id).map(laneView), openQuestionsOf(row.id));
    const allRuns = (): Run[] =>
      host.store
        .all<RunRow>("SELECT * FROM runs_runs ORDER BY created_at DESC, id DESC")
        .map(viewOf);

    // Retention can delete a chat while its run still merges. One missing id must not stop the sync of the others;
    // any other error still throws.
    const unlessGone = <T>(read: () => T): T | undefined => {
      try {
        return read();
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return undefined;
        throw error;
      }
    };
    agents.tasks.setLaneLookup((workspaceId, laneId) => {
      const lane = loadLane(laneId);
      if (!lane || lane.run_id !== runByWorkspace(workspaceId)?.id) return;
      const id = lane.workspace_id;
      return id && unlessGone(() => workspaces.get(id)) ? { workspaceId: id } : {};
    });
    // Coordinators that carry a "merging" working label. In memory only, so boot sets it again.
    const labelled = new Set<string>();
    agents.beforeDeleteChat((agentId) => {
      labelled.delete(agentId);
      const open = new Set(
        approvals
          .current(RUN_PR)
          .filter((a) => a.state === "open" && a.agentId !== agentId)
          .map((a) => a.id),
      );
      for (const { pr_approval_id } of host.store.all<RunRow>(
        "SELECT * FROM runs_runs WHERE pr_approval_id IS NOT NULL",
      )) {
        if (pr_approval_id && !open.has(pr_approval_id))
          host.store.run(
            "UPDATE runs_runs SET pr_approval_id = NULL WHERE pr_approval_id = ?",
            pr_approval_id,
          );
      }
    });
    /**
     * Marks the coordinator of each run that merges a lane as working, so Home does not show it as done.
     * A run merges one lane at a time; the lane with a step is the active one. Every label that no longer has a merging lane is cleared, with the lane's step.
     */
    const syncMerging = () => {
      const merging = new Map<string, string>();
      for (const lane of host.store.all<LaneRow>(
        "SELECT * FROM runs_lanes WHERE state = 'merging' ORDER BY created_at, id",
      )) {
        const run = requireRun(lane.run_id);
        const step = mergeSteps.get(lane.id);
        const label = `Merging lane "${lane.name}"${step === undefined ? "" : `: ${step}`}`;
        // `mergeLane` marks every requested lane `merging` at once, while the job takes one at a time. The lane
        // with a step is the one the job works on; a lane queued behind it must not take its label.
        if (
          (step !== undefined || !merging.has(run.coordinator_agent_id)) &&
          unlessGone(() => !agents.isClosed(run.coordinator_agent_id))
        ) {
          merging.set(run.coordinator_agent_id, label);
        }
      }
      for (const laneId of mergeSteps.keys()) {
        if (loadLane(laneId)?.state !== "merging") mergeSteps.delete(laneId);
      }
      for (const [agentId, label] of merging) {
        agents.setWorkingFor(agentId, "runs", label);
        labelled.add(agentId);
      }
      for (const agentId of labelled) {
        if (merging.has(agentId)) continue;
        labelled.delete(agentId);
        unlessGone(() => agents.setWorkingFor(agentId, "runs", undefined));
      }
    };
    const changeListeners: (() => void)[] = [];
    const publish = () => {
      syncMerging();
      const event: RunEvent = { type: "runs", runs: allRuns() };
      host.events.publish(RUNS_TOPIC, event);
      // One broken listener must not keep the others from the change.
      for (const listener of changeListeners) {
        try {
          listener();
        } catch (error) {
          host.log.error("A runs change listener failed", { error: String(error) });
        }
      }
    };
    /** Sets a merge step and tells the browser and the coordinator. */
    const setMergeStep = (laneId: string, step: string) => {
      mergeSteps.set(laneId, step);
      publish();
    };

    // A change made inside someone else's transaction publishes after it ends: the transaction is synchronous, so
    // the microtask runs after the commit.
    const publishAfterCommit = () => queueMicrotask(publish);
    host.events.onSubscribe(RUNS_TOPIC, () => {
      const event: RunEvent = { type: "runs", runs: allRuns() };
      return [event];
    });
    const reconcileLaunch = (laneId: string | null) => {
      if (!laneId) return;
      host.store.transaction(() => {
        const lane = loadLane(laneId);
        if (!lane) return;
        const job = blockedLaunch(lane);
        if (!job) return;
        const episode = `${job.id}:${job.attempts}`;
        const { changes } = host.store.run(
          "UPDATE runs_lanes SET launch_notice = ? WHERE id = ? AND launch_notice IS NOT ?",
          episode,
          lane.id,
          episode,
        );
        if (changes)
          tellCoordinator(
            lane.run_id,
            `Lane "${lane.name}" (${lane.id}): Launch blocked. ${launchGuidance(job)}`,
          );
      });
    };
    host.jobs.onChange((job) => {
      if (job.kind !== LANE_JOB && job.kind !== MERGE_JOB) return;
      try {
        if (job.kind === LANE_JOB && failedLaunch(job)) reconcileLaunch(job.key);
      } finally {
        publish();
      }
    });

    /** The run of a bridge caller: only a run workspace's agents command a run. */
    const runOfCaller = (caller: BridgeCaller): RunRow => {
      const run = runByWorkspace(caller.workspaceId);
      if (!run) {
        throw new ApiError(
          403,
          "not_coordinator",
          `Workspace ${caller.workspaceId} is not a run workspace`,
        );
      }
      if (run.state === "cancelled") {
        throw new ApiError(409, "run_cancelled", `Run ${run.id} is cancelled`);
      }
      return run;
    };

    const startLaneJob = (laneId: string) =>
      host.jobs.start(LANE_JOB, { laneId } satisfies LaneSubject, { key: laneId });

    const wakeWaiting = (runId: string) => {
      for (const lane of lanesOf(runId)) {
        if (lane.state === "waiting") host.jobs.wake(LANE_JOB, lane.id);
      }
    };

    /** Stops the jobs of one subject that have not ended, as a decline or a cancel does. */
    const cancelJobs = (kind: string, key: string) => {
      for (const job of host.jobs.list({ kind, key, states: NOT_ENDED })) host.jobs.cancel(job.id);
    };

    const integrateOf = async (projectId: string) => {
      const project = await projects.get(projectId);
      const integrate = projects.vcsFor(project).integrate;
      if (!integrate) {
        throw new ApiError(
          422,
          "not_supported",
          `${project.vcs} projects do not support runs: the provider has no integrate capability`,
        );
      }
      return { project, integrate };
    };

    const createRun = async (
      request: CreateRunRequest,
      { model, requireSetup }: Parameters<Runs["create"]>[1] = {},
    ): Promise<Run> => {
      const { project, integrate } = await integrateOf(request.projectId);
      const base = request.base ?? (await projects.vcsFor(project).lines?.list(project))?.current;
      if (!base) {
        throw new ApiError(
          422,
          "no_base",
          `${project.name} has no current line to start the run from; give "base"`,
        );
      }
      // Check the override before the run line exists, so a bad one leaves no branch behind.
      if (request.settings) {
        await projects.config(project, { source: "run", values: request.settings });
      }
      const id = host.newId();
      const line = `run/${slugify(request.name)}-${id.slice(-6).toLowerCase()}`;
      await integrate.createLine(project, line, base);
      const { workspace, steps } = await workspaces.create(
        {
          projectId: project.id,
          name: request.name,
          isolation: "existing",
          line,
          base,
          ...(request.settings ? { settings: request.settings } : {}),
        },
        { overrideSource: "run" },
      );
      if (requireSetup && steps.some((step) => !step.ok))
        throw new ApiError(409, "setup_failed", "Run workspace setup failed");
      const coordinator = await agents.activeWorker(
        workspace.id,
        model === undefined ? {} : { model },
      );
      host.store.run(
        `INSERT INTO runs_runs (id, project_id, workspace_id, line, base, gates, coordinator_agent_id, settings, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        project.id,
        workspace.id,
        line,
        base,
        JSON.stringify(request.gates ?? DEFAULT_GATES),
        coordinator.id,
        request.settings ? JSON.stringify(request.settings) : null,
        host.now(),
      );
      publish();
      return viewOf(requireRun(id));
    };

    /** A brief is an artifact of the run workspace. A missing one is a 404 that names it. */
    const readBrief = async (run: RunRow, path: string): Promise<string> => {
      try {
        const { bytes } = await artifacts.read({ scope: "workspace", id: run.workspace_id }, path);
        return bytes.toString("utf8");
      } catch (error) {
        if (error instanceof ApiError && error.code === "file_not_found") {
          throw new ApiError(
            404,
            "brief_not_found",
            `No brief artifact ${path} in the run workspace`,
          );
        }
        throw error;
      }
    };

    /** The reason a model needs approval: its tier is above the worker role default's. Undefined when it does not. */
    const aboveWorkerTier = async (model: string): Promise<string | undefined> => {
      const defaults = await agents.roleDefaults("worker");
      if (!defaults.provider || !defaults.modelId) {
        throw new Error(
          "R4.8 needs the worker model to compare tiers, but the worker role has no default; set the worker model in the pi-subagents settings",
        );
      }
      const worker = `${defaults.provider}/${defaults.modelId}`;
      const settings = await loadSettings(host.home.root);
      const modelTier = tierOf(settings, model);
      const workerTier = tierOf(settings, worker);
      if (TIERS.indexOf(modelTier) <= TIERS.indexOf(workerTier)) return undefined;
      return `${model} is tier ${modelTier}; the worker default ${worker} is tier ${workerTier}`;
    };

    /** A lane model above the worker default needs the user's approval. */
    const fileLaneModel = (
      run: RunRow,
      laneId: string,
      laneName: string,
      model: string | undefined,
      higher: string | undefined,
    ) =>
      higher
        ? approvals.file(
            { agentId: run.coordinator_agent_id, workspaceId: run.workspace_id },
            {
              kind: LANE_MODEL,
              title: `Lane "${laneName}" wants model ${model}`,
              reason: `R4.8: a lane may use a model above the worker default only with your approval. ${higher}.`,
              subject: { laneId },
            },
          )
        : undefined;

    const startLane = async (caller: BridgeCaller, request: StartLaneRequest): Promise<Lane> => {
      const run = runOfCaller(caller);
      const brief = await readBrief(run, request.brief);
      const pipeline = request.pipeline ?? defaultPipelineForBrief(brief);
      const dependsOn = request.dependsOn ?? [];
      const known = new Set(lanesOf(run.id).map((lane) => lane.id));
      const stranger = dependsOn.find((laneId) => !known.has(laneId));
      if (stranger) {
        throw new ApiError(400, "bad_depends_on", `${stranger} is not a lane of run ${run.id}`);
      }
      if (request.model) await pipelines.requireModel(request.model, caller.agentId);
      const higher = request.model ? await aboveWorkerTier(request.model) : undefined;
      if (request.cardId) {
        if (!linkCard) {
          throw new ApiError(
            422,
            "cards_not_supported",
            "No module links cards to lanes, so a lane cannot name a card",
          );
        }
        const named = host.store.get<LaneRow>(
          "SELECT * FROM runs_lanes WHERE run_id = ? AND card_id = ?",
          run.id,
          request.cardId,
        );
        if (named) {
          throw new ApiError(
            409,
            "card_in_lane",
            `Card ${request.cardId} is already the card of lane "${named.name}" of this run`,
          );
        }
      }
      const laneId = host.store.transaction(() => {
        caller.requireCurrent?.();
        const id = host.newId();
        // A refusal here rolls the lane back, so no lane starts on a bad card link.
        let linked: { labels: string[] } | undefined;
        if (request.cardId && linkCard) {
          linked = linkCard({
            cardId: request.cardId,
            projectId: run.project_id,
            runWorkspaceId: run.workspace_id,
          });
        }
        const approval = fileLaneModel(run, id, request.name, request.model, higher);
        host.store.run(
          `INSERT INTO runs_lanes (id, run_id, name, wave, depends_on, brief, pipeline, model, state, approval_id, card_id, bug_fix, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          run.id,
          request.name,
          request.wave,
          JSON.stringify(dependsOn),
          request.brief,
          pipeline,
          request.model ?? null,
          approval ? "approval" : "waiting",
          approval?.id ?? null,
          request.cardId ?? null,
          // An explicit `bugFix` wins; else a card labeled `bug` makes the lane a bug fix.
          (request.bugFix ?? linked?.labels.includes("bug") ?? false) ? 1 : 0,
          host.now(),
        );
        const plan = confirmations
          .taskPlans(caller)
          .find((plan) =>
            plan.task.runs.some(
              (item) =>
                item.kind === "lane" &&
                item.name === request.name &&
                item.brief === request.brief &&
                item.pipeline === pipeline &&
                item.cardId === request.cardId,
            ),
          );
        if (plan) host.store.run("UPDATE runs_lanes SET task_plan = ? WHERE id = ?", plan.id, id);
        if (!approval) startLaneJob(id);
        return id;
      });
      publish();
      return laneView(loadLane(laneId) as LaneRow);
    };

    /** A lane that is not in a state a revise accepts, named as it is now. */
    const notRevisable = (lane: LaneRow) =>
      new ApiError(
        409,
        "lane_not_revisable",
        `Lane ${lane.id} is ${lane.state}; only a passed, failed or changes requested lane can be revised`,
      );

    const reviseLane = async (caller: BridgeCaller, request: ReviseLaneRequest): Promise<Lane> => {
      const run = runOfCaller(caller);
      const lane = loadLane(request.laneId);
      if (lane?.run_id !== run.id) {
        throw new ApiError(404, "lane_not_found", `No lane ${request.laneId} in run ${run.id}`);
      }
      if (!REVISABLE.includes(lane.state)) throw notRevisable(lane);
      const brief = await readBrief(run, request.brief);
      if (
        (lane.pipeline_run_id && pipelines.conflictOf(lane.pipeline_run_id)) ||
        isPrConflictBrief(brief)
      )
        throw new ApiError(409, "conflict_bound", freshConflict);
      if (lane.pipeline_run_id) pipelines.requireCorrectionStrategy(lane.pipeline_run_id, brief);
      if (request.model) await pipelines.requireModel(request.model, caller.agentId);
      const higher = request.model ? await aboveWorkerTier(request.model) : undefined;
      host.store.transaction(() => {
        caller.requireCurrent?.();
        // The brief and the model are checked outside the transaction, so the lane may have been declined or
        // cancelled meanwhile, and a revise must not bring it back.
        const now = loadLane(lane.id) as LaneRow;
        if (!REVISABLE.includes(now.state) || now.pipeline_run_id !== lane.pipeline_run_id)
          throw notRevisable(now);
        const approval = fileLaneModel(run, lane.id, lane.name, request.model, higher);
        host.store.run(
          "UPDATE runs_lanes SET brief = ?, new_model = ?, state = ?, approval_id = ?, message = NULL WHERE id = ?",
          request.brief,
          request.model ?? null,
          approval ? "approval" : "starting",
          approval?.id ?? lane.approval_id,
          lane.id,
        );
        if (!approval) startLaneJob(lane.id);
      });
      publish();
      return laneView(loadLane(lane.id) as LaneRow);
    };

    const acceptanceOf = (request: {
      explanation?: string | undefined;
      diagnosticNotes?: ReviewAcceptance["diagnosticNotes"] | undefined;
    }): ReviewAcceptance | undefined =>
      request.explanation || request.diagnosticNotes
        ? {
            ...(request.explanation && { explanation: request.explanation }),
            ...(request.diagnosticNotes && { diagnosticNotes: request.diagnosticNotes }),
          }
        : undefined;

    const mergeLane = async (caller: BridgeCaller, request: MergeLaneRequest): Promise<Lane> => {
      const run = runOfCaller(caller);
      const lane = loadLane(request.laneId);
      if (lane?.run_id !== run.id) {
        throw new ApiError(404, "lane_not_found", `No lane ${request.laneId} in run ${run.id}`);
      }
      const acceptance = acceptanceOf(request);
      if (lane.state === "failed" || lane.state === "changes_requested") {
        if (run.state !== "running" || !lane.pipeline_run_id) {
          throw new ApiError(
            409,
            "lane_not_mergeable",
            `Lane ${lane.id} is ${lane.state}; a finished run requires a strictly passing lane`,
          );
        }
        await pipelines.acceptLaneReview(lane.pipeline_run_id, caller, acceptance);
      } else if (lane.state !== "passed") {
        throw new ApiError(
          409,
          "lane_not_mergeable",
          `Lane ${lane.id} is ${lane.state}; only a finished lane with verified review and mandatory checks can be merged`,
        );
      } else if (
        lane.pipeline_run_id &&
        (acceptance ||
          (!pipelines.conflictOf(lane.pipeline_run_id) &&
            hasReview(pipelines.get(lane.pipeline_run_id))))
      ) {
        await pipelines.acceptLaneReview(lane.pipeline_run_id, caller, acceptance);
      }
      host.store.transaction(() => {
        caller.requireCurrent?.();
        const current = loadLane(lane.id);
        if (
          !current ||
          !REVISABLE.includes(current.state) ||
          current.pipeline_run_id !== lane.pipeline_run_id
        ) {
          throw new ApiError(
            409,
            "lane_not_mergeable",
            `Lane ${lane.id} is ${current?.state ?? "missing"}; only a finished lane can be merged`,
          );
        }
        host.store.run(
          "UPDATE runs_lanes SET state = 'merging', message = NULL WHERE id = ?",
          lane.id,
        );
        host.jobs.start(MERGE_JOB, { laneId: lane.id } satisfies LaneSubject, { key: run.id });
      });
      publish();
      return laneView(loadLane(lane.id) as LaneRow);
    };

    /** A lane that is not in a state a decline accepts, named as it is now. */
    const notDeclinable = (lane: LaneRow) =>
      new ApiError(
        409,
        "lane_not_declinable",
        `Lane ${lane.id} is ${lane.state}; only a waiting, passed, failed or changes requested lane can be declined`,
      );

    /**
     * Drops a lane that will not merge. It merges and deletes nothing: the lane's workspace and branch
     * stay, and only its own waiting lane job is cancelled, so it never gets one. Lanes that waited on it wake. The
     * coordinator hears of a user decline, and of a decline that leaves the run with nothing to do but ask for its PR.
     */
    const declineLane = (run: RunRow, laneId: string, reason: string, byUser: boolean): Lane => {
      const lane = loadLane(laneId);
      if (lane?.run_id !== run.id) {
        throw new ApiError(404, "lane_not_found", `No lane ${laneId} in run ${run.id}`);
      }
      if (run.state === "cancelled") {
        throw new ApiError(409, "run_cancelled", `Run ${run.id} is cancelled`);
      }
      host.store.transaction(() => {
        // The compare-and-set is what settles the race with the lane job: only a step that has not taken the
        // lane for building yet can be declined here, and one that has is refused with the state it has now, so
        // a decline never overtakes a workspace build that is already under way.
        const { changes } = host.store.run(
          `UPDATE runs_lanes SET state = 'declined', message = ?
           WHERE id = ? AND state IN (${DECLINABLE.map(() => "?").join(", ")})`,
          reason,
          lane.id,
          ...DECLINABLE,
        );
        if (changes === 0) throw notDeclinable(loadLane(lane.id) as LaneRow);
        cancelJobs(LANE_JOB, lane.id);
        wakeWaiting(run.id);
        const lanes = lanesOf(run.id);
        const notice: string[] = [];
        if (byUser) notice.push(userDeclineMessage(lane, reason));
        if (
          run.state === "running" &&
          lanes.some((other) => other.state === "merged") &&
          lanes.every((other) => other.state === "merged" || other.state === "declined")
        ) {
          notice.push(OPEN_PR_MESSAGE);
        }
        // A coordinator's own decline with lanes still open tells it nothing it does not already know.
        if (notice.length > 0) tellCoordinator(run.id, notice.join("\n"));
      });
      publish();
      return laneView(loadLane(lane.id) as LaneRow);
    };

    const askCoordinator = (caller: BridgeCaller, request: AskCoordinatorRequest): RunQuestion => {
      const lane = laneByWorkspace(caller.workspaceId);
      if (!lane) {
        throw new ApiError(
          403,
          "not_in_lane",
          `Workspace ${caller.workspaceId} is not a lane; only lane agents ask a coordinator`,
        );
      }
      const run = requireRun(lane.run_id);
      const id = host.newId();
      const asked = host.store.transaction(() => {
        host.store.run(
          `INSERT INTO runs_questions (id, run_id, lane_id, agent_id, question, state, created_at)
           VALUES (?, ?, ?, ?, ?, 'open', ?)`,
          id,
          run.id,
          lane.id,
          caller.agentId,
          request.question,
          host.now(),
        );
        const row = loadQuestion(id) as QuestionRow;
        agents.deliver(run.coordinator_agent_id, questionMessage(lane, row), "continuation");
        return questionToView(row);
      });
      publish();
      pipelines.laneQuestionChanged(caller.workspaceId);
      return asked;
    };

    const answerLane = (caller: BridgeCaller, request: AnswerLaneRequest): RunQuestion => {
      const run = runOfCaller(caller);
      const question = loadQuestion(request.questionId);
      if (question?.run_id !== run.id) {
        throw new ApiError(
          404,
          "question_not_found",
          `No question ${request.questionId} in run ${run.id}`,
        );
      }
      if (question.state !== "open") {
        throw new ApiError(409, "question_answered", `Question ${question.id} has an answer`);
      }
      const answered = host.store.transaction(() => {
        host.store.run(
          "UPDATE runs_questions SET answer = ?, state = 'answered', answered_at = ? WHERE id = ?",
          request.answer,
          host.now(),
          question.id,
        );
        agents.deliver(question.agent_id, answerMessage(question, request.answer));
        return questionToView(loadQuestion(question.id) as QuestionRow);
      });
      publish();
      const laneWorkspaceId = loadLane(question.lane_id)?.workspace_id;
      if (laneWorkspaceId) pipelines.laneQuestionChanged(laneWorkspaceId);
      return answered;
    };

    /**
     * Refuse with 409 `uncommitted_changes` and name the files while the run's worktree holds files no commit names.
     * A lane's gates run on the merged tree there and only the merge is committed, so what a gate's tool changed
     * stays behind. A VCS with no `changes` reports none.
     */
    const refuseUncommitted = async (run: RunRow, caller: BridgeCaller): Promise<void> => {
      const changes = projects.vcsFor(await projects.get(run.project_id)).changes;
      if (!changes) return;
      const path = workspaces.get(run.workspace_id).path;
      const { files } = await changes.files(
        { path, line: run.line },
        { kind: "uncommitted" },
        UNCOMMITTED_LIMIT,
      );
      const paths = files.map((file) => file.path).sort();
      if (paths.length === 0) return;
      caller.requireCurrent?.();
      pipelines.invalidateReview(run.workspace_id);
      const listed =
        paths.length > LISTED_FILES
          ? `${paths.slice(0, LISTED_FILES).join(", ")} and ${paths.length - LISTED_FILES} more`
          : paths.join(", ");
      throw new ApiError(
        409,
        "uncommitted_changes",
        `The run workspace ${path} has uncommitted files: ${listed}. Ask the user to commit them, then call open_run_pr again.`,
      );
    };

    /** The 409 refusals that need no reading of the workspace, in their order. The lanes come back for the reason. */
    const refuseAsk = (run: RunRow): LaneRow[] => {
      if (run.state === "finished") {
        throw new ApiError(409, "run_finished", `The PR of run ${run.id} is open`);
      }
      const lanes = lanesOf(run.id);
      const open = lanes.find((lane) => lane.state !== "merged" && lane.state !== "declined");
      if (open || !lanes.some((lane) => lane.state === "merged")) {
        throw new ApiError(
          409,
          "run_not_finished",
          open
            ? `Lane "${open.name}" (${open.id}) is ${open.state}; every lane must be merged or declined`
            : "No lane is merged yet",
        );
      }
      if (run.pr_approval_id) {
        throw new ApiError(
          409,
          "run_pr_asked",
          `Approval ${run.pr_approval_id} already asks the user to open the PR of run ${run.id}`,
        );
      }
      return lanes;
    };

    const requestPr = async (
      caller: BridgeCaller,
      request: OpenRunPrRequest,
    ): Promise<Approval> => {
      const run = runOfCaller(caller);
      refuseAsk(run);
      const acceptance = acceptanceOf(request);
      await refuseUncommitted(run, caller);
      const runWorkspace = workspaces.get(run.workspace_id);
      const changes = projects.vcsFor(await projects.get(run.project_id)).changes;
      const headId = changes
        ? await changes.head({ path: runWorkspace.path, line: run.line })
        : undefined;
      const evidence = headId
        ? await pipelines.reviewEvidence(
            run.workspace_id,
            caller,
            { line: run.line, base: run.base, headId },
            acceptance,
            request.reviewRunId ? { reviewRunId: request.reviewRunId } : undefined,
          )
        : undefined;
      const propose = await preparePr?.(caller, acceptance, evidence?.runId);
      const approval = host.store.transaction(() => {
        // The workspace check awaits, so a second request can ask and the user can cancel meanwhile. Refuse on the
        // fresh row, so one request files and a cancelled run files nothing.
        const now = runOfCaller(caller);
        const lanes = refuseAsk(now);
        const declinedLanes: DeclinedLaneSummary[] = lanes
          .filter((lane) => lane.state === "declined")
          .map((lane) => ({
            id: lane.id,
            name: lane.name,
            ...(lane.message !== null && { reason: lane.message }),
          }));
        return approvals.file(
          caller,
          {
            kind: RUN_PR,
            title: `Open the PR of run "${workspaces.get(now.workspace_id).name}"`,
            reason:
              "Opening a PR sends the run's branch and this text to GitHub. Manual approval does not authorize a merge.",
            subject: {
              runId: now.id,
              title: request.title,
              body: request.body,
              base: now.base,
              head: now.line,
              ...(evidence && { evidence }),
              ...(declinedLanes.length > 0 && { declinedLanes }),
            } satisfies RunPrSubject,
          },
          (filed) => {
            host.store.run(
              "UPDATE runs_runs SET pr_approval_id = ? WHERE id = ?",
              filed.id,
              now.id,
            );
            propose?.(filed);
          },
        );
      });
      publish();
      return approval;
    };

    approvals.register({
      kind: RUN_PR,
      subject: RunPrSubject,
      approve: async (subject, approval) => {
        const filed = approval.subject as RunPrSubject;
        if (
          subject.runId !== filed.runId ||
          subject.base !== filed.base ||
          subject.head !== filed.head ||
          !isDeepStrictEqual(subject.evidence, filed.evidence) ||
          !isDeepStrictEqual(subject.declinedLanes, filed.declinedLanes)
        ) {
          throw new ApiError(
            422,
            "approval_run_changed",
            "Approve can change the title and body, not the run, base, head, or server evidence",
          );
        }
        const run = requireRun(subject.runId);
        if (run.state === "cancelled") {
          throw new ApiError(409, "run_cancelled", `Run ${run.id} is cancelled`);
        }
        if (!openPr) {
          throw new ApiError(
            409,
            "pr_not_supported",
            "No module opens pull requests: enable the github-pr module",
          );
        }
        const pr = await openPr(
          run.workspace_id,
          {
            title: subject.title,
            body: subject.body,
            base: run.base,
          },
          approval,
        );
        return `Opened PR #${pr.number} (${pr.url}) from ${run.line} into ${run.base}. A human merges it; pi-spore never merges it and never turns on auto-merge.`;
      },
      decided: (subject, approval, approved) => {
        const run = loadRun(subject.runId);
        if (run?.pr_approval_id !== approval.id) return;
        host.store.run(
          approved && run.state !== "cancelled"
            ? "UPDATE runs_runs SET pr_approval_id = NULL, state = 'finished' WHERE id = ?"
            : "UPDATE runs_runs SET pr_approval_id = NULL WHERE id = ?",
          run.id,
        );
        publishAfterCommit();
      },
    });

    approvals.register({
      kind: LANE_MODEL,
      subject: LaneModelSubject,
      // The effects are in `decided`, in the transaction that stores the decision.
      approve: async () => "The lane starts on the approved model when its wave comes.",
      decided: (subject: LaneModelSubject, approval, approved) => {
        const lane = loadLane(subject.laneId);
        // A decision for a lane that has moved on is ignored.
        if (lane?.state !== "approval" || lane.approval_id !== approval.id) return;
        if (lane.new_model) {
          // A revise on a new model: the lane has its workspace, so it starts, or fails and keeps its model.
          if (approved) {
            host.store.run("UPDATE runs_lanes SET state = 'starting' WHERE id = ?", lane.id);
            startLaneJob(lane.id);
          } else {
            host.store.run(
              "UPDATE runs_lanes SET state = 'failed', new_model = NULL, message = ? WHERE id = ?",
              `The user declined the model ${lane.new_model}`,
              lane.id,
            );
            tellCoordinator(lane.run_id, failedMessage(loadLane(lane.id) as LaneRow));
          }
        } else if (approved) {
          host.store.run("UPDATE runs_lanes SET state = 'waiting' WHERE id = ?", lane.id);
          startLaneJob(lane.id);
        } else {
          host.store.run(
            "UPDATE runs_lanes SET state = 'declined', message = ? WHERE id = ?",
            `The user declined the model ${lane.model}`,
            lane.id,
          );
          wakeWaiting(lane.run_id);
        }
        publishAfterCommit();
      },
    });

    /** A lane waits for every lane of a lower wave and every lane it depends on to merge. A declined lane does not block. */
    const waitsFor = (lane: LaneRow): boolean => {
      const dependsOn = JSON.parse(lane.depends_on) as string[];
      return lanesOf(lane.run_id).some(
        (other) =>
          other.state !== "merged" &&
          other.state !== "declined" &&
          (other.wave < lane.wave || dependsOn.includes(other.id)),
      );
    };

    const ready = async ({ subject }: { subject: LaneSubject }): Promise<StepOutcome<never>> => {
      const lane = loadLane(subject.laneId);
      // A revise keeps the lane's workspace; a build a restart cut short has none, so it builds one again.
      if ((lane?.state === "starting" || lane?.state === "running") && lane.workspace_id !== null) {
        return {};
      }
      if (lane?.state !== "waiting" && lane?.state !== "starting") return { next: null };
      if (waitsFor(lane)) {
        // A build that failed, or that a restart cut short, holds the lane as `starting`, and only a
        // `waiting` lane is woken: give it back the state that a merged or declined lane can release, so a
        // lane that arrives later in that wave cannot strand it.
        host.store.run(
          "UPDATE runs_lanes SET state = 'waiting' WHERE id = ? AND state = 'starting' AND workspace_id IS NULL",
          lane.id,
        );
        return { wait: true };
      }
      const run = requireRun(lane.run_id);
      // Take the lane for building before the build starts: the build is the step's async work, so
      // a decline cannot be undone once it is under way, and a declined lane must never get a workspace. From
      // here a decline answers 409 `lane_not_declinable`, as it does for a lane that is already running. A
      // decline or a cancel that got here first wins the same compare-and-set, and the step stops.
      const taken = host.store.transaction(
        () =>
          host.store.run(
            "UPDATE runs_lanes SET state = 'starting' WHERE id = ? AND state IN ('waiting', 'starting')",
            lane.id,
          ).changes > 0,
      );
      if (!taken) return { next: null };
      const { workspace } = await workspaces.create(
        {
          projectId: run.project_id,
          name: lane.name,
          isolation: "new",
          base: run.line,
          ...(run.settings ? { settings: JSON.parse(run.settings) } : {}),
        },
        { overrideSource: "run" },
      );
      return {
        commit: () => {
          host.store.run(
            "UPDATE runs_lanes SET workspace_id = ? WHERE id = ? AND state = 'starting'",
            workspace.id,
            lane.id,
          );
          queueMicrotask(() => {
            try {
              agents.tasks.laneChanged(run.workspace_id, lane.id);
            } catch (error) {
              host.log.error("Cannot refresh chat task links", { error: String(error) });
            }
          });
        },
      };
    };

    /** False when retention deleted the chat (404) or the user closed it. */
    const workerPresent = (agentId: string): boolean => {
      try {
        return !agents.isClosed(agentId);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return false;
        throw error;
      }
    };

    const launch = async ({ subject }: { subject: LaneSubject }): Promise<StepOutcome<never>> => {
      const lane = loadLane(subject.laneId);
      if (lane?.state !== "starting") return { next: lane ? "await" : null };
      const run = requireRun(lane.run_id);
      const brief = await readBrief(run, lane.brief);
      // A lane that ran before is a revise. It needs its last run's worker chat, so a deleted or closed one is gone.
      // A new model never reuses it: a reused chat keeps its model.
      const previous = lane.pipeline_run_id ? pipelines.get(lane.pipeline_run_id) : undefined;
      const worker = !lane.new_model ? previous?.workerAgentId : undefined;
      const reuse = worker !== undefined && workerPresent(worker);
      const workerModel = lane.new_model ?? lane.model;
      let pipelineRunId: string | undefined;
      try {
        const started = await pipelines.start(lane.workspace_id as string, {
          brief,
          name: lane.name,
          askingAgentId: run.coordinator_agent_id,
          pipeline: lane.pipeline,
          bugFix: lane.bug_fix === 1,
          ...(previous ? { previousRunId: previous.id, freshWorker: !reuse } : {}),
          ...(workerModel ? { workerModel } : {}),
        });
        pipelineRunId = started.id;
      } catch (error) {
        // A step cut off by a restart already started the run.
        if (!(error instanceof ApiError && error.code === "pipeline_running")) throw error;
      }
      // A cancel that landed during the start found no pipeline run to stop, and its job writes nothing now.
      if (pipelineRunId && loadLane(lane.id)?.state === "cancelled") {
        const laneAgents = agents.inWorkspace(lane.workspace_id as string);
        host.store.transaction(() => {
          pipelines.stop(pipelineRunId, "Cancelled with the run");
          for (const agent of laneAgents) agents.dropDeliveries(agent.id);
        });
        for (const agent of laneAgents) await agents.stop(agent.id);
        return { next: null };
      }
      return {
        commit: () => {
          host.store.run(
            "UPDATE runs_lanes SET state = 'running', pipeline_run_id = COALESCE(?, pipeline_run_id), model = COALESCE(new_model, model), new_model = NULL WHERE id = ? AND state = 'starting'",
            pipelineRunId ?? null,
            lane.id,
          );
          // Only the step that started the run tells, so a restart does not send it twice.
          if (pipelineRunId && lane.pipeline_run_id && !reuse) {
            tellCoordinator(
              run.id,
              lane.new_model ? modelMovedMessage(lane, lane.new_model) : workerGoneMessage(lane),
            );
          }
        },
      };
    };

    const awaitPipeline = async ({
      subject,
    }: {
      subject: LaneSubject;
    }): Promise<StepOutcome<never>> =>
      loadLane(subject.laneId)?.state === "running" ? { wait: true } : {};

    const report = async ({ subject }: { subject: LaneSubject }): Promise<StepOutcome<never>> => {
      const lane = loadLane(subject.laneId);
      if (!lane || !REVISABLE.includes(lane.state)) return { next: null };
      const run = requireRun(lane.run_id);
      const pipelineId = lane.pipeline_run_id as string;
      const conflict = !!pipelines.conflictOf(pipelineId);
      const { integrate } = await integrateOf(run.project_id);
      const runWorkspace = workspaces.get(run.workspace_id);
      const laneWorkspace = lane.workspace_id ? workspaces.get(lane.workspace_id) : undefined;
      if (lane.state !== "passed") {
        let diffPath: string | undefined;
        if (laneWorkspace?.line) {
          try {
            const diff = await integrate.diff(
              { path: runWorkspace.path, line: run.line },
              laneWorkspace.line,
            );
            diffPath = laneDiffPath(run.id, lane.id);
            await artifacts.write({ scope: "workspace", id: run.workspace_id }, diffPath, diff);
          } catch {
            // A failed lane without a readable branch still reports its failure cleanly.
          }
        }
        const reviews = reviewSummaryLines(pipelines.get(pipelineId));
        return {
          next: null,
          commit: () => tellCoordinator(run.id, failedMessage(lane, conflict, diffPath, reviews)),
        };
      }
      const diff = conflict
        ? await pipelines.conflictDiff(pipelineId)
        : await integrate.diff(
            { path: runWorkspace.path, line: run.line },
            laneWorkspace?.line as string,
          );
      const path = laneDiffPath(run.id, lane.id);
      await artifacts.write({ scope: "workspace", id: run.workspace_id }, path, diff);
      return {
        next: null,
        commit: () => tellCoordinator(run.id, passedMessage(lane, path, conflict)),
      };
    };

    const steps: JobStep<LaneSubject, never>[] = [
      { name: "ready", run: ready },
      {
        name: "launch",
        parkOnFailure: { beforeRetry: (job) => reconcileLaunch(job.key) },
        run: launch,
      },
      { name: "await", run: awaitPipeline },
      { name: "report", run: report },
    ];
    host.jobs.define(LANE_JOB, steps);

    // A lane's pipeline run can block or clear without a lane job change; the Runs page sees it here.
    pipelines.onChange((workspaceId) => {
      if (laneByWorkspace(workspaceId)) publishAfterCommit();
    });

    // Runs inside the transaction that ends the pipeline run, so the lane and the run never disagree. A run may end
    // before `launch` commits `running`, so a starting lane counts too.
    pipelines.afterRunEnded((ended, retrySummary) => {
      const lane = host.store.get<LaneRow>(
        "SELECT * FROM runs_lanes WHERE workspace_id = ? AND state IN ('starting', 'running')",
        ended.workspaceId,
      );
      if (!lane) return;
      // A cut run that lost the race with a revise is stopped without the lane ever pointing at it.
      if (ended.cuts && lane.pipeline_run_id !== ended.id) return;
      host.store.run(
        "UPDATE runs_lanes SET state = ?, message = ?, pipeline_run_id = ? WHERE id = ?",
        ended.state === "passed" || ended.state === "changes_requested" ? ended.state : "failed",
        [ended.message, retrySummary].filter(Boolean).join("\n") || null,
        ended.id,
        lane.id,
      );
      host.jobs.wake(LANE_JOB, lane.id);
      publishAfterCommit();
    });

    /** The run's worktree and the lane's branch: where a merge happens, and what it merges. */
    const mergeSite = async (run: RunRow, lane: LaneRow) => {
      const { project, integrate } = await integrateOf(run.project_id);
      const pipelineId = lane.pipeline_run_id as string;
      const conflict = pipelines.conflictOf(pipelineId);
      const owner = workspaces.get(run.workspace_id);
      const worker = workspaces.get(lane.workspace_id as string);
      const site = { project, integrate, owner, location: { path: owner.path, line: run.line } };
      const pipeline = pipelines.get(pipelineId);
      if (!conflict) {
        const reviewed = hasReview(pipeline);
        if (reviewed && !pipeline.headId) throw new Error("Missing reviewed lane revision");
        return {
          ...site,
          laneLine: (reviewed ? pipeline.headId : worker.line) as string,
          resolution: undefined,
        };
      }
      const { target, revision } = conflict;
      if (
        !revision ||
        pipeline.state !== "passed" ||
        run.state !== "finished" ||
        target.laneId !== lane.id ||
        target.ownerId !== owner.id ||
        target.workspaceId !== worker.id
      )
        throw new ApiError(
          409,
          "conflict_changed",
          "Expected the reviewed lane of the finished run",
        );
      return {
        ...site,
        laneLine: revision,
        resolution: {
          head: target.headOid,
          verify: (phase: "prepare" | "pending") =>
            pipelines.verifyPrConflict(worker.id, pipeline.brief, {
              target,
              revision,
              phase,
            }),
        },
      };
    };

    const mergingLane = (subject: LaneSubject): LaneRow | undefined => {
      const lane = loadLane(subject.laneId);
      return lane?.state === "merging" ? lane : undefined;
    };

    /**
     * Whether a merged tree needs `setup` before the run's gates: the merge changed a dependency file, and the
     * project has a `setup` action. The merge is uncommitted, so its files are exactly the staged ones. A provider
     * with no `changes` reports no change: a run needs `integrate`, and Git has both. A merge that is rejected after
     * `setup` passed keeps what it installed, until a later merge changes one of these files and installs again.
     */
    const mergeNeedsSetup = async (
      project: Project,
      location: WorkspaceLocation,
      workspaceId: string,
    ): Promise<boolean> => {
      const changes = projects.vcsFor(project).changes;
      if (!changes) return false;
      const { files, truncated } = await changes.files(
        location,
        { kind: "staged" },
        MERGE_FILES_LIMIT,
      );
      const dependency = (path: string) => DEPENDENCY_FILES.includes(basename(path));
      const touched = files.some(
        (file) => dependency(file.path) || (file.oldPath !== undefined && dependency(file.oldPath)),
      );
      if (!truncated && !touched) return false;
      return (await actions.list(workspaceId)).some((action) => action.name === "setup");
    };

    const merge = async ({
      subject,
    }: {
      subject: LaneSubject;
    }): Promise<StepOutcome<MergeCheckpoint>> => {
      const lane = mergingLane(subject);
      if (!lane) return { next: null };
      setMergeStep(lane.id, "merging");
      const run = requireRun(lane.run_id);
      const { project, integrate, location, laneLine, resolution } = await mergeSite(run, lane);
      await resolution?.verify("prepare");
      if (!mergingLane(subject)) return { next: null };
      // A restart may have left an earlier try of this merge in progress.
      await integrate.abort(location);
      const revertState = (lane: LaneRow) =>
        lane.pipeline_run_id ? pipelines.get(lane.pipeline_run_id).state : "failed";
      // A lane without commits would "merge" as a no-op. Say so instead of showing it as merged.
      if ((await integrate.diff(location, laneLine)) === "") {
        return {
          next: null,
          commit: () => {
            host.store.run(
              "UPDATE runs_lanes SET state = ?, message = ? WHERE id = ?",
              revertState(lane),
              "empty lane: its branch adds no commits",
              lane.id,
            );
            tellCoordinator(run.id, emptyLaneMessage(lane, run.line));
          },
        };
      }
      const { conflicts } = await integrate.merge(location, laneLine);
      // A cancel that landed during the merge has already run its own abort, before this merge touched the tree.
      if (!mergingLane(subject)) {
        await integrate.abort(location);
        return { next: null };
      }
      if (conflicts.length === 0) {
        return (await mergeNeedsSetup(project, location, run.workspace_id))
          ? { checkpoint: { gate: 0, attempt: 0, setup: true } }
          : {};
      }
      return {
        next: null,
        commit: () => {
          host.store.run(
            "UPDATE runs_lanes SET state = ?, message = ? WHERE id = ?",
            revertState(lane),
            `merge conflict in ${conflicts.join(", ")}`,
            lane.id,
          );
          tellCoordinator(run.id, conflictMessage(lane, run.line, conflicts));
        },
      };
    };

    /** The action run of each run's gate that is running now, so a cancel can end it. A restart interrupts it anyway. */
    const gateActions = new Map<string, string>();

    /**
     * Runs the gate at the checkpoint's place on the merged tree. The key holds the job id, which is new for each
     * `mergeLane` call, so a lane merged again after a revise runs its gates again, while a step that runs again after
     * a restart gets the same action run back.
     */
    const gate = async ({
      id,
      subject,
      checkpoint,
    }: {
      id: string;
      subject: LaneSubject;
      checkpoint: MergeCheckpoint | undefined;
    }): Promise<StepOutcome<MergeCheckpoint>> => {
      const lane = mergingLane(subject);
      if (!lane) return { next: null };
      const run = requireRun(lane.run_id);
      const gates = JSON.parse(run.gates) as string[];
      // A merge that changed a dependency file installs first, so the gates see what it added. A run with a
      // `setup` gate of its own keeps one setup run: two entries with the same name would share one action key.
      const list = checkpoint?.setup
        ? ["setup", ...gates.filter((gate) => gate !== "setup")]
        : gates;
      // The flag rides on every checkpoint of this merge, so the index keeps naming the same action.
      const carried = checkpoint?.setup ? { setup: true as const } : {};
      const index = checkpoint?.gate ?? 0;
      const attempt = checkpoint?.attempt ?? 0;
      const action = list[index] as string;
      setMergeStep(lane.id, `gate ${action}`);
      const conflict = pipelines.conflictOf(lane.pipeline_run_id as string);
      const started = await actions.start(run.workspace_id, action, "pipeline", {
        key: `${run.id}:${lane.id}:${id}:${action}:${attempt}`,
        ...(conflict && {
          checkGate: async () => {
            const project = await projects.get(run.project_id);
            const verify = projects.vcsFor(project).verifyConflict;
            if (!verify || !conflict.revision)
              throw new Error("Cannot verify the pending resolution");
            const { headOid } = conflict.target;
            await verify(project, workspaces.get(run.workspace_id), headOid, undefined, {
              kind: "pending",
              headOid,
              laneOid: conflict.revision,
            });
            if (!mergingLane(subject)) throw new Error("Lane is no longer merging");
          },
        }),
      });
      gateActions.set(run.id, started.id);
      const ended = await actions.wait(started.id).finally(() => gateActions.delete(run.id));
      if (ended.status === "interrupted") {
        return { next: "gate", checkpoint: { ...carried, gate: index, attempt: attempt + 1 } };
      }
      if (ended.status === "succeeded") {
        return index + 1 < list.length
          ? { next: "gate", checkpoint: { ...carried, gate: index + 1, attempt: 0 } }
          : { next: "finish" };
      }
      const { text } = await actions.readLog(ended.id, undefined);
      const logTail = [ended.error, text.slice(-LOG_TAIL_CHARS)].filter(Boolean).join("\n");
      return {
        next: "finish",
        checkpoint: { ...carried, gate: index, attempt, failure: { action, logTail } },
      };
    };

    const finish = async ({
      subject,
      checkpoint,
    }: {
      subject: LaneSubject;
      checkpoint: MergeCheckpoint | undefined;
    }): Promise<StepOutcome<MergeCheckpoint>> => {
      const lane = mergingLane(subject);
      if (!lane) return { next: null };
      const run = requireRun(lane.run_id);
      const { project, integrate, location, laneLine, resolution, owner } = await mergeSite(
        run,
        lane,
      );
      const failure = checkpoint?.failure;
      if (failure) {
        const path = `runs/${run.id}/lanes/${lane.id}-gates.diff`;
        await artifacts.write(
          { scope: "workspace", id: run.workspace_id },
          path,
          await integrate.diff(location, laneLine),
        );
        await integrate.abort(location);
        const backState = lane.pipeline_run_id
          ? pipelines.get(lane.pipeline_run_id).state
          : "failed";
        return {
          next: null,
          commit: () => {
            host.store.run(
              "UPDATE runs_lanes SET state = ?, message = ? WHERE id = ?",
              backState,
              `gate ${failure.action} failed`,
              lane.id,
            );
            tellCoordinator(run.id, gateFailedMessage(lane, failure, path, !!resolution));
          },
        };
      }
      // A cancel that landed during the last gate has aborted the merge; committing now would merge a cancelled lane.
      if (!mergingLane(subject)) {
        await integrate.abort(location);
        return { next: null };
      }
      // After a restart the commit may already be made. Then the lane adds nothing to the run line, and a second
      // commit would fail on an empty merge.
      setMergeStep(lane.id, "committing");
      const message = `Merge lane ${lane.name} (${lane.id})`;
      let pinnedHeadId: string | undefined;
      let mergeId: string | undefined;
      if (resolution) {
        const provider = projects.vcsFor(project);
        let head = await provider.changes?.head(location);
        if (!head || !provider.verifyConflict)
          throw new Error("Cannot verify the integrated resolution");
        // A different HEAD is restart evidence only after this job verified the pending merge on green.
        if (checkpoint?.verifiedLane !== laneLine) {
          await resolution.verify("pending");
          return { next: "finish", checkpoint: { gate: 0, attempt: 0, verifiedLane: laneLine } };
        }
        if (head === resolution.head) {
          await resolution.verify("pending");
          if (!mergingLane(subject)) return { next: null };
          head = await integrate.commit(location, message);
        }
        await provider.verifyConflict(project, owner, head, undefined, {
          kind: "integrated",
          headOid: resolution.head,
          laneOid: laneLine,
        });
        if (!mergingLane(subject)) return { next: null };
        pinnedHeadId = head;
      } else if ((await integrate.diff(location, laneLine)) !== "") {
        mergeId = await integrate.commit(location, message);
      }
      const pendingUpdate = run.state === "finished" && needsReviewedUpdate?.(run.workspace_id);
      let pushError: string | undefined;
      if (run.state === "finished" && !pendingUpdate) {
        setMergeStep(lane.id, "pushing");
        try {
          const publish = projects.vcsFor(project).publish;
          if (!publish) {
            throw new ApiError(
              422,
              "not_supported",
              `${project.vcs} projects do not support publish: the provider has no publish capability`,
            );
          }
          await publish.push(location, run.line, pinnedHeadId);
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
          pushError = `${error.code}: ${error.message}`;
        }
      }
      const tail =
        run.state !== "finished"
          ? [OPEN_PR_MESSAGE]
          : pendingUpdate
            ? [
                "The task PR has not been updated. Do not push. A fresh approved cumulative update review and user confirmation in the PR tab are required.",
              ]
            : pushError === undefined
              ? [`pi-spore pushed ${run.line}. The run's PR is open and now shows this merge.`]
              : [
                  `pi-spore could not push ${run.line}: ${pushError}`,
                  "The run's PR does not show this merge. Tell the user.",
                ];
      return {
        next: null,
        commit: () => {
          host.store.run(
            "UPDATE runs_lanes SET state = 'merged', message = NULL, task_merge = ? WHERE id = ?",
            mergeId ?? pinnedHeadId ?? null,
            lane.id,
          );
          wakeWaiting(run.id);
          const done = lanesOf(run.id).every(
            (other) => other.state === "merged" || other.state === "declined",
          );
          tellCoordinator(
            run.id,
            [
              `Lane "${lane.name}" (${lane.id}) is merged into ${run.line}. The gates passed on the merged tree.`,
              ...(run.state === "finished" || done ? tail : []),
            ].join("\n"),
          );
        },
      };
    };

    host.onStarted(syncMerging);
    host.jobs.define(MERGE_JOB, [
      { name: "merge", run: merge },
      { name: "gate", run: gate },
      { name: "finish", run: finish },
    ] satisfies JobStep<LaneSubject, MergeCheckpoint>[]);

    agents.addLaunchContext((agent, workspace) => {
      const run = runByWorkspace(workspace.id);
      if (run) {
        return agent.kind === "worker"
          ? {
              env: { PI_SPORE_RUN_ID: run.id, PI_SPORE_RUN_ROLE: "coordinator" },
              tools: COORDINATOR_TOOLS,
              // The coordinator runs on its own role model, else the orchestrator's.
              role: "coordinator",
            }
          : undefined;
      }
      const lane = laneByWorkspace(workspace.id);
      return lane
        ? { env: { PI_SPORE_RUN_ID: lane.run_id, PI_SPORE_RUN_ROLE: "lane" } }
        : undefined;
    });

    // A new or reactivated worker chat takes over the run; the old chat is read-only history. A finished
    // run too, as its PR can need more lanes, whose reports must reach a chat that runs. A cancelled run
    // keeps its coordinator.
    agents.afterWorkerChange((agent) => {
      const run = runByWorkspace(agent.workspaceId);
      if (!run || run.state === "cancelled" || run.coordinator_agent_id === agent.id) return;
      const lanes = lanesOf(run.id);
      const questions = openQuestionsOf(run.id).map((question) => ({
        ...question,
        laneName: lanes.find((lane) => lane.id === question.lane_id)?.name as string,
      }));
      host.store.transaction(() => {
        host.store.run(
          "UPDATE runs_runs SET coordinator_agent_id = ? WHERE id = ?",
          agent.id,
          run.id,
        );
        // The handover goes first, so the old chat's unsent messages follow it in order.
        agents.deliver(
          agent.id,
          handoverMessage(run, workspaces.get(run.workspace_id).name, lanes, questions),
          "continuation",
        );
        agents.moveDeliveries(run.coordinator_agent_id, agent.id);
      });
      pipelines.refreshWorking();
      publish();
      for (const lane of lanes) {
        if (lane.state === "starting") reconcileLaunch(lane.id);
      }
    });

    /** Stops a run. It deletes nothing and never merges, pushes, or opens a PR. */
    const cancelRun = async (id: string): Promise<Run> => {
      const run = requireRun(id);
      if (run.state === "cancelled") return viewOf(run);
      const lanes = lanesOf(id);
      const agentIds = [
        run.coordinator_agent_id,
        ...lanes.flatMap((lane) =>
          lane.workspace_id ? agents.inWorkspace(lane.workspace_id).map((agent) => agent.id) : [],
        ),
      ];
      host.store.transaction(() => {
        host.store.run("UPDATE runs_runs SET state = 'cancelled' WHERE id = ?", id);
        for (const lane of lanes) {
          if (lane.state === "merged") continue;
          host.store.run(
            "UPDATE runs_lanes SET state = 'cancelled', message = 'Cancelled with the run' WHERE id = ?",
            lane.id,
          );
          cancelJobs(LANE_JOB, lane.id);
        }
        cancelJobs(MERGE_JOB, id);
        // The lanes are cancelled first, so `afterRunEnded` finds no starting or running lane to change.
        for (const lane of lanes) {
          if ((lane.state !== "starting" && lane.state !== "running") || !lane.pipeline_run_id) {
            continue;
          }
          try {
            pipelines.stop(lane.pipeline_run_id, "Cancelled with the run");
          } catch (error) {
            if (!(error instanceof ApiError && error.code === "run_ended")) throw error;
          }
        }
        for (const agentId of agentIds) agents.dropDeliveries(agentId);
      });
      publish();
      const gateAction = gateActions.get(id);
      if (gateAction) actions.cancel(gateAction);
      for (const agentId of agentIds) await agents.stop(agentId);
      const { integrate } = await integrateOf(run.project_id);
      await integrate.abort({ path: workspaces.get(run.workspace_id).path, line: run.line });
      return viewOf(requireRun(id));
    };

    const status = (caller: BridgeCaller, runId: string): RunStatus => {
      const run = requireRun(runId);
      const lanes = lanesOf(run.id);
      if (
        caller.workspaceId !== run.workspace_id &&
        !lanes.some((lane) => lane.workspace_id === caller.workspaceId)
      ) {
        throw new ApiError(
          403,
          "not_in_run",
          `Workspace ${caller.workspaceId} is not run ${run.id} or one of its lanes`,
        );
      }
      return {
        runId: run.id,
        name: workspaces.get(run.workspace_id).name,
        state: run.state,
        lanes: lanes.map((lane): LaneStatus => {
          const { pipelineRun, blocked } = progressOf(lane);
          const rounds = (pipelineRun?.turns ?? [])
            .filter((turn) => turn.stageIndex === pipelineRun?.stageIndex)
            .map((turn) => turn.round);
          return {
            id: lane.id,
            name: lane.name,
            wave: lane.wave,
            state: lane.state,
            ...(lane.workspace_id === null
              ? {}
              : { workspace: workspaces.get(lane.workspace_id).name }),
            ...(pipelineRun
              ? { stage: (pipelineRun.stages[pipelineRun.stageIndex] as PipelineStage).name }
              : {}),
            ...(rounds.length === 0 ? {} : { round: Math.max(...rounds) }),
            ...(blocked !== undefined && { blocked }),
            ...(lane.message === null ? {} : { message: lane.message }),
            ...(HAS_LANE_DIFF.includes(lane.state) ? { diff: laneDiffPath(run.id, lane.id) } : {}),
          };
        }),
      };
    };

    const api: Runs = {
      create: createRun,
      startLane,
      reviseLane,
      mergeLane,
      declineLane: (caller, request) =>
        declineLane(runOfCaller(caller), request.laneId, request.reason, false),
      askCoordinator,
      answerLane,
      requestPr,
      status,
      laneOf: (workspaceId) => {
        const lane = laneByWorkspace(workspaceId);
        return lane ? { runId: lane.run_id, laneId: lane.id } : undefined;
      },
      runOf: (workspaceId) => {
        const run = runByWorkspace(workspaceId);
        return run ? viewOf(run) : undefined;
      },
      onChange: (listener) => {
        changeListeners.push(listener);
      },
      pendingPr: (runId) => requireRun(runId).pr_approval_id,
      taskIntegration(runId) {
        return {
          run: viewOf(requireRun(runId)),
          lanes: lanesOf(runId).map(({ id, task_plan, task_merge }) => ({
            id,
            planId: task_plan,
            mergeId: task_merge,
          })),
        };
      },
      setPrOpener: (open, prepare, needsUpdate) => {
        if (openPr) throw new Error("The runs module already has a PR opener");
        openPr = open;
        preparePr = prepare;
        needsReviewedUpdate = needsUpdate;
      },
      setCardLinker: (link) => {
        if (linkCard) throw new Error("The runs module already has a card linker");
        linkCard = link;
      },
    };
    host.provide(RunsKey, api);
    pipelines.setLaneLookup((workspaceId) => {
      const lane = laneByWorkspace(workspaceId);
      if (!lane) return undefined;
      const run = requireRun(lane.run_id);
      return {
        laneId: lane.id,
        lane: lane.name,
        coordinatorAgentId: run.coordinator_agent_id,
        ...(lane.state === "starting" &&
          run.state !== "cancelled" && { launchFrom: lane.pipeline_run_id }),
        resumeGates(id) {
          if (
            run.state !== "running" ||
            lane.state !== "changes_requested" ||
            lane.pipeline_run_id !== id
          )
            throw new ApiError(409, "lane_changed", "This lane is not awaiting a review decision");
          host.store.run(
            "UPDATE runs_lanes SET state = 'running', message = NULL WHERE id = ?",
            lane.id,
          );
          startLaneJob(lane.id);
        },
        runningPipelineId:
          run.state !== "cancelled" && lane.state === "running" ? lane.pipeline_run_id : null,
        runWorkspaceId: run.workspace_id,
        runGates: JSON.parse(run.gates) as string[],
        ...(run.state === "finished" &&
        ["starting", "running", "passed", "merging"].includes(lane.state)
          ? {
              conflictRun: {
                projectId: run.project_id,
                line: run.line,
                base: run.base,
                fresh: lane.state === "starting" && lane.pipeline_run_id === null,
              },
            }
          : {}),
        openQuestion: (agentId, since) =>
          host.store.get<QuestionRow>(
            `SELECT * FROM runs_questions WHERE lane_id = ? AND agent_id = ? AND state = 'open' AND created_at >= ?
             ORDER BY created_at, id LIMIT 1`,
            lane.id,
            agentId,
            since,
          ),
      };
    });
    pipelines.setRunGatesLookup((workspaceId) => {
      const run = runByWorkspace(workspaceId);
      return run ? (JSON.parse(run.gates) as string[]) : undefined;
    });

    host.routes.get("/", (c) => {
      const projectId = c.req.query("projectId");
      const rows = projectId
        ? host.store.all<RunRow>(
            "SELECT * FROM runs_runs WHERE project_id = ? ORDER BY created_at DESC, id DESC",
            projectId,
          )
        : host.store.all<RunRow>("SELECT * FROM runs_runs ORDER BY created_at DESC, id DESC");
      return c.json({ runs: rows.map(viewOf) });
    });

    host.routes.post("/", async (c) => {
      const request = parseJsonBody(CreateRunRequest, await c.req.text(), "run request");
      return c.json({ run: await createRun(request) }, 201);
    });

    host.routes.post("/:id/cancel", async (c) =>
      c.json({ run: await cancelRun(c.req.param("id")) }),
    );

    // The user's Decline button on the Runs page.
    host.routes.post("/:id/lanes/:laneId/decline", async (c) => {
      const body = parseJsonBody(DeclineLaneBody, await c.req.text(), "lane decline");
      const run = requireRun(c.req.param("id"));
      return c.json({ lane: declineLane(run, c.req.param("laneId"), body.reason, true) });
    });

    host.routes.get("/:id", (c) => c.json({ run: viewOf(requireRun(c.req.param("id"))) }));
  },
};
