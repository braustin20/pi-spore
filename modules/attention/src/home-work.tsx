import type {
  NavigationLane,
  NavigationProject,
  WorkspaceStatus,
} from "@pi-spore/mod-workspaces/web";
import { useApi } from "@pi-spore/module-api";
import {
  type InboxItem,
  itemHref,
  itemKey,
  type Project,
  type RunningItem,
} from "@pi-spore/shared";
import { AgentSpore, Button, cn, Notice, StatusIcon, statusText, usePhone } from "@pi-spore/ui";
import { ChevronRight, CircleCheck } from "lucide-react";
import { useState } from "react";

export function validTimestamp(at: number): boolean {
  return Number.isFinite(at) && at > 0;
}

export function ago(at: number, now: number, compact = false): string {
  if (!validTimestamp(at)) return "";
  const seconds = Math.max(0, Math.round((now - at) / 1_000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return compact ? `${minutes}m` : `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return compact ? `${hours}h` : `${hours} h ago`;
  if (compact) return `${Math.floor(hours / 24)}d`;
  return new Date(at).toLocaleString();
}

type Groups = readonly NavigationProject[] | undefined;
type Row = {
  project: Project;
  id: string;
  name: string;
  href: string;
  status: WorkspaceStatus;
  kind: "workspace" | "coordinator" | "lane";
  running: RunningItem | undefined;
  lanes?: Row[];
  summary?: string;
  attention?: boolean;
};

function liveStatus(
  status: WorkspaceStatus | undefined,
  item: RunningItem | undefined,
): WorkspaceStatus | undefined {
  if (status?.tone === "run" || status?.wait === "agent") return status;
  if (!item) return;
  // A side chat can be working while the main chat is idle.
  if (status && (status.tone !== "neutral" || status.wait)) return status;
  if (item.status === "waiting" || (item.status === "busy" && item.detail)) {
    return {
      text: item.detail ?? "Waiting for a free agent slot",
      tone: "warn",
      wait: "agent",
    };
  }
  return { text: item.detail ?? "Working", tone: "run" };
}

function laneActivity(child: NavigationLane, live: WorkspaceStatus | undefined, current: boolean) {
  const { lane, status } = child;
  if (lane.blocked && (current || lane.state === "running" || lane.state === "starting"))
    return "blocked";
  if (status.wait === "user") return "need you";
  if (status.tone === "fail" && (current || live)) return "failed";
  if (live?.wait === "agent" || (current && lane.state === "waiting")) return "waiting";
  if (live) return "working";
}

export function homeWork(groups: Groups, running: RunningItem[] = []) {
  const projects = new Map<string, string>();
  const planners = new Map<string, string>();
  const byWorkspace = new Map(running.map((item) => [item.workspace.id, item]));
  const rows: Row[] = [];
  const active = new Set<string>();
  for (const { project, workspaces, status } of groups ?? []) {
    for (const chat of status?.chats ?? []) planners.set(chat.id, project.id);
    for (const row of workspaces) {
      const { id, name } = row.workspace;
      projects.set(id, project.id);
      const item = byWorkspace.get(id);
      const live = liveStatus(row.status, item);
      const current = row.run?.state === "running";
      if (live || current) active.add(id);

      const lanes = new Map<string, Row>();
      const counts = { working: 0, waiting: 0, blocked: 0, failed: 0, "need you": 0 };
      for (const child of row.lanes) {
        const { lane, workspace } = child;
        if (workspace) projects.set(workspace.id, project.id);
        if (lanes.has(lane.id)) continue;
        const chat = workspace && byWorkspace.get(workspace.id);
        const childLive = liveStatus(child.status, chat);
        if (childLive && workspace) active.add(workspace.id);
        const activity = laneActivity(child, childLive, current);
        if (!activity) continue;
        counts[activity]++;
        const status = childLive ?? child.status;
        lanes.set(lane.id, {
          project,
          id: lane.id,
          name: lane.name,
          href: child.href,
          status:
            activity === "blocked" && !status.wait ? { text: "Blocked", tone: "fail" } : status,
          kind: "lane",
          running: chat,
        });
      }
      if (!live && !current && !lanes.size) continue;
      const summary = Object.entries(counts)
        .filter(([, count]) => count)
        .map(
          ([label, count]) =>
            `${count} ${label === "need you" && count === 1 ? "needs you" : label}`,
        )
        .join(" · ");
      rows.push({
        project,
        id,
        name,
        href: row.href,
        status: live ?? row.status ?? { text: "Idle", tone: "neutral" },
        kind: row.run ? "coordinator" : "workspace",
        running: item,
        lanes: [...lanes.values()],
        summary,
        attention: !!(counts.blocked || counts.failed || counts["need you"]),
      });
    }
  }
  return { projects, planners, rows, active: active.size };
}

const heading =
  "mb-3 flex items-center gap-2 text-[15px] font-semibold tracking-tight max-md:text-base max-[22rem]:text-[15px]";

function All({ href, label }: { href: string; label: string }) {
  return (
    <a
      href={href}
      aria-label={label}
      className="-my-3 ml-auto flex min-h-11 min-w-11 items-center justify-end gap-1 text-xs font-normal tracking-normal no-underline hover:underline"
    >
      All <ChevronRight className="size-3" />
    </a>
  );
}

function WorkRow({ row }: { row: Row }) {
  const { id, project, name, href, running, status, kind } = row;
  const [showChat, setShowChat] = useState(false);
  const [showLanes, setShowLanes] = useState(false);
  return (
    <li className="border-b border-line/80">
      <div className="flex items-center">
        {!!row.lanes?.length && (
          <button
            type="button"
            aria-expanded={showLanes}
            aria-label={`${showLanes ? "Hide" : "Show"} lanes of ${name}`}
            onClick={() => setShowLanes(!showLanes)}
            className="-ml-2 mr-1.5 flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted hover:bg-raised hover:text-fg"
          >
            <ChevronRight className={cn("size-4", showLanes && "rotate-90")} />
          </button>
        )}
        <a
          href={href}
          className={cn(
            "flex min-h-[54px] min-w-0 flex-1 items-center gap-x-3 gap-y-1 py-2 text-[13px] text-fg no-underline hover:text-accent-strong max-md:min-h-[58px] max-[22rem]:min-h-[54px] @min-[36rem]:grid @min-[36rem]:grid-cols-[minmax(0,1fr)_23cqi_25cqi]",
            !running && "@min-[36rem]:mr-20",
            row.summary && "@max-[36rem]:grid @max-[36rem]:grid-cols-1",
          )}
        >
          <span className="flex min-w-0 flex-1 items-center gap-2.5 font-medium">
            <AgentSpore
              projectId={project.id}
              kind={kind}
              id={id}
              className="size-8 @max-[36rem]:hidden"
            />
            <span>
              <bdi className="line-clamp-2" title={name}>
                {name}
              </bdi>
              <bdi className="mt-0.5 line-clamp-2 text-xs font-normal text-muted @min-[36rem]:hidden">
                {project.name}
              </bdi>
            </span>
          </span>
          <bdi className="text-muted @max-[36rem]:hidden">{project.name}</bdi>
          <span
            className={cn(
              "flex min-w-0 items-center gap-2 max-md:text-xs max-[22rem]:text-[11px]",
              !row.summary && "@max-[36rem]:max-w-[46%]",
              statusText[status.tone],
            )}
          >
            <StatusIcon tone={status.tone} wait={status.wait} run={kind === "coordinator"} />
            {status.text}
          </span>
          {row.summary && (
            <span
              className={cn(
                "col-span-full text-xs @min-[36rem]:ml-10",
                row.attention ? "font-medium text-warn" : "text-muted",
              )}
            >
              Lanes: {row.summary}
            </span>
          )}
        </a>
        {running && (
          <button
            type="button"
            aria-expanded={showChat}
            aria-label={`Chat activity for ${name}`}
            title="Chat activity"
            onClick={() => setShowChat(!showChat)}
            className="flex min-h-11 w-20 shrink-0 cursor-pointer items-center justify-end gap-1 text-xs text-muted hover:text-fg @max-[36rem]:w-11"
          >
            <span className="@max-[36rem]:hidden">{ago(running.since, Date.now(), true)}</span>
            <ChevronRight className={cn("size-3.5", showChat && "rotate-90")} />
          </button>
        )}
      </div>
      {running && showChat && (
        <div className="pb-3 text-xs text-muted @min-[36rem]:ml-10">
          <a
            href={`#/workspaces/${encodeURIComponent(running.workspace.id)}/chats/${encodeURIComponent(running.chat.id)}`}
          >
            {running.chat.title ?? "New chat"}
          </a>
          {running.others && ` · +${running.others} more`}
          <span className="ml-2 @min-[36rem]:hidden">{ago(running.since, Date.now(), true)}</span>
          {running.activity && <p>{running.activity}</p>}
        </div>
      )}
      {showLanes && !!row.lanes?.length && (
        <ul className="ml-10 border-l pl-4 @min-[36rem]:ml-14 [&>li:last-child]:border-b-0">
          {row.lanes.map((lane) => (
            <WorkRow key={lane.id} row={lane} />
          ))}
        </ul>
      )}
    </li>
  );
}

