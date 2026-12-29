import { type Pipelines, PipelinesKey } from "@pi-spore/mod-pipelines/server";
import { ApiError, type ServerModule } from "@pi-spore/module-api";
import type { PipelineRun, PipelineTurn } from "@pi-spore/shared";

/** A turn that matters to the usage module: its kind, its stage, and the verdict of its report. */
interface FakeTurn {
  kind: PipelineTurn["kind"];
  stageIndex?: number;
  verdict?: "approve" | "revise";
}

export interface FakeRun {
  id: string;
  agentId?: string;
  state?: PipelineRun["state"];
  endedAt: number;
  turns?: FakeTurn[];
}

const THROWS = (): never => {
  throw new Error("not in this test");
};

/** A run as `runsOf` gives it: only the turn fields the usage module reads. */
export interface FakeRunOf {
  id: string;
  turns: Pick<PipelineTurn, "id" | "stage" | "kind" | "agentId" | "createdAt">[];
}

/** A run as `get` gives it: only the fields the performance queries read. */
export type FakeRunDetail = Pick<
  PipelineRun,
  "id" | "workspaceId" | "pipelineId" | "state" | "createdAt"
> &
  Partial<Pick<PipelineRun, "name" | "endedAt" | "workerAgentId">> & {
    turns: Pick<
      PipelineTurn,
      "id" | "stage" | "round" | "kind" | "agentId" | "createdAt" | "attempts"
    >[];
  };

/**
 * A module with id `pipelines` in place of the real one. `end` calls the listeners the usage module registered, as the
 * pipelines module does when a run ends. `setRuns` sets what `runsOf` returns for a workspace (none by default), or an
 * error it throws. `runsOfCalls` lists the workspace ids it was asked for. `setRun` sets what `get` returns for a run;
 * `get` answers 404 for any other.
 */
export function fakePipelines(): {
  module: ServerModule;
  end: (run: FakeRun) => void;
  setRuns: (workspaceId: string, runs: FakeRunOf[] | Error) => void;
  setRun: (run: FakeRunDetail) => void;
  runsOfCalls: string[];
} {
  const listeners: ((run: PipelineRun) => void)[] = [];
  const runs = new Map<string, PipelineRun[] | Error>();
  const known = new Map<string, PipelineRun>();
  const runsOfCalls: string[] = [];
  const implementation: Pipelines = {
    start: THROWS,
    setPrConflictReader: THROWS,
    verifyPrConflict: THROWS,
    conflictOf: THROWS,
    conflictDiff: THROWS,
    setPrDeclineReader: THROWS,
    reviewedPr: THROWS,
    reviewEvidence: THROWS,
    acceptLaneReview: THROWS,
    setRunGatesLookup: THROWS,
    recheck: THROWS,
    runDeferredGates: THROWS,
    requireCorrectionStrategy: THROWS,
    requireModel: THROWS,
    stageTurn: THROWS,
    report: THROWS,
    openIsolated: THROWS,
    prepareNativeReport: THROWS,
    prepareNativeWorker: THROWS,
    askStage: THROWS,
    answerStage: THROWS,
    stop: THROWS,
    stopRevision: THROWS,
    invalidateReview: THROWS,
    setLaneLookup: THROWS,
    refreshWorking: THROWS,
    laneQuestionChanged: THROWS,
    get: (runId) => {
      const run = known.get(runId);
      if (!run) throw new ApiError(404, "run_not_found", `Run ${runId} not found`);
      return run;
    },
    runsOf: (workspaceId) => {
      runsOfCalls.push(workspaceId);
      const result = runs.get(workspaceId) ?? [];
      if (result instanceof Error) throw result;
      return result;
    },
    onChange: THROWS,
    afterRunEnded: (listener) => {
      listeners.push(listener);
    },
  };
  return {
    module: {
      id: "pipelines",
      requires: [],
      core: false,
      setup(host) {
        host.provide(PipelinesKey, implementation);
      },
    },
    runsOfCalls,
    // SAFETY: the performance queries read only the fields of `FakeRunDetail`.
    setRun: (run) => known.set(run.id, run as unknown as PipelineRun),
    setRuns: (workspaceId, fakes) => {
      if (fakes instanceof Error) {
        runs.set(workspaceId, fakes);
        return;
      }
      // SAFETY: the usage module reads only these turn fields from `runsOf`.
      const full = fakes.map((run) => ({
        id: run.id,
        workspaceId,
        turns: run.turns.map((turn) => ({ ...turn, runId: run.id })),
      })) as unknown as PipelineRun[];
      runs.set(workspaceId, full);
    },
    end: (fake) => {
      // SAFETY: the usage module reads only the fields set here; the rest of a run is not needed by its listener.
      const run = {
        id: fake.id,
        workspaceId: "ws",
        state: fake.state ?? "passed",
        ...(fake.agentId === undefined ? {} : { workerAgentId: fake.agentId }),
        endedAt: fake.endedAt,
        turns: (fake.turns ?? []).map((turn, index) => ({
          id: `${fake.id}-turn-${index}`,
          stageIndex: turn.stageIndex ?? 0,
          kind: turn.kind,
          ...(turn.verdict
            ? { report: { turn: `${fake.id}-turn-${index}`, summary: "s", verdict: turn.verdict } }
            : {}),
        })),
      } as unknown as PipelineRun;
      for (const listener of listeners) listener(run);
    },
  };
}
