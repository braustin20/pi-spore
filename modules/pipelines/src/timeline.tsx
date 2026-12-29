import { type WorkspaceTarget, workspaceDestinationHref } from "@pi-spore/mod-workspaces/web";
import { type PipelineRun, type PipelineTurn, stageGroups, stripAnsi } from "@pi-spore/shared";
import { Chip, CollapsibleSection, Notice, Spinner } from "@pi-spore/ui";
import {
  Check,
  ChevronRight,
  Circle,
  Hourglass,
  Pause,
  Square,
  TriangleAlert,
  X,
} from "lucide-react";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { GateLog, runMessage } from "./gate-log.js";
import { FindingItems, routeText, SEVERITIES, TestList } from "./turns.js";

type StepState =
  | "done"
  | "running"
  | "paused"
  | "blocked"
  | "waiting"
  | "waiting for the fix"
  | "changes requested"
  | "failed"
  | "stopped"
  | "not started";

const STEP_ICONS: Record<StepState, ReactNode> = {
  done: <Check aria-hidden="true" className="size-3.5 text-ok" />,
  running: <Spinner />,
  // Muted: the user paused the run on purpose.
  paused: <Pause aria-hidden="true" className="size-3.5 text-muted" />,
  blocked: <TriangleAlert aria-hidden="true" className="size-3.5 text-warn" />,
  waiting: <Hourglass aria-hidden="true" className="size-3.5 text-warn" />,
  // Muted, not warn: the user has nothing to do while the worker fixes.
  "waiting for the fix": <Hourglass aria-hidden="true" className="size-3.5 text-muted" />,
  "changes requested": <TriangleAlert aria-hidden="true" className="size-3.5 text-warn" />,
  failed: <X aria-hidden="true" className="size-3.5 text-fail" />,
  stopped: <Square aria-hidden="true" className="size-3.5 text-muted" />,
  "not started": <Circle aria-hidden="true" className="size-3.5 text-muted" />,
};

/** The position of the group that holds a stage: members of one group share it. */
const groupAt = (groups: number[][], index: number) =>
  groups.findIndex((group) => group.includes(index));

/** A worker turn inside a review group: a fix, or the polish after approved reviews. */
const fixLike = (turn: PipelineTurn) => turn.kind === "fix" || turn.kind === "polish";

/** The stage a turn's work belongs to: a fix or polish turn carries the review stage's index, but its work
 * is the worker's. */
function stageOf(run: PipelineRun, turn: PipelineTurn): number {
  const workerStage = run.stages.findIndex((stage) => stage.role === "worker");
  return fixLike(turn) && workerStage >= 0 ? workerStage : turn.stageIndex;
}

/** The fix or polish turn that runs now, if any. A blocked or waiting run keeps its own look. */
const runningFix = (run: PipelineRun) =>
  run.state === "running" && !run.blocked
    ? run.turns.find((turn) => fixLike(turn) && isRunning(run, turn))
    : undefined;

