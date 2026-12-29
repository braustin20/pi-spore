import { type ApiClient, useApi } from "@pi-spore/module-api";
import {
  type Lane,
  PipelineEvent,
  type PipelineRun,
  parse,
  type Run,
  RunEvent,
  type RunQuestion,
} from "@pi-spore/shared";
import { type Dispatch, type SetStateAction, useEffect, useState } from "react";

export function subscribeRuns(api: ApiClient, receive: (runs: Run[]) => void) {
  let listening = true;
  const unsubscribe = api.subscribe("runs:list", (raw) => {
    if (listening) receive(parse(RunEvent, raw, "run event").runs);
  });
  return () => {
    listening = false;
    unsubscribe();
  };
}

export interface RelatedRun {
  run: Run;
  attempts: Map<string, Set<string>>;
  questions: Map<string, RunQuestion>;
}

// Only a lane's explicit execution pointer proves membership. A retry can replace it.
function remember(run: Run, previous?: RelatedRun): RelatedRun {
  const attempts = new Map(previous?.attempts);
  for (const lane of run.lanes) {
    if (lane.workspaceId && lane.pipelineRunId) {
      attempts.set(lane.id, new Set(attempts.get(lane.id)).add(lane.pipelineRunId));
    }
  }
  const questions = new Map(previous?.questions);
  for (const question of run.questions) questions.set(question.id, question);
  return { run, attempts, questions };
}

export function useRelatedRuns(workspaceId: string) {
  const api = useApi();
  const [related, setRelated] = useState<RelatedRun[]>();
  useEffect(() => {
    const known = new Map<string, RelatedRun>();
    return subscribeRuns(api, (runs) => {
      const local = runs.filter(
        (run) =>
          run.workspaceId === workspaceId ||
          run.lanes.some((lane) => lane.workspaceId === workspaceId),
      );
      for (const run of local) known.set(run.id, remember(run, known.get(run.id)));
      setRelated([...known.values()]);
    });
  }, [api, workspaceId]);
  return related;
}

interface Snapshot {
  current: PipelineRun[];
  history: Map<string, PipelineRun>;
}
export type Pipelines = Map<string, Snapshot>;
export const active = (run: PipelineRun) => run.state === "running" || run.state === "waiting_user";

// Keep finished records through incomplete replays, never a previous block, pause or open question.
function reconcile(previous: Snapshot | undefined, incoming: PipelineRun[]): Snapshot {
  const result = new Map(previous?.history);
  for (const run of incoming) {
    const old = result.get(run.id);
    if (!old) {
      result.set(run.id, run);
      continue;
    }
    const latest = !active(old) && active(run) ? old : run;
    const turns = new Map(latest.turns.map((turn) => [turn.id, turn]));
    for (const turn of (latest === run ? old : run).turns) {
      if (turn.report && !turns.get(turn.id)?.report) turns.set(turn.id, turn);
    }
    result.set(run.id, {
      ...latest,
      turns: [...turns.values()].sort(
        (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
      ),
    });
  }
  const order = new Map(incoming.map((run, index) => [run.id, index]));
  const current = [...result.values()]
    .filter((run) => !active(run) || incoming.some((item) => item.id === run.id))
    .sort(
      (a, b) =>
        (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity) || b.createdAt - a.createdAt,
    );
  return { current, history: result };
}

export function PipelineFeed({
  workspaceId,
  update,
}: {
  workspaceId: string;
  update: Dispatch<SetStateAction<Pipelines>>;
}) {
  const api = useApi();
  useEffect(() => {
    let listening = true;
    const unsubscribe = api.subscribe(`pipelines:${workspaceId}`, (raw) => {
      if (!listening) return;
      const snapshot = parse(PipelineEvent, raw, "pipeline event");
      update((before) =>
        new Map(before).set(workspaceId, reconcile(before.get(workspaceId), snapshot.runs)),
      );
    });
    return () => {
      listening = false;
      unsubscribe();
    };
  }, [api, workspaceId, update]);
  return null;
}

export function lanePipeline(lane: Lane, pipelines: Pipelines) {
  return lane.workspaceId
    ? pipelines.get(lane.workspaceId)?.current.find((run) => run.id === lane.pipelineRunId)
    : undefined;
}
