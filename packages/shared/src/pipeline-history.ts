import type { PipelineRun, PipelineTurn } from "./pipelines.js";

function history(passes: PipelineRun[]) {
  const root = passes[0] as PipelineRun;
  const current = passes.at(-1) as PipelineRun;
  const revisions = passes.length - 1;
  const awaiting =
    current.state === "changes_requested" && !current.decision && current.stoppedAt === undefined;
  const title = root.name ?? root.pipelineId;
  const open = new Map<string, { run: PipelineRun; turn: PipelineTurn }>();
  for (const run of passes) {
    if (run.decision || run.state === "passed") {
      open.clear();
      continue;
    }
    for (const turn of run.turns) {
      const report = turn.report;
      if (turn.kind !== "review" || turn.error || !report?.verdict) continue;
      if (report.verdict === "revise" || report.findings?.some((f) => f.severity === "blocking"))
        open.set(turn.stage, { run, turn });
      else open.delete(turn.stage);
    }
  }
  const outstanding = [...open.values()].flatMap(({ run, turn }) =>
    (turn.report?.findings ?? []).map((finding, index) => ({ finding, run, turn, index })),
  );
  return { root, current, passes, revisions, awaiting, title, outstanding };
}
export type PipelineHistory = ReturnType<typeof history>;

/** Follow only explicit links. Incomplete feeds and legacy records remain separate. */
export function pipelineHistories(runs: readonly PipelineRun[]) {
  const byId = new Map(runs.map((run) => [run.id, run]));
  const seen = new Set<string>();
  const result: PipelineHistory[] = [];
  const parents = new Set(
    runs.flatMap((run) => (run.rootId && run.previousRunId ? [run.previousRunId] : [])),
  );
  for (const run of runs.toSorted(
    (a, b) => Number(parents.has(a.id)) - Number(parents.has(b.id)),
  )) {
    if (seen.has(run.id)) continue;
    const chain = [run];
    let child = run;
    while (run.rootId && child.previousRunId) {
      const parent = byId.get(child.previousRunId);
      if (
        !parent ||
        parent.workspaceId !== run.workspaceId ||
        parent.rootId !== run.rootId ||
        seen.has(parent.id) ||
        chain.includes(parent)
      )
        break;
      chain.push(parent);
      child = parent;
    }
    const passes = child.id === run.rootId ? chain.reverse() : [run];
    for (const pass of passes) seen.add(pass.id);
    result.push(history(passes));
  }
  return result;
}

export function pipelineElapsed({ root, current, awaiting }: PipelineHistory, now: number) {
  const end = awaiting
    ? now
    : (current.stoppedAt ?? current.decision?.at ?? current.endedAt ?? now);
  const seconds = Math.max(0, Math.round((end - root.createdAt) / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
