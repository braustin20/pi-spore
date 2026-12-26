import type { Workspace } from "@pi-spore/shared";
import { Spinner, Tabs, TabsContent, TabsList, TabsTrigger } from "@pi-spore/ui";
import { ChevronDown } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { Agents, Jump, Status, statusTone } from "./run-agents.js";
import { active, PipelineFeed, type Pipelines, useRelatedRuns } from "./run-data.js";
import {
  type ActivityEntry,
  activity,
  type Context,
  destinations,
  graphInput,
  overview,
} from "./run-view.js";
import type { RunGraphView } from "./web-contract.js";
import { Work } from "./work.js";

function Activity({
  events,
  inspect,
}: {
  events: ActivityEntry[];
  inspect?: (id: string) => void;
}) {
  const list = useRef<HTMLOListElement>(null);
  const anchor = useRef<{ row: Element; offset: number } | null>(null);
  const remember = () => {
    const box = list.current;
    if (!box) return;
    const top = box.getBoundingClientRect().top;
    const row =
      box.scrollTop + box.clientHeight < box.scrollHeight - 1 &&
      Array.from(box.children).find((child) => child.getBoundingClientRect().bottom > top);
    anchor.current = row ? { row, offset: row.getBoundingClientRect().top - top } : null;
  };
  useLayoutEffect(() => {
    const box = list.current;
    if (!box) return;
    const point = anchor.current;
    if (!point) box.scrollTop = box.scrollHeight;
    else if (box.contains(point.row)) {
      box.scrollTop +=
        point.row.getBoundingClientRect().top - box.getBoundingClientRect().top - point.offset;
    }
  });
  return (
    <>
      <p className="m-0 px-4 py-4 text-[13px] text-muted">
        Partial history · Only timed events are shown.
      </p>
      <ol
        ref={list}
        onScroll={remember}
        aria-label="Run activity"
        className="m-0 min-h-0 list-none overflow-y-auto px-4 [overflow-anchor:none]"
      >
        {events.map((event) => {
          const date = new Date(event.time);
          const agentId = event.link?.agentId;
          return (
            <li key={event.key} className="flex">
              <time
                dateTime={date.toISOString()}
                title={date.toLocaleString()}
                className="w-[52px] shrink-0 text-[13px] text-muted tabular-nums"
              >
                {date.toLocaleTimeString(undefined, {
                  hour: "2-digit",
                  minute: "2-digit",
                  hourCycle: "h23",
                })}
              </time>
              <div className="relative min-w-0 flex-1 border-l border-line pb-5 pl-4 [li:last-child>&]:border-transparent">
                <span className="absolute top-[7px] -left-1 size-[7px] rounded-full bg-accent-strong" />
                <div className="font-semibold">{event.title}</div>
                <div className="line-clamp-3 text-muted">{event.detail}</div>
                {inspect && agentId ? (
                  <button
                    type="button"
                    className="text-accent-strong max-md:min-h-11"
                    onClick={() => inspect(agentId)}
                  >
                    View transcript
                  </button>
                ) : (
                  event.link && <Jump {...event.link} />
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </>
  );
}

function choice(context: Context, workspace: Workspace) {
  if ("run" in context) {
    const { run } = context;
    const owner = run.workspaceId === workspace.id;
    return {
      context,
      key: `run:${run.id}`,
      title: owner ? workspace.name : run.line,
      label: `${owner ? "Coordinator run" : "Parent run"} · ${run.id.slice(-6)}`,
    };
  }
  return {
    context,
    key: `pipeline:${context.id}`,
    title: context.name ?? workspace.name,
    label: `Pipeline · ${context.pipelineId} · ${context.id.slice(-6)}`,
  };
}

export function RunPane({
  workspace,
  chatId,
  renderGraph,
  work = false,
}: {
  work?: boolean;
  renderGraph: RunGraphView | undefined;
  workspace: Workspace;
  chatId?: string | undefined;
}) {
  const related = useRelatedRuns(workspace.id);
  const [pipelines, setPipelines] = useState<Pipelines>(() => new Map());
  const [selection, select] = useState<string>();
  const local = pipelines.get(workspace.id)?.current;
  const options = [...(related ?? []), ...(local ?? [])].map((item) => choice(item, workspace));
  const current =
    options.find((option) => option.key === selection) ??
    options.find(
      ({ context }) =>
        "run" in context &&
        (context.run.workspaceId === workspace.id ||
          context.run.lanes.some(
            (lane) => lane.workspaceId === workspace.id && lane.state === "starting",
          )),
    ) ??
    options.find(({ context }) => !("run" in context) && active(context)) ??
    options.find(({ context }) => !("run" in context)) ??
    options[0];
  const lane = work
    ? related?.flatMap(({ run }) => run.lanes).find((item) => item.workspaceId === workspace.id)
    : undefined;
  const context = lane ? local?.find((item) => item.id === lane.pipelineRunId) : current?.context;
  const sources = new Set([workspace.id]);
  if (local && context && "run" in context) {
    for (const lane of context.run.lanes) {
      if (lane.workspaceId && context.attempts.has(lane.id)) sources.add(lane.workspaceId);
    }
  }
  const links = destinations(workspace.id, chatId);
  const summary = !work && context && overview(context, pipelines);
  const [view, setView] = useState<{ tab: string; key?: string; lane?: string }>({
    tab: "Activity",
  });
  const graph =
    !work &&
    current &&
    renderGraph?.(
      graphInput(current.context, pipelines, links, (lane) =>
        setView({ tab: "Agents", key: current.key, lane }),
      ),
      statusTone,
    );
  if (view.tab === "Graph" && (!graph || current?.key !== view.key)) setView({ tab: "Activity" });
  return (
    <div className="flex min-h-0 flex-1 flex-col text-sm [overflow-wrap:anywhere]">
      {[...sources].map((id) => (
        <PipelineFeed key={id} workspaceId={id} update={setPipelines} />
      ))}
      {!related || !local ? (
        <div className="p-4">
          <Spinner />
        </div>
      ) : work ? (
        <Work
          workspace={workspace}
          context={context}
          pipelines={pipelines}
          links={links}
          chatId={chatId}
          lane={lane}
          graph={!!renderGraph}
          history={(inspect) =>
            context && (
              <Activity
                key={current?.key}
                events={activity(context, pipelines, links)}
                inspect={inspect}
              />
            )
          }
        />
      ) : !current || !context || !summary ? (
        <p className="m-0 p-4 text-muted">No runs in this workspace.</p>
      ) : (
        <>
          <div className="max-h-[40%] shrink-0 overflow-y-auto border-b border-line p-4">
            <div className="relative focus-within:outline-2 focus-within:outline-accent-strong">
              <div className="flex items-center justify-between gap-2 text-[13px] text-muted">
                {current.label} <ChevronDown aria-hidden="true" className="size-3 shrink-0" />
              </div>
              <div className="mt-1 flex flex-wrap items-start justify-between gap-1">
                <strong className="min-w-0 flex-1 text-lg font-semibold">{current.title}</strong>
                <Status text={summary.status} />
              </div>
              <select
                aria-label="Run context"
                value={current.key}
                onChange={(event) => select(event.target.value)}
                className="absolute inset-0 size-full cursor-pointer opacity-0"
              >
                {options.map((option) => (
                  <option key={option.key} value={option.key}>
                    {option.label} · {option.title}
                  </option>
                ))}
              </select>
            </div>
            {summary.notes.length > 0 && (
              <div className="mt-1 whitespace-pre-line text-[13px] text-muted">
                {summary.notes.join("\n")}
              </div>
            )}
          </div>
          <Tabs
            value={view.tab}
            onValueChange={(tab) => setView({ tab, key: current.key })}
            className="flex-1"
          >
            <TabsList aria-label="Run view" className="gap-0 px-0">
              {(graph ? ["Activity", "Agents", "Graph"] : ["Activity", "Agents"]).map((view) => (
                <TabsTrigger
                  key={view}
                  value={view}
                  className="h-12 flex-1 font-semibold text-fg data-[state=active]:border-accent-strong data-[state=active]:text-accent-strong"
                >
                  {view}
                </TabsTrigger>
              ))}
            </TabsList>
            <TabsContent value="Activity" className="flex flex-col">
              <Activity key={current.key} events={activity(context, pipelines, links)} />
            </TabsContent>
            <TabsContent key={current.key} value="Agents" className="overflow-y-auto p-4">
              <Agents
                context={context}
                pipelines={pipelines}
                links={links}
                focusLane={view.key === current.key ? view.lane : undefined}
              />
            </TabsContent>
            {graph && (
              <TabsContent value="Graph" className="min-w-0 overflow-y-auto p-4">
                {graph}
              </TabsContent>
            )}
          </Tabs>
        </>
      )}
    </div>
  );
}
