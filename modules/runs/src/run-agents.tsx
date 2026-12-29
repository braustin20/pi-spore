import type { Lane, PipelineRun, PipelineTurn } from "@pi-spore/shared";
import { Chip, type Tone } from "@pi-spore/ui";
import type { Ref } from "react";
import { active, type Pipelines } from "./run-data.js";
import {
  type Context,
  coordinatorStatus,
  currentLane,
  type Destinations,
  laneStatus,
  latestGates,
  outputGate,
  pipelineStatus,
  roleName,
  transcript,
  turnStatus,
} from "./run-view.js";

const tones: Record<string, Tone> = {
  Complete: "ok",
  Approved: "ok",
  Passed: "ok",
  Merged: "ok",
  "PR opened": "ok",
  Blocked: "warn",
  "Launch blocked": "warn",
  Paused: "warn",
  "Waiting for recheck": "fail",
  Starting: "run",
  "Waiting for you": "warn",
  "Waiting for answer": "warn",
  "Changes requested": "warn",
  "Disagreement recorded": "warn",
  Revising: "run",
  Failed: "fail",
  "Gate failed": "fail",
  Running: "run",
  Merging: "run",
};

export const statusTone = (text: string) => tones[text] ?? "neutral";

export function Status({ text }: { text: string }) {
  return (
    <Chip tone={statusTone(text)} className="border-0 bg-raised px-2 py-0.5 font-semibold">
      {text}
    </Chip>
  );
}

export function Jump({ href, label }: { href: string; label: string }) {
  return (
    <a
      href={href}
      className="inline-flex items-center text-[13px] font-semibold text-accent-strong max-md:min-h-11"
    >
      {label} →
    </a>
  );
}

function Agent({
  run,
  turn,
  links,
  lane,
}: {
  run: PipelineRun;
  turn: PipelineTurn;
  links: Destinations;
  lane: Lane | undefined;
}) {
  const { report, question } = turn;
  const status = turnStatus(run, turn);
  const configured =
    turn.role === "worker"
      ? (lane?.model ?? run.stages.find((stage) => stage.role === "worker")?.model)
      : run.stages[turn.stageIndex]?.model;
  const model = turn.model ?? turn.routing?.model ?? configured;
  const detail = report?.summary ?? turn.error ?? question?.question ?? run.blocked;
  return (
    <div className="border-b border-line py-3">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <strong className="font-semibold">{roleName[turn.role]}</strong>
        <Status text={status} />
      </div>
      <div className="text-[13px] text-muted">
        {[
          model,
          turn.kind !== "task" && `Round ${turn.round}`,
          turn.kind === "fix" && "Fix",
          turn.kind === "polish" && "Polish",
        ]
          .filter(Boolean)
          .join(" · ")}
      </div>
      {detail && <p className="my-1 line-clamp-3">{detail}</p>}
      <div className="flex flex-wrap gap-x-3">
        {question ? (
          <Jump
            href={transcript(question.askedWorkspaceId, question.askedAgentId)}
            label={question.askedTitle}
          />
        ) : status === "Blocked" || turn.error ? (
          <Jump href={links.pipeline(run, { turnId: turn.id })} label="Pipeline" />
        ) : (
          <Jump href={transcript(run.workspaceId, turn.agentId)} label="Transcript" />
        )}
        {turn.role === "worker" && report && (
          <Jump href={links.changes(run.workspaceId)} label="Changes" />
        )}
      </div>
    </div>
  );
}

function Pipeline({ run, links, lane }: { run: PipelineRun; links: Destinations; lane?: Lane }) {
  const gates = latestGates(run);
  const output = outputGate(run);
  const turns = new Map(run.turns.map((turn) => [turn.agentId, turn]));
  const status = pipelineStatus(run);
  return (
    <>
      <div
        className={`flex flex-wrap items-center gap-x-2 ${lane ? "text-[13px] text-muted" : "text-[15px] font-semibold"}`}
      >
        <span>
          {run.pipelineId}
          {lane && laneStatus(lane, run) !== status && ` · ${status}`}
          {gates.length > 0 && " ·"}
        </span>
        {gates.map((gate) => (
          <span key={gate.stage}>
            {gates.length > 1 && `${gate.stage}: `}
            {gate.state === "failed" ? (
              <Status text="Gate failed" />
            ) : gate.state === "passed" ? (
              "Gates passed"
            ) : active(run) ? (
              "Gates running"
            ) : (
              "Gates interrupted"
            )}
          </span>
        ))}
        {output ? (
          <Jump href={links.pipeline(run, output)} label="Gate output" />
        ) : (
          status !== "Complete" &&
          !(run.blocked && run.turns.some((turn) => !turn.report && !turn.error)) && (
            <Jump href={links.pipeline(run)} label="Pipeline" />
          )
        )}
        {run.state === "waiting_user" && <Jump href="#/" label="Home" />}
      </div>
      {[...turns.values()].reverse().map((turn) => (
        <Agent key={turn.agentId} run={run} turn={turn} links={links} lane={lane} />
      ))}
    </>
  );
}

const focusGroup = (group: HTMLElement | null) => group?.focus();

function LaneGroup({
  lane,
  pipeline,
  links,
  ref,
}: {
  ref?: Ref<HTMLElement> | undefined;
  lane: Lane;
  pipeline: PipelineRun | undefined;
  links: Destinations;
}) {
  return (
    <section ref={ref} tabIndex={-1} className="mb-5">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-1">
        <strong className="text-[15px] font-semibold">
          {lane.name} · Wave {lane.wave}
        </strong>
        <Status text={laneStatus(lane, pipeline)} />
      </div>
      {lane.state === "approval" && <Jump href="#/" label="Home" />}
      {lane.mergeStep && <div>{lane.mergeStep}</div>}
      {lane.message && <p className="my-1 line-clamp-3">{lane.message.split("\n")[0]}</p>}
      {pipeline ? (
        <Pipeline run={pipeline} links={links} lane={lane} />
      ) : (
        <div className="text-[13px] text-muted">
          {[lane.pipeline, lane.model, lane.blocked].filter(Boolean).join(" · ")}
        </div>
      )}
    </section>
  );
}

export function Agents({
  context,
  pipelines,
  links,
  focusLane,
}: {
  focusLane: string | undefined;
  context: Context;
  pipelines: Pipelines;
  links: Destinations;
}) {
  if (!("run" in context)) return <Pipeline run={context} links={links} />;
  const { run } = context;
  return (
    <>
      {run.lanes
        .toSorted((a, b) => a.wave - b.wave)
        .map((lane) => (
          <LaneGroup
            key={lane.id}
            ref={focusLane === lane.id ? focusGroup : undefined}
            lane={lane}
            pipeline={currentLane(run, lane, pipelines).pipeline}
            links={links}
          />
        ))}
      <div className="flex flex-wrap items-center justify-between gap-1">
        <strong className="font-semibold">Coordinator</strong>
        <Status text={coordinatorStatus(run)} />
      </div>
      <Jump href={transcript(run.workspaceId, run.coordinatorAgentId)} label="Transcript" />
    </>
  );
}