function Finished({ item }: { item: Extract<InboxItem, { kind: "finished" }> }) {
  const api = useApi();
  const [error, setError] = useState<string>();
  return (
    <li>
      <div className="flex items-center gap-2 text-[13px]">
        <CircleCheck className="size-4 shrink-0 text-ok" />
        <a
          href={itemHref(item)}
          className="flex min-h-11 min-w-0 flex-wrap items-center gap-x-2 py-1 text-fg no-underline hover:underline max-md:flex-1"
        >
          <bdi>{item.chat.title ?? item.workspace.name}</bdi>
          <bdi className="text-xs text-muted">
            {item.workspace.projectName}
            {item.chat.title && ` · ${item.workspace.name}`}
          </bdi>
        </a>
        <span className="text-xs text-muted">{ago(item.at, Date.now(), true)}</span>
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            void api
              .send("POST", `agents/${item.agentId}/seen`)
              .catch((caught: unknown) =>
                setError(caught instanceof Error ? caught.message : String(caught)),
              )
          }
        >
          Dismiss
        </Button>
      </div>
      {error && <Notice tone="fail">{error}</Notice>}
    </li>
  );
}

export function HomeWork({
  groups,
  work,
  items,
}: {
  groups: Groups;
  work: ReturnType<typeof homeWork>;
  items: InboxItem[] | undefined;
}) {
  const { rows, active } = work;
  const finished = items?.filter((item) => item.kind === "finished");
  const phone = usePhone();
  const agents = (
    <section aria-label="Project Agents">
      <h2 className={heading}>
        Project Agents <All href="#/project-agents" label="All agents" />
      </h2>
      {groups?.length === 0 && <a href="#/settings/projects">Add a project</a>}
      <div className="grid grid-cols-3 gap-2.5 max-[22rem]:gap-1.5">
        {groups?.slice(0, 3).map(({ project, href, status }) => (
          <a
            key={project.id}
            href={href}
            className="flex min-h-[60px] flex-col items-center justify-center gap-1 rounded-xl border border-line/80 bg-panel/60 p-2 text-xs font-medium text-fg no-underline hover:bg-raised max-md:min-h-[92px] max-[22rem]:min-h-[78px] max-[22rem]:p-1 max-[22rem]:text-[11px] md:flex-row md:gap-2 md:text-[13px]"
          >
            <AgentSpore projectId={project.id} className="max-md:size-12 max-[22rem]:size-10" />
            <span className="min-w-0 max-w-full text-center">
              <bdi className="line-clamp-2" title={project.name}>
                {project.name}
              </bdi>
              {status && (status.wait || status.tone !== "neutral") && (
                <span className={cn("block text-xs font-normal", statusText[status.tone])}>
                  {status.text}
                </span>
              )}
            </span>
          </a>
        ))}
      </div>
    </section>
  );
  return (
    <>
      {phone && agents}
      <section aria-label="Workspaces" className="@container">
        <h2 className={heading}>
          <span className="max-md:hidden">In progress</span>
          <span className="md:hidden">Workspaces</span>
          {groups && items && (
            <span className="rounded-md bg-raised px-1.5 text-xs font-normal leading-5 text-muted max-md:hidden">
              {active}
            </span>
          )}
          <All href="#/workspaces" label="All workspaces" />
        </h2>
        <ul>
          {rows.map((row) => (
            <WorkRow key={row.id} row={row} />
          ))}
        </ul>
        {groups && items && !rows.length && (
          <p className="text-sm text-muted">No workspaces in progress.</p>
        )}
      </section>
      {!!finished?.length && (
        <section aria-label="Recently completed">
          <h2 className={heading}>
            Recently completed{" "}
            <span className="text-xs font-normal text-muted">{finished.length} unread</span>
          </h2>
          <ul>
            {finished.map((item) => (
              <Finished key={itemKey(item)} item={item} />
            ))}
          </ul>
        </section>
      )}
      {!phone && agents}
    </>
  );
}
