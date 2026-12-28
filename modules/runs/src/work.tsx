import { workspaceDestinationHref } from "@pi-spore/mod-workspaces/web";
import {
  type Lane,
  type PipelineHistory,
  type PipelineRun,
  type PipelineTurn,
  pipelineElapsed,
  pipelineHistories,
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
import { type ReactNode, useEffect, useState } from "react";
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

function stages(
  run: PipelineRun,
  links: Destinations,
  inspect: (id: string) => void,
  revision = 0,
): Step[] {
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
                {turn.kind} · Round {revision + turn.round} · {turnStatus(run, turn)}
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
              {gate.stage} · Round {revision + gate.round} ·{" "}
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

function ReviewHistory({ group, links }: { group: PipelineHistory; links: Destinations }) {
  const [now, setNow] = useState(Date.now);
  const live = active(group.current) || group.awaiting;
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, [live]);
  return (
    <div className="mb-3 text-xs text-muted [overflow-wrap:anywhere]">
      <div>
        {pipelineElapsed(group, now)} elapsed · {group.revisions}{" "}
        {group.revisions === 1 ? "revision" : "revisions"}
      </div>
      {!!group.revisions && (
        <div className="mt-2 font-medium text-fg">
          Correction {group.revisions} · {group.current.name ?? group.current.pipelineId}
        </div>
      )}
      {group.awaiting && <div className="mt-1 text-warn">Awaiting owner decision</div>}
      {!!group.outstanding.length && (
        <div className="mt-3 font-medium text-fg">Outstanding findings</div>
      )}
      {group.outstanding.map(({ finding, turn, index, run }) => (
        <a
          key={`${turn.id}:${index}`}
          className={detail}
          href={links.pipeline(run, { turnId: turn.id, finding: index + 1 })}
        >
          <span className={finding.severity === "blocking" ? "text-fail" : "text-warn"}>
            {finding.severity}
          </span>
          {finding.title}
        </a>
      ))}
      {(group.revisions > 0 || group.current.turns.some((t) => t.report?.verdict)) && (
        <details className="group mt-1">
          <summary className={row}>
            <History className="size-4" />
            Review history {chevron}
          </summary>
          {group.passes.map((pass, index) => (
            <div key={pass.id} className="border-l border-line pl-3">
              <a className={detail} href={links.pipeline(pass)}>
                Round {index + 1} · {pipelineStatus(pass)} <ArrowUpRight className="size-3" />
              </a>
              {pass.turns
                .filter((turn) => turn.report?.verdict)
                .map((turn) => (
                  <a
                    key={turn.id}
                    className={detail}
                    href={links.pipeline(pass, { turnId: turn.id })}
                  >
                    {turn.stage} · {turnStatus(pass, turn)} · {turn.report?.findings?.length ?? 0}{" "}
                    findings
                  </a>
                ))}
            </div>
          ))}
        </details>
      )}
    </div>
  );
}

function phase(
  lane: Lane,
  pipeline: PipelineRun | undefined,
  links: Destinations,
  group?: PipelineHistory,
): Step {
  const status = laneStatus(lane);
  const stage = pipeline && active(pipeline) && pipeline.stages[pipeline.stageIndex];
  return {
    id: lane.id,
    name: lane.name,
    status,
    current: ["approval", "running", "starting", "merging", "failed", "changes_requested"].includes(
      lane.state,
    ),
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
        {group && <ReviewHistory group={group} links={links} />}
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
  const groupFor = (pass?: PipelineRun) =>
    pass &&
    pipelineHistories(pipelines.get(pass.workspaceId)?.current ?? [pass]).find(
      (item) => item.current.id === pass.id,
    );
  const group = groupFor(pipeline);
  const lanes = run?.lanes.toSorted((a, b) => a.wave - b.wave) ?? [];
  const status = run
    ? coordinatorStatus(run)
    : pipeline
      ? group?.revisions && pipelineStatus(pipeline) === "Running"
        ? "Revising"
        : pipelineStatus(pipeline)
      : lane
        ? laneStatus(lane)
        : `Workspace ${workspace.state}`;
  const steps = pipeline
    ? stages(pipeline, links, inspect, group?.revisions)
    : lanes.map((item) => {
        const pass = lanePipeline(item, pipelines);
        return phase(item, pass, links, groupFor(pass));
      });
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
        {group?.root.name ?? workspace.name}
      </h2>
      <p className="my-2 text-muted">
        {run
          ? `Coordinator · ${run.line}`
          : lane
            ? `Lane · Wave ${lane.wave} · ${laneStatus(lane)}`
            : group?.root.name
              ? workspace.name
              : workspace.line}
      </p>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
        <span className={cn("flex min-w-0 items-center gap-2 font-medium", color(status))}>
          <span className="size-1.5 rounded-full bg-current ring-4 ring-current/10" />
          {status}
          {current && ` · ${current.name}`}
        </span>
        {context && (
          <span>
            {pipeline?.endedAt !== undefined && !group?.awaiting ? "Finished" : "Started"}{" "}
            {new Date(
              "run" in context
                ? context.run.createdAt
                : (!group?.awaiting && context.endedAt) ||
                    group?.root.createdAt ||
                    context.createdAt,
            ).toLocaleDateString()}
          </span>
        )}
      </div>
      {group && <ReviewHistory group={group} links={links} />}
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