function stepState(run: PipelineRun, index: number): StepState {
  if (run.state === "passed") return "done";
  // A group runs as one stage, and `run.stageIndex` is its first member, so compare groups.
  const groups = stageGroups(run.stages);
  const current = groupAt(groups, run.stageIndex);
  const own = groupAt(groups, index);
  // During a fix the worker runs, and the reviewers of the current group wait for it.
  const fix = runningFix(run);
  if (fix && index === stageOf(run, fix)) return run.paused ? "paused" : "running";
  if (fix && own === current) return "waiting for the fix";
  if (
    run.state === "changes_requested" &&
    run.turns.some(
      (turn) =>
        turn.stageIndex === index &&
        !turn.error &&
        (turn.report?.verdict === "revise" ||
          turn.report?.findings?.some((f) => f.severity === "blocking")),
    )
  )
    return "changes requested";
  if (own < current) return "done";
  if (own > current) return "not started";
  // A member that reported while the rest of its group still works is done. A stage alone keeps today's state.
  const live = run.turns.filter(
    (turn) => turn.stageIndex === index && turn.kind === "review" && !turn.error,
  );
  const reported = live.length > 0 && live.every((turn) => turn.reportedAt !== undefined);
  if ((groups[own]?.length ?? 0) > 1 && reported) {
    if (isActive(run)) return "done";
    if (run.state === "failed" && run.gateRuns.some((gate) => gate.state === "failed")) {
      const latest = live.at(-1)?.report;
      if (latest?.verdict === "approve" && !latest.findings?.some((f) => f.severity === "blocking"))
        return "done";
    }
  }
  if (run.state === "changes_requested")
    return reported ||
      run.gateRuns.some((g) => g.stage === run.stages[index]?.name && g.state === "passed")
      ? "done"
      : "waiting";
  if (run.state === "failed" || run.recheck?.stage === run.stages[index]?.name) return "failed";
  if (run.state === "stopped") return "stopped";
  if (run.blocked) return "blocked";
  if (run.paused) return "paused";
  return run.state === "waiting_user" ? "waiting" : "running";
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** The extra words on a step: how many review rounds ran, or how many fixes the worker made and whether it polished. */
function stepCount(run: PipelineRun, index: number): string | undefined {
  const stage = run.stages[index];
  if (stage?.role === "worker") {
    // Fix turns carry the review stage's index, so they are counted by kind. A running fix is not done yet.
    const reported = (kind: PipelineTurn["kind"]) =>
      run.turns.filter((turn) => turn.kind === kind && turn.reportedAt !== undefined).length;
    const fixes = reported("fix");
    const running = runningFix(run);
    if (running?.kind === "fix") return fixes === 0 ? "fixing" : `fix ${fixes + 1}`;
    const polish = running ? "polishing" : reported("polish") > 0 ? "polished" : undefined;
    const parts = [fixes > 0 ? plural(fixes, "fix", "fixes") : undefined, polish].filter(Boolean);
    return parts.length > 0 ? parts.join(" · ") : undefined;
  }
  const rounds = Math.max(
    0,
    ...run.turns
      .filter((turn) => turn.stageIndex === index && turn.kind === "review")
      .map((turn) => turn.round),
  );
  return rounds >= 2 ? `${rounds} rounds` : undefined;
}

/** One step per group, with arrows between them. A parallel group's members sit side by side in one box. */
export function StepBar({
  run,
  onStep,
}: {
  run: PipelineRun;
  onStep: (stageIndex: number) => void;
}) {
  const step = (index: number, shape: string) => {
    // SAFETY: a group lists indexes of the run's own stages.
    const stage = run.stages[index] as PipelineRun["stages"][number];
    const state = stepState(run, index);
    const count = stepCount(run, index);
    return (
      <button
        key={stage.name}
        type="button"
        aria-label={`${stage.name}: ${state}`}
        onClick={() => onStep(index)}
        className={`flex cursor-pointer items-center gap-1.5 ${shape} px-2 py-1 text-xs hover:bg-raised max-md:min-h-11 max-md:min-w-11`}
      >
        {STEP_ICONS[state]}
        {count ? `${stage.name} · ${count}` : stage.name}
      </button>
    );
  };
  return (
    <div className="flex flex-wrap items-center gap-1">
      {stageGroups(run.stages).map((group, position) => (
        <Fragment key={group[0]}>
          {position > 0 && <ChevronRight aria-hidden="true" className="size-3.5 text-muted" />}
          {group.length === 1 ? (
            step(group[0] as number, "rounded-md border border-line")
          ) : (
            // biome-ignore lint/a11y/useSemanticElements: a fieldset's border and min-width stop the wrap on a phone
            <div
              role="group"
              aria-label={`parallel: ${group.map((index) => run.stages[index]?.name).join(", ")}`}
              className="flex flex-wrap items-center gap-1 rounded-md border border-line p-0.5"
            >
              {group.map((index) => step(index, "rounded"))}
            </div>
          )}
        </Fragment>
      ))}
    </div>
  );
}

type Entry =
  | { key: string; stageIndex: number; turn: PipelineTurn }
  | { key: string; stageIndex: number; gates: readonly string[] };

type TargetResolution =
  | { key?: string; finding?: number }
  | { unavailable: string; containing: WorkspaceTarget };

/** Resolve a route target against this execution, never against another run or turn. */
function resolveTarget(run: PipelineRun, target: WorkspaceTarget): TargetResolution {
  const containing = { runId: run.id };
  if (target.invalid) {
    return { unavailable: "The requested pipeline detail is not available.", containing };
  }
  if (target.turnId !== undefined) {
    if (target.gate !== undefined || target.round !== undefined) {
      return { unavailable: "The requested pipeline detail is not available.", containing };
    }
    const turn = run.turns.find((candidate) => candidate.id === target.turnId);
    if (!turn) {
      return {
        unavailable: "The requested pipeline turn is not available in this run.",
        containing,
      };
    }
    const turnTarget = { runId: run.id, turnId: turn.id };
    if (target.finding !== undefined) {
      const count = turn.report?.findings?.length ?? 0;
      if (target.finding > count) {
        return {
          unavailable: "The requested finding is not available in this turn.",
          containing: turnTarget,
        };
      }
      // Findings have no independent id; their containing turn is the honest destination.
      return { key: turn.id, finding: target.finding };
    }
    return { key: turn.id };
  }
  if (target.finding !== undefined || (target.round !== undefined && target.gate === undefined)) {
    return { unavailable: "The requested pipeline detail is not available.", containing };
  }
  if (target.gate !== undefined) {
    const stageIndex = run.stages.findIndex(
      (stage) => stage.name === target.gate && stage.gates !== undefined,
    );
    const started = entriesOf(run).some(
      (entry) => !("turn" in entry) && entry.stageIndex === stageIndex,
    );
    const latestRound = run.gateRuns.findLast((gate) => gate.stage === target.gate)?.round;
    const round = target.round === undefined || target.round === latestRound;
    if (stageIndex < 0 || !started || !round) {
      return { unavailable: "The requested gate output is not available in this run.", containing };
    }
    return { key: `gates-${stageIndex}` };
  }
  return {};
}

/** All turns by time, with a Gates entry where each started gate stage comes in the run. */
function entriesOf(run: PipelineRun): Entry[] {
  // A gate member starts with its group, and `run.stageIndex` is the group's first stage.
  const groups = stageGroups(run.stages);
  const started = (index: number) =>
    run.state === "passed" || groupAt(groups, index) <= groupAt(groups, run.stageIndex);
  const pending = run.stages.flatMap((stage, index) =>
    stage.gates && started(index) ? [{ index, gates: stage.gates }] : [],
  );
  const entries: Entry[] = [];
  const flush = (before: number) => {
    while (pending[0] && pending[0].index < before) {
      const { index, gates } = pending.shift() as (typeof pending)[number];
      entries.push({ key: `gates-${index}`, stageIndex: index, gates });
    }
  };
  // `toSorted` is stable and leaves the run's own array alone.
  for (const turn of run.turns.toSorted((a, b) => a.createdAt - b.createdAt)) {
    flush(turn.stageIndex);
    entries.push({ key: turn.id, stageIndex: stageOf(run, turn), turn });
  }
  flush(Number.POSITIVE_INFINITY);
  return entries;
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
}

export const isActive = (run: PipelineRun) =>
  run.state === "running" || run.state === "waiting_user";

/** A turn of an ended run that never reported is not running any more. */
const isRunning = (run: PipelineRun, turn: PipelineTurn) =>
  isActive(run) && turn.reportedAt === undefined && !turn.error;

const kindLabel = (turn: PipelineTurn) =>
  turn.kind === "task"
    ? turn.round > 1
      ? `Task, round ${turn.round}`
      : "Task"
    : turn.kind === "review"
      ? `Review, round ${turn.round}`
      : `${turn.kind === "polish" ? "Polish" : "Fix"} for ${(turn.fixFor ?? [turn.stage]).join(", ")} round ${turn.round}`;

function Counts({ turn }: { turn: PipelineTurn }) {
  const text = SEVERITIES.flatMap(({ severity }) => {
    const count = (turn.report?.findings ?? []).filter((f) => f.severity === severity).length;
    return count > 0 ? [`${count} ${severity}`] : [];
  }).join(" · ");
  return text ? <span className="text-xs text-muted">{text}</span> : null;
}

function TurnHead({ turn, running, now }: { turn: PipelineTurn; running: boolean; now: number }) {
  const verdict = turn.report?.verdict;
  const duration =
    turn.reportedAt !== undefined
      ? formatDuration(turn.reportedAt - turn.createdAt)
      : running
        ? `running ${formatDuration(now - turn.createdAt)}`
        : undefined;
  return (
    <>
      <span className="text-xs text-muted">{kindLabel(turn)}</span>
      {verdict && (
        <Chip tone={verdict === "approve" ? "ok" : "warn"}>
          {verdict === "approve" ? "Approve" : "Revise"}
        </Chip>
      )}
      <Counts turn={turn} />
      {turn.model && <Chip mono>{turn.model}</Chip>}
      {duration && <span className="text-xs text-muted">{duration}</span>}
      {turn.attempts !== undefined && (
        <span className="text-xs text-muted">attempt {turn.attempts}</span>
      )}
      {turn.error && <Chip tone="fail">Failed</Chip>}
    </>
  );
}

function TurnBody({
  turn,
  workspaceId,
  targetFinding,
}: {
  turn: PipelineTurn;
  workspaceId: string;
  targetFinding?: number | undefined;
}) {
  const { report } = turn;
  const findings = report?.findings ?? [];
  const targetedFinding = targetFinding === undefined ? undefined : findings[targetFinding - 1];
  const minor = findings.filter((finding) => finding.severity === "minor");
  return (
    <div className="mt-1.5 flex flex-col gap-1.5 text-sm max-md:[&_button]:min-h-11">
      {report && <p className="m-0 whitespace-pre-wrap">{report.summary}</p>}
      {SEVERITIES.map(({ severity, title, tone }) => {
        const found = findings.filter((finding) => finding.severity === severity);
        if (severity === "minor" || found.length === 0) return null;
        return (
          <div key={severity}>
            <Chip tone={tone}>
              {title} · {found.length}
            </Chip>
            <FindingItems findings={found} />
          </div>
        );
      })}
      {minor.length > 0 && (
        <CollapsibleSection
          title={`${minor.length} minor`}
          defaultOpen={targetedFinding?.severity === "minor"}
        >
          <FindingItems findings={minor} />
        </CollapsibleSection>
      )}
      {(turn.kind === "polish" || turn.kind === "fix") && report?.responses && (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-xs">
          {report.responses
            .toSorted((a, b) => a.finding - b.finding)
            .map((response) => (
              <li key={response.finding}>
                {response.finding}.{" "}
                {response.status === "fixed" ? "Fixed" : `Declined: ${response.reason}`}
              </li>
            ))}
        </ul>
      )}
      {report?.tests && report.tests.length > 0 && (
        <CollapsibleSection
          title={plural(report.tests.length, "test", "tests")}
          defaultOpen={false}
        >
          <TestList tests={report.tests} />
        </CollapsibleSection>
      )}
      {turn.routing && (
        <CollapsibleSection title="Route" defaultOpen={false}>
          <p className="m-0 text-xs text-muted">{routeText(turn.routing)}</p>
        </CollapsibleSection>
      )}
      {turn.modelNote && <p className="m-0 whitespace-pre-wrap text-muted">{turn.modelNote}</p>}
      {turn.error && <p className="m-0 whitespace-pre-wrap text-muted">{turn.error}</p>}
      {!report && !turn.error && turn.question && (
        <>
          <p className="m-0 text-muted">
            Waiting for an answer from{" "}
            <a
              href={`#/workspaces/${turn.question.askedWorkspaceId}/chats/${turn.question.askedAgentId}`}
              className="text-accent-strong max-md:inline-flex max-md:min-h-11 max-md:items-center"
            >
              {turn.question.askedTitle}
            </a>
            .
          </p>
          <p className="m-0 whitespace-pre-wrap">{turn.question.question}</p>
        </>
      )}
      {!report && !turn.error && !turn.question && (
        <p className="m-0 text-muted">Waiting for the report.</p>
      )}
      <a
        href={`#/workspaces/${workspaceId}/chats/${turn.agentId}`}
        className="flex items-center text-xs text-accent-strong max-md:min-h-11"
      >
        Open chat
      </a>
    </div>
  );
}

function GatesBody({
  run,
  stage,
  state,
  revision,
}: {
  run: PipelineRun;
  stage: string;
  state: StepState;
  revision: number;
}) {
  const rounds = run.gateRuns.filter((item) => item.stage === stage);
  const log = state === "failed" ? runMessage(run).log : undefined;
  return (
    <div className="mt-1.5 flex flex-col gap-1.5 text-sm text-muted">
      {state !== "failed" &&
        (state === "done" ? "The gates passed." : "The gates have not finished.")}
      {rounds.map(({ round, attempts }) =>
        attempts?.map((attempt) => (
          <div key={attempt.runId}>
            Round {round + revision}, gate {attempt.gate + 1}: {attempt.action} ·{" "}
            {attempt.reused ? (
              <a href={`/api/actions/runs/${attempt.runId}/log`} target="_blank" rel="noreferrer">
                Reused {attempt.runId} · {attempt.reused.endedAt - attempt.reused.startedAt} ms ·
                log
              </a>
            ) : attempt.recheck ? (
              "Deliberate recheck"
            ) : attempt.retry ? (
              "Automatic retry"
            ) : (
              "First attempt"
            )}{" "}
            · {attempt.status}
            {attempt.exitCode !== undefined && ` (exit ${attempt.exitCode})`}
            {attempt.retry && attempt.status === "succeeded" && " · Intermittent failure"}
            {attempt.log && <GateLog text={attempt.log} />}
          </div>
        )),
      )}
      {log && !rounds.at(-1)?.attempts?.some((attempt) => attempt.log === log) && (
        <GateLog text={stripAnsi(log)} />
      )}
    </div>
  );
}

/** Every turn of a run in one list by time, numbered from 1. A row opens on click. */
export function Timeline({
  run,
  workspaceId,
  now,
  visible = true,
  revision = 0,
  target,
  chatId,
}: {
  run: PipelineRun;
  workspaceId: string;
  now: number;
  visible?: boolean;
  revision?: number;
  target?: WorkspaceTarget | undefined;
  chatId?: string | undefined;
}) {
  // The user's choices only. A row with no choice follows the default, so new data cannot close a row.
  const [chosen, setChosen] = useState<Record<string, boolean>>({});
  const resolution = target ? resolveTarget(run, target) : undefined;
  const targetKey = resolution && "key" in resolution ? resolution.key : undefined;
  const targetFinding = resolution && "finding" in resolution ? resolution.finding : undefined;
  const targetRow = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (targetKey !== undefined) targetRow.current?.scrollIntoView?.({ block: "nearest" });
  }, [targetKey]);
  if (!visible) return null;
  if (resolution && "unavailable" in resolution) {
    const destination = workspaceDestinationHref({
      workspaceId,
      tab: "pipeline",
      chatId,
      ...resolution.containing,
    });
    return (
      <div className="flex flex-col gap-2 p-4">
        <Notice tone="warn">{resolution.unavailable}</Notice>
        <a href={destination} className="text-accent-strong">
          {resolution.containing.turnId ? "Open this turn" : "Open this run"}
        </a>
      </div>
    );
  }
  const entries = entriesOf(run);
  const isLive = (entry: Entry) =>
    "turn" in entry
      ? isRunning(run, entry.turn)
      : // A gate member is live while its group runs; `run.stageIndex` is the group's first stage.
        isActive(run) &&
        groupAt(stageGroups(run.stages), entry.stageIndex) ===
          groupAt(stageGroups(run.stages), run.stageIndex);
  const defaultKey = (entries.findLast(isLive) ?? entries.at(-1))?.key;
  const seen = new Set<number>();

  return (
    <ol className="m-0 flex list-none flex-col p-0">
      {entries.map((entry, position) => {
        const first = !seen.has(entry.stageIndex);
        seen.add(entry.stageIndex);
        const open =
          chosen[entry.key] ??
          (targetKey !== undefined ? entry.key === targetKey : entry.key === defaultKey);
        const stageName = run.stages[entry.stageIndex]?.name;
        const gatesState = "gates" in entry ? stepState(run, entry.stageIndex) : undefined;
        return (
          <li
            key={entry.key}
            ref={entry.key === targetKey ? targetRow : undefined}
            id={first ? `step-${run.id}-${entry.stageIndex}` : undefined}
            className="border-t border-line py-2"
          >
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setChosen((before) => ({ ...before, [entry.key]: !open }))}
              className="flex w-full cursor-pointer flex-wrap items-center gap-1.5 text-left max-md:min-h-11"
            >
              <ChevronRight
                aria-hidden="true"
                className={`size-3.5 shrink-0 transition-transform ${open ? "rotate-90" : ""}`}
              />
              <span className="font-mono text-xs text-muted">{position + 1}</span>
              {"turn" in entry ? (
                <>
                  <span className="text-sm font-medium">{stageName ?? entry.turn.stage}</span>
                  <TurnHead
                    turn={{ ...entry.turn, round: entry.turn.round + revision }}
                    running={isLive(entry)}
                    now={now}
                  />
                </>
              ) : (
                <>
                  {gatesState && STEP_ICONS[gatesState]}
                  <span className="text-sm font-medium">Gates: {entry.gates.join(", ")}</span>
                </>
              )}
            </button>
            {/* The open row shows the full summary, so the headline is only for a closed row. */}
            {!open && "turn" in entry && entry.turn.report && (
              <p className="m-0 truncate pl-5 text-xs text-muted">
                {entry.turn.report.summary.split("\n", 1)[0]}
              </p>
            )}
            {open &&
              ("turn" in entry ? (
                <TurnBody
                  turn={entry.turn}
                  workspaceId={workspaceId}
                  targetFinding={entry.key === targetKey ? targetFinding : undefined}
                />
              ) : (
                gatesState &&
                stageName && (
                  <GatesBody run={run} stage={stageName} state={gatesState} revision={revision} />
                )
              ))}
          </li>
        );
      })}
    </ol>
  );
}
