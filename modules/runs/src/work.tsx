import { workspaceDestinationHref } from "@pi-spore/mod-workspaces/web";
import {
  type Lane,
  type PipelineRun,
  type PipelineTurn,
  stageGroups,
  type Workspace,
} from "@pi-spore/shared";
import { AgentSpore, cn, openPane, switchPane, usePane, usePhone } from "@pi-spore/ui";
import {
  ArrowUpRight,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleX,
  History,
  Layers,
  Network,
  PanelsTopLeft,
  Workflow,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { statusTone } from "./run-agents.js";
import { active, lanePipeline, type Pipelines } from "./run-data.js";
import {
  type Context,
  coordinatorStatus,
  type Destinations,
  laneStatus,
  latestGates,
  pipelineStatus,
  roleName,
  turnStatus,
} from "./run-view.js";

const row =
  "flex min-h-9 cursor-pointer items-center gap-2.5 text-fg no-underline hover:text-accent-strong max-md:min-h-11";
const detail =
  "flex min-h-7 items-center gap-2 text-accent-strong no-underline hover:underline max-md:min-h-11";
const divider = "border-t border-line py-4";
const chevron = (
  <ChevronRight
    aria-hidden="true"
    className="ml-auto size-3.5 shrink-0 text-muted group-open:rotate-90"
  />
);

function color(status: string) {
  switch (statusTone(status)) {
    case "fail":
      return "text-fail";
    case "ok":
      return "text-ok";
    case "warn":
      return "text-warn";
    case "run":
      return "text-accent-strong";
    default:
      return "text-muted";
  }
}

interface Step {
  id: string;
  name: string;
  status: string;
  current: boolean;
  body: ReactNode;
}

function StepRow({ step }: { step: Step }) {
  const { name, current, status, body } = step;

  const tone = statusTone(status);
  const Icon =
    tone === "ok" ? CircleCheck : tone === "fail" ? CircleX : current ? CircleDot : CircleDashed;
  return (
    <details className="group" open={current}>
      <summary className={row}>
        <Icon aria-hidden="true" className={cn("size-4 shrink-0", color(status))} />
        <span className={cn("min-w-0 flex-1", status === "Not started" && "text-muted")}>
          {name}
        </span>
        <span
          className={cn(
            "ml-auto text-xs",
            status === "Not started" || status === "Complete" ? "sr-only" : color(status),
          )}
        >
          {status}
        </span>
        <ChevronRight
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted group-open:rotate-90"
        />
      </summary>
      <div className="mb-2 ml-[7px] border-l border-line pl-4 text-xs leading-5 text-muted max-md:text-[13px]">
        {body}
      </div>
    </details>
  );
}

function turns(run: PipelineRun) {
  return [...new Map(run.turns.map((turn) => [turn.agentId, turn])).values()];
}

function stages(run: PipelineRun, links: Destinations, inspect: (id: string) => void): Step[] {
  const latest = latestGates(run);
  return stageGroups(run.stages).map((indices) => {
    const current = run.state !== "passed" && indices.includes(run.stageIndex);
    const done = run.state === "passed" || indices.every((index) => index < run.stageIndex);
    const status = done ? "Complete" : current ? pipelineStatus(run) : "Not started";
    const names = indices.map((index) => run.stages[index]?.name);
    const members = run.turns.filter((turn) => indices.includes(turn.stageIndex));
    const gates = latest.filter((gate) => names.includes(gate.stage));
    return {
      id: names.join(":"),
      name: names.join(" + "),
      current,
      status,
      body: (
        <>
          {current && (
            <div className="line-clamp-3">{run.blocked ?? run.message?.split("\n")[0]}</div>
          )}
          {members.map((turn) => (
            <div key={turn.id}>
              <span>
                {turn.kind} · Round {turn.round} · {turnStatus(run, turn)}
              </span>
              <div className="line-clamp-3">
                {turn.question?.question ?? turn.error ?? turn.report?.summary}
              </div>
              <button type="button" className={detail} onClick={() => inspect(turn.agentId)}>
                View {roleName[turn.role].toLowerCase()} <ArrowUpRight className="size-3" />
              </button>
            </div>
          ))}
          {gates.map((gate) => (
            <a
              className={detail}
              key={gate.stage}
              href={links.pipeline(run, { gate: gate.stage, round: gate.round })}
            >
              {gate.stage} · Round {gate.round} ·{" "}
              {gate.state === "running" && !active(run) ? "interrupted" : gate.state}
            </a>
          ))}
          {!members.length && !gates.length && <span>{status}</span>}
          {current && (
            <a className={detail} href={links.pipeline(run)}>
              Pipeline details <ArrowUpRight className="size-3" />
            </a>
          )}
        </>
      ),
    };
  });
}

function phase(lane: Lane, pipeline: PipelineRun | undefined, links: Destinations): Step {
  const status = laneStatus(lane);
  const stage = pipeline && active(pipeline) && pipeline.stages[pipeline.stageIndex];
  return {
    id: lane.id,
    name: lane.name,
    status,
    current: ["approval", "running", "starting", "merging", "failed"].includes(lane.state),
    body: (
      <>
        Wave {lane.wave} · {lane.pipeline}
        <div className="line-clamp-3">{lane.mergeStep ?? lane.blocked ?? lane.message}</div>
        {pipeline && (
          <a className={detail} href={links.pipeline(pipeline)}>
            Pipeline · {pipelineStatus(pipeline)}
            {stage && ` · ${stage.name}`} <ArrowUpRight className="size-3" />
          </a>
        )}
        {lane.workspaceId && (
          <a className={detail} href={`#/workspaces/${encodeURIComponent(lane.workspaceId)}`}>
            View lane <ArrowUpRight className="size-3" />
          </a>
        )}
        {lane.state === "approval" && (
          <a className={detail} href="#/">
            Review on Home
          </a>
        )}
      </>
    ),
  };
}

export function Work({
  workspace,
  context,
  pipelines,
  links,
  chatId,
  lane,
  graph,
  history,
}: {
  workspace: Workspace;
  context: Context | undefined;
  pipelines: Pipelines;
  links: Destinations;
  chatId: string | undefined;
  lane: Lane | undefined;
  graph: boolean;
  history: (inspect: (id: string) => void) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const pane = usePane();
  const phone = usePhone();
  const inspect = (id: string) =>
    (phone || pane?.startsWith("inspect:") ? switchPane : openPane)(`inspect:${id}`);
  const href = (tab: string) =>
    workspaceDestinationHref({ workspaceId: workspace.id, chatId, tab });
  const run = context && "run" in context ? context.run : undefined;
  const pipeline = context && !("run" in context) ? context : undefined;
  const lanes = run?.lanes.toSorted((a, b) => a.wave - b.wave) ?? [];
  const status = run
    ? coordinatorStatus(run)
    : pipeline
      ? pipelineStatus(pipeline)
      : lane
        ? laneStatus(lane)
        : `Workspace ${workspace.state}`;
  const steps = pipeline
    ? stages(pipeline, links, inspect)
    : lanes.map((item) => phase(item, lanePipeline(item, pipelines), links));
  const current = pipeline && active(pipeline) && steps.find((step) => step.current);
  const count = run
    ? lanes.filter((item) => item.state === "merged").length
    : steps.filter((step) => step.status === "Complete").length;
  const team = (execution: PipelineRun, item: PipelineTurn, owner?: Lane) => (
    <button
      key={item.agentId}
      type="button"
      onClick={() => inspect(item.agentId)}
      aria-pressed={pane === `inspect:${item.agentId}`}
      className="flex min-h-[54px] w-full cursor-pointer items-center gap-2.5 rounded-lg px-1 text-left hover:bg-raised aria-pressed:bg-accent-strong/15"
    >
      <AgentSpore
        projectId={workspace.projectId}
        kind="lane"
        id={item.agentId}
        className="size-8 shrink-0"
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline justify-between gap-2 font-medium">
          {roleName[item.role]}
          <span
            className="max-w-1/2 truncate text-[11px] font-normal text-muted"
            title={item.model ?? item.routing?.model}
          >
            {item.model ?? item.routing?.model}
          </span>
        </span>
        <span className="text-xs text-muted">
          {owner && `${owner.name} · `}
          {item.stage} · {turnStatus(execution, item)}
        </span>
      </span>
    </button>
  );
  return (
    <div className="min-h-0 overflow-y-auto px-[22px] py-5 text-[13px] [scrollbar-width:thin] max-md:px-[18px] max-[22rem]:px-[14px]">
      <h2 className="m-0 line-clamp-3 text-[17px] font-semibold" title={workspace.name}>
        {workspace.name}
      </h2>
      <p className="my-2 text-muted">
        {run
          ? `Coordinator · ${run.line}`
          : lane
            ? `Lane · Wave ${lane.wave} · ${laneStatus(lane)}`
            : (pipeline?.name ?? workspace.line)}
      </p>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
        <span className={cn("flex min-w-0 items-center gap-2 font-medium", color(status))}>
          <span className="size-1.5 rounded-full bg-current ring-4 ring-current/10" />
          {status}
          {current && ` · ${current.name}`}
        </span>
        {context && (
          <span>
            {pipeline?.endedAt !== undefined ? "Finished" : "Started"}{" "}
            {new Date(
              "run" in context ? context.run.createdAt : (context.endedAt ?? context.createdAt),
            ).toLocaleDateString()}
          </span>
        )}
      </div>
      {pipeline?.state === "waiting_user" && (
        <a className={detail} href="#/">
          Review on Home
        </a>
      )}
      <div className={divider}>
        <div className="flex items-center justify-between gap-2">
          <strong className="text-sm font-semibold">{run ? "Phases" : "Progress"}</strong>
          {!!steps.length && (
            <span className="text-xs text-muted">
              {run
                ? `${count} of ${steps.length} merged`
                : count === steps.length
                  ? "All complete"
                  : `Step ${count + 1} of ${steps.length}`}
            </span>
          )}
        </div>
        <div className="my-3 flex gap-1" aria-hidden="true">
          {steps.map((step) => (
            <span
              key={step.id}
              className={cn(
                "h-1 min-w-0 flex-1 rounded-full",
                color(step.status),
                statusTone(step.status) === "neutral" ? "bg-line" : "bg-current",
              )}
            />
          ))}
        </div>
        {steps.map((step) => (
          <StepRow key={`${run?.id ?? pipeline?.id}:${step.id}`} step={step} />
        ))}
        {!steps.length && (
          <p className="text-muted">
            {run
              ? "No lanes yet."
              : lane
                ? "No current lane pipeline available."
                : "No pipeline runs yet."}
          </p>
        )}
      </div>
      {context && (
        <div className={divider}>
          <div className="mb-2 flex items-center justify-between">
            <strong className="text-sm font-semibold">Team</strong>
            {graph && (
              <a
                className="flex items-center gap-2 text-xs text-muted no-underline max-md:min-h-11"
                href={`#/workspaces/in/${encodeURIComponent(workspace.projectId)}?view=graph`}
              >
                <Network className="size-3.5" />
                Graph
              </a>
            )}
          </div>
          {!lane && (
            <div className="flex min-h-[54px] items-center gap-2.5 px-1">
              <AgentSpore
                projectId={workspace.projectId}
                kind={run ? "coordinator" : "workspace"}
                id={workspace.id}
                className="size-8 shrink-0"
              />
              <div>
                <span className="font-medium">{run ? "Coordinator" : "Orchestrator"}</span>
                <div className="text-xs text-muted">
                  {run ? "Run" : "Pipeline"} · {status}
                </div>
              </div>
            </div>
          )}
          {pipeline && turns(pipeline).map((turn) => team(pipeline, turn))}
          {lanes.map((item) => {
            const execution = lanePipeline(item, pipelines);
            return execution && turns(execution).map((turn) => team(execution, turn, item));
          })}
        </div>
      )}
      <div className={divider}>
        {context && (
          <details className="group" onToggle={(event) => setExpanded(event.currentTarget.open)}>
            <summary className={row}>
              <History className="size-4 text-muted" />
              Activity history {chevron}
            </summary>
            {expanded && <div className="flex max-h-96 flex-col">{history(inspect)}</div>}
          </details>
        )}
        <a className={row} href={href("artifacts")}>
          <Layers className="size-4 text-muted" />
          Artifacts{chevron}
        </a>
        <a className={row} href={href("details")}>
          <PanelsTopLeft className="size-4 text-muted" />
          Workspace details{chevron}
        </a>
        <a className={row} href={href(run ? "run" : "pipeline")}>
          <Workflow className="size-4 text-muted" />
          {run ? "Run" : "Pipeline"}
          {chevron}
        </a>
      </div>
    </div>
  );
}
