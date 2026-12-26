import type {
  NavigationLane,
  NavigationProject,
  NavigationWorkspace,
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
};

export function homeWork(groups: Groups, running: RunningItem[] = []) {
  const projects = new Map<string, string>();
  const planners = new Map<string, string>();
  const byWorkspace = new Map(running.map((item) => [item.workspace.id, item]));
  const rows: Row[] = [];
  for (const { project, workspaces, status } of groups ?? []) {
    for (const chat of status?.chats ?? []) planners.set(chat.id, project.id);
    const add = (row: NavigationWorkspace | NavigationLane) => {
      if (!row.workspace) return;
      const { id, name } = row.workspace;
      projects.set(id, project.id);
      const item = byWorkspace.get(id);
      const coordinator = "run" in row ? row.run : undefined;
      let status = row.status;
      if (
        !item &&
        status?.tone !== "run" &&
        status?.wait !== "agent" &&
        coordinator?.state !== "running"
      )
        return;
      // Side chats can work while the workspace's main chat is idle.
      if (!status || (status.tone === "neutral" && !status.wait)) {
        status =
          item?.status === "waiting"
            ? { text: "Waiting for a free agent slot", tone: "warn", wait: "agent" }
            : { text: item?.detail ?? "Working", tone: "run" };
      }
      rows.push({
        project,
        id,
        name,
        href: row.href,
        status,
        kind: coordinator ? "coordinator" : "lane" in row ? "lane" : "workspace",
        running: item,
      });
    };
    for (const row of workspaces) {
      add(row);
      for (const lane of row.lanes) add(lane);
    }
  }
  return { projects, planners, rows };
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
  const [expanded, setExpanded] = useState(false);
  return (
    <li className="border-b border-line/80">
      <div className="flex items-center">
        <a
          href={href}
          className="flex min-h-[54px] min-w-0 flex-1 items-center gap-3 py-2 text-[13px] text-fg no-underline hover:text-accent-strong max-md:min-h-[58px] max-[22rem]:min-h-[54px] md:grid md:grid-cols-[42%_28%_1fr]"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2.5 font-medium">
            <AgentSpore
              projectId={project.id}
              kind={kind}
              id={id}
              className="size-8 max-md:hidden"
            />
            <span>
              <bdi className="line-clamp-2" title={name}>
                {name}
              </bdi>
              <bdi className="mt-0.5 line-clamp-2 text-xs font-normal text-muted md:hidden">
                {project.name}
              </bdi>
            </span>
          </span>
          <bdi className="text-muted max-md:hidden">{project.name}</bdi>
          <span
            className={cn(
              "flex items-center gap-2 max-md:max-w-[46%] max-md:text-xs max-[22rem]:text-[11px]",
              statusText[status.tone],
            )}
          >
            <StatusIcon tone={status.tone} wait={status.wait} run={kind === "coordinator"} />
            {status.text}
          </span>
        </a>
        {running && (
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={`Chat activity for ${name}`}
            title="Chat activity"
            onClick={() => setExpanded(!expanded)}
            className="flex min-h-11 w-20 shrink-0 cursor-pointer items-center justify-end gap-1 text-xs text-muted hover:text-fg max-md:w-8"
          >
            <span className="max-md:hidden">{ago(running.since, Date.now(), true)}</span>
            <ChevronRight className={cn("size-3.5", expanded && "rotate-90")} />
          </button>
        )}
      </div>
      {running && expanded && (
        <div className="pb-3 text-xs text-muted md:ml-10">
          <a
            href={`#/workspaces/${encodeURIComponent(id)}/chats/${encodeURIComponent(running.chat.id)}`}
          >
            {running.chat.title ?? "New chat"}
          </a>
          {running.others && ` · +${running.others} more`}
          <span className="ml-2 md:hidden">{ago(running.since, Date.now(), true)}</span>
          {running.activity && <p>{running.activity}</p>}
        </div>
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
  rows,
  items,
}: {
  groups: Groups;
  rows: Row[];
  items: InboxItem[] | undefined;
}) {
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
      <section aria-label="Workspaces">
        <h2 className={heading}>
          <span className="max-md:hidden">In progress</span>
          <span className="md:hidden">Workspaces</span>
          {groups && items && (
            <span className="rounded-md bg-raised px-1.5 text-xs font-normal leading-5 text-muted max-md:hidden">
              {rows.length}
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
