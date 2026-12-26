import type { Workspace } from "@pi-spore/shared";
import {
  AgentSpore,
  Button,
  cn,
  Menu,
  MenuItem,
  Notice,
  splitHash,
  usePhone,
  useStoredFlag,
} from "@pi-spore/ui";
import {
  Archive,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDot,
  CircleHelp,
  Clock,
  Ellipsis,
  Globe,
  Layers,
  MessagesSquare,
  Plus,
} from "lucide-react";
import { createContext, type ReactNode, useContext, useState } from "react";
import type { SidebarContent } from "../../../packages/module-api/src/shell.js";
import { useAgentRead } from "./agent-read.js";
import { ago, groupByProject } from "./list.js";
import { externalHref, projectName } from "./project-agents.js";
import type {
  ExternalAgents,
  NavigationLane,
  NavigationProject,
  NavigationWorkspace,
  WorkspaceStatus,
} from "./web-contract.js";

function useLanes() {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  return {
    expanded,
    set: (id: string, open: boolean) => setExpanded((current) => ({ ...current, [id]: open })),
  };
}
const Lanes = createContext<ReturnType<typeof useLanes> | null>(null);

function Chevron({ open }: { open: boolean }) {
  const Icon = open ? ChevronDown : ChevronRight;
  return <Icon className="size-3.5 shrink-0 text-muted" />;
}

function StatusIcon({ status, run }: { status: WorkspaceStatus | undefined; run: boolean }) {
  let Icon = Clock;
  if (status?.wait === "user") Icon = CircleHelp;
  else if (status?.tone === "fail") Icon = CircleAlert;
  else if (run && !status?.wait) Icon = Layers;
  else if (status?.tone === "ok") Icon = CircleCheck;
  else if (status?.tone === "run") Icon = CircleDot;
  return <Icon className="size-3.5 shrink-0" />;
}

const tones = {
  neutral: "text-muted",
  ok: "text-ok",
  fail: "text-fail",
  run: "text-run",
  accent: "text-accent-strong",
  warn: "text-warn",
};

type Row = NavigationWorkspace | NavigationLane;
type RowProps = { current: string; archive?: (workspace: Workspace) => void; compact?: boolean };
function WorkRow({ row, current, archive, compact = false }: RowProps & { row: Row }) {
  const { workspace, status, href } = row;
  const lane = "lane" in row;
  const name = lane ? row.lane.name : row.workspace.name;
  const id = lane ? row.lane.id : row.workspace.id;
  const children = lane ? [] : row.lanes;
  const active = !!workspace && (current === href || current.startsWith(`${href}/chats/`));
  const lanes = useContext(Lanes);
  const open =
    lanes?.expanded[id] ??
    children.some(
      (child) =>
        child.workspace && (current === child.href || current.startsWith(`${child.href}/chats/`)),
    );
  const [showChats, setShowChats] = useStoredFlag(
    `pi-spore.workspaces.chats.${workspace?.id}`,
    false,
  );
  const chats = workspace && status?.chats;
  const tree = !archive;
  const chatAction = `${showChats ? "Hide" : "Show"} chats of ${name}`;
  const chatSelected =
    showChats && chats?.some((chat) => `${href}/chats/${encodeURIComponent(chat.id)}` === current);
  const icon = <StatusIcon status={status} run={!lane && !!row.run} />;
  const tone = tones[status?.tone ?? "neutral"];
  const text =
    status?.text ??
    (workspace?.state === "parked"
      ? "Parked"
      : workspace?.state === "archived"
        ? "Archived"
        : undefined);
  const hint = [name, text, workspace?.line, workspace && ago(workspace.updatedAt, Date.now())]
    .filter(Boolean)
    .join(" · ");
  const control =
    "flex size-7 shrink-0 items-center justify-center rounded text-muted hover:bg-raised hover:text-fg max-md:h-11 max-md:w-8";
  return (
    <div className={tree ? "work-branch" : "border-t border-line/80"}>
      <div
        className={cn(
          "group/work relative flex items-center",
          tree ? "rounded-lg" : "min-h-[49px] max-md:min-h-[52px] max-[22rem]:min-h-[46px]",
          lane && !tree && "min-h-10 max-md:min-h-11 max-[22rem]:min-h-11",
          active && "bg-accent-strong/12",
        )}
      >
        <a
          href={href}
          title={hint}
          aria-current={active && !chatSelected ? "page" : undefined}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-2 text-fg no-underline",
            tree
              ? "min-h-[52px] rounded-lg px-2 py-1.5 hover:bg-raised/60 text-[13px]"
              : "justify-between py-2 hover:text-accent-strong max-md:text-[13px] max-[22rem]:text-xs",
            lane && !tree && "text-[13px]",
          )}
        >
          {tree && <span className={cn(tone, text && "-mt-4")}>{icon}</span>}
          <span className={cn("min-w-0", tree ? "flex-1" : "[overflow-wrap:anywhere]")}>
            <bdi className={cn(tree && "block truncate")}>{name}</bdi>
            {tree && text && (
              <span
                className={cn(
                  "block truncate text-[11.5px]",
                  active ? "text-accent-strong" : "text-muted",
                )}
              >
                {text}
              </span>
            )}
          </span>
          {!tree && text && (
            <span
              className={cn(
                "flex max-w-[52%] shrink-0 items-center gap-1.5 text-[13px] max-md:text-xs max-[22rem]:text-[11px] [overflow-wrap:anywhere]",
                tone,
              )}
            >
              {icon}
              {text}
            </span>
          )}
        </a>
        {workspace && (chats?.length || (archive && workspace.state !== "archived")) ? (
          compact && archive ? (
            <Menu
              align="end"
              trigger={
                <button type="button" aria-label={`Actions for ${name}`} className={control}>
                  <Ellipsis className="size-4" />
                </button>
              }
            >
              {!!chats?.length && (
                <MenuItem onSelect={() => setShowChats(!showChats)}>
                  <MessagesSquare className="size-4 shrink-0" />
                  {showChats ? "Hide chats" : "Show chats"}
                </MenuItem>
              )}
              {workspace.state !== "archived" && (
                <MenuItem onSelect={() => archive(workspace)}>
                  <Archive className="size-4" />
                  Archive
                </MenuItem>
              )}
            </Menu>
          ) : (
            <div className="absolute right-0 flex opacity-0 pointer-events-none group-hover/work:static group-hover/work:pointer-events-auto group-hover/work:opacity-100 group-focus-within/work:static group-focus-within/work:pointer-events-auto group-focus-within/work:opacity-100 touch:static touch:pointer-events-auto touch:opacity-100">
              {!!chats?.length && (
                <button
                  type="button"
                  className={control}
                  aria-label={chatAction}
                  title="Chats"
                  aria-expanded={showChats}
                  onClick={() => setShowChats(!showChats)}
                >
                  <MessagesSquare className="size-3.5" />
                </button>
              )}
              {archive && workspace.state !== "archived" && (
                <button
                  type="button"
                  className={control}
                  aria-label={`Archive ${name}`}
                  title="Archive"
                  onClick={() => archive(workspace)}
                >
                  <Archive className="size-3.5" />
                </button>
              )}
            </div>
          )
        ) : null}
        {children.length > 0 && (
          <button
            type="button"
            className={cn(control, "relative")}
            aria-expanded={open}
            aria-label={`${open ? "Hide" : "Show"} lanes of ${name}`}
            onClick={() => lanes?.set(id, !open)}
          >
            <Chevron open={open} />
          </button>
        )}
      </div>
      {showChats &&
        chats?.map(({ id, label, hint, working, icon: Icon }) => {
          const chatHref = `${href}/chats/${encodeURIComponent(id)}`;
          return (
            <a
              key={id}
              href={chatHref}
              aria-current={chatHref === current ? "page" : undefined}
              title={`${label}. ${hint}`}
              className="ml-4 flex items-center gap-1.5 rounded-md px-2 py-1 text-xs no-underline text-muted hover:bg-raised aria-[current]:bg-raised aria-[current]:text-fg max-md:min-h-11"
            >
              <Icon className="size-3.5 shrink-0" />
              <span className="truncate">{label}</span>
              {working && (
                <>
                  <span className="size-1.5 shrink-0 rounded-full bg-run animate-pulse" />
                  <span className="sr-only">working</span>
                </>
              )}
            </a>
          );
        })}
      {open && children.length > 0 && (
        <div className={tree ? "ml-5" : "ml-2 border-l pl-3"}>
          {children.map((child) => (
            <WorkRow
              key={`${child.lane.id}:${child.workspace?.id}`}
              compact={compact}
              row={child}
              current={current}
              {...(archive && { archive })}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ProjectTree({
  groups,
  error,
  current,
}: {
  groups: readonly NavigationProject[] | undefined;
  error: string | undefined;
  current: string;
}) {
  const projects = groups?.map(({ project }) => project) ?? [];
  return (
    <div className="px-3 pb-2 max-[22rem]:px-2">
      <div className="flex h-12 items-center justify-between pl-2">
        <a
          href="#/project-agents"
          aria-current={current === "#/project-agents" ? "page" : undefined}
          className="flex items-center gap-1 text-[10.5px] font-semibold uppercase tracking-widest text-muted no-underline hover:text-fg aria-[current]:text-accent-strong"
        >
          Project Agents
          <ChevronRight className="size-3" />
        </a>
        <Button
          asChild
          variant="ghost"
          size="icon"
          aria-label="Add a project"
          title="Add a project"
        >
          <a href="#/settings/projects">
            <Plus />
          </a>
        </Button>
      </div>
      {error && (
        <Notice tone="fail">
          {groups ? "Could not refresh projects" : "Could not load projects"}: {error}
        </Notice>
      )}
      {!groups && !error && <p className="px-2 text-muted">Loading projects…</p>}
      {groups?.map((group) => (
        <ProjectBranch
          key={group.project.id}
          group={group}
          name={projectName(group.project, projects)}
          current={current}
        />
      ))}
    </div>
  );
}

function ProjectBranch({
  group,
  name,
  current,
}: {
  group: NavigationProject;
  name: string;
  current: string;
}) {
  const { project, workspaces, href, status } = group;
  const [collapsed, setCollapsed] = useStoredFlag(
    `pi-spore.workspaces.collapsed.${project.id}`,
    false,
  );
  const active = current === href || current.startsWith(`${href}/`);
  return (
    <section aria-label={name} className="mb-2">
      <div className={cn("flex items-center rounded-lg", active && "bg-accent-strong/12")}>
        <a
          href={href}
          aria-current={active ? "page" : undefined}
          title={name}
          className="flex min-h-14 min-w-0 flex-1 items-center gap-2 rounded-lg pl-1.5 text-fg no-underline hover:bg-raised/60"
        >
          <AgentSpore projectId={project.id} className="size-10" />
          <span className="min-w-0 flex-1">
            <bdi className="block truncate font-semibold">{name}</bdi>
            <span className="block truncate text-[11.5px] text-muted">Project Agent</span>
            {status && (status.wait || status.tone !== "neutral") && (
              <span
                title={status.text}
                className={cn("block truncate text-[11.5px]", tones[status.tone])}
              >
                {status.text}
              </span>
            )}
          </span>
        </a>
        {workspaces.length > 0 && (
          <button
            type="button"
            className="flex h-10 min-w-8 items-center justify-center gap-1 rounded-lg text-xs text-muted hover:bg-raised max-md:size-11"
            aria-label={`${collapsed ? "Expand" : "Collapse"} ${name}`}
            aria-expanded={!collapsed}
            onClick={() => setCollapsed(!collapsed)}
          >
            {collapsed && workspaces.length}
            <Chevron open={!collapsed} />
          </button>
        )}
      </div>
      {!collapsed && (
        <div className="ml-9 max-[22rem]:ml-6">
          {workspaces.map((row) => (
            <WorkRow key={row.workspace.id} row={row} current={current} />
          ))}
        </div>
      )}
    </section>
  );
}

export function NavigationSidebar({
  groups,
  projectError,
  external,
  children,
}: {
  groups: readonly NavigationProject[] | undefined;
  projectError: string | undefined;
  external: ExternalAgents | undefined;
  children: (content: SidebarContent) => ReactNode;
}) {
  const lanes = useLanes();
  const current = `#${splitHash(window.location.hash).path}`;
  const [open, setOpen] = useState(false);
  const { data, error } = useAgentRead(open ? external?.list : undefined, false, current);
  const projects = groups?.map(({ project }) => project) ?? [];
  const agents = (open && !error ? data : undefined)?.flatMap((agent) => {
    const project = projects.find((p) => p.id === agent.projectId);
    return project
      ? [{ href: externalHref(agent), label: `${agent.label} · ${projectName(project, projects)}` }]
      : [];
  });
  const destinations = [
    { label: "Project Agents", href: "#/project-agents" },
    { label: "Add a project", href: "#/settings/projects" },
    { label: "New workspace", href: "#/workspaces/new" },
    ...(external ? [{ label: "External agents", href: "#/project-agents" }] : []),
    ...(agents ?? []),
  ];
  let title: ReactNode;
  for (const group of groups ?? []) {
    const name = projectName(group.project, projects);
    destinations.push(
      { label: `${name} · Project Agent`, href: group.href },
      {
        label: `${name} · Workspaces`,
        href: `#/workspaces/in/${encodeURIComponent(group.project.id)}`,
      },
    );
    for (const row of group.workspaces) {
      const add = (label: string, href: string) => {
        destinations.push({ label: `${name} / ${label}`, href });
        if (current === href || current.startsWith(`${href}/chats/`))
          title = (
            <>
              <span className="font-normal text-muted">{name} / </span>
              {label}
            </>
          );
      };
      add(row.workspace.name, row.href);
      for (const child of row.lanes) add(child.lane.name, child.href);
    }
  }
  return (
    <Lanes value={lanes}>
      {children({
        title,
        destinations,
        projects: <ProjectTree groups={groups} error={projectError} current={current} />,
        external: external && (
          <div className="mb-1 border-y py-1 text-[13px] text-muted">
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
              className={cn(
                "flex h-10 w-full items-center gap-3 rounded-lg px-3 hover:bg-raised",
                current.startsWith("#/project-agents/external/") && "text-accent-strong",
              )}
            >
              <Globe className="size-4" />
              <span className="flex-1 text-left">External agents</span>
              <Chevron open={open} />
            </button>
            {open && (
              <div className="max-h-40 overflow-y-auto p-1">
                {error && <Notice tone="fail">{error}</Notice>}
                {agents?.map(({ href, label }) => (
                  <a
                    key={href}
                    href={href}
                    title={label}
                    aria-current={href === current ? "page" : undefined}
                    className="block truncate rounded p-2 text-fg no-underline hover:bg-raised aria-[current]:bg-raised"
                  >
                    {label}
                  </a>
                ))}
                <a href="#/project-agents" className="block p-2">
                  All agents
                </a>
              </div>
            )}
          </div>
        ),
      })}
    </Lanes>
  );
}

export function WorkspaceGroups({
  groups,
  projects,
  workspaces,
  statuses,
  projectId,
  archived,
  archive,
}: {
  groups: readonly NavigationProject[];
  projects: readonly NavigationProject["project"][];
  workspaces: readonly Workspace[];
  statuses: ReadonlyMap<string, WorkspaceStatus>;
  projectId: string | undefined;
  archived: boolean;
  archive: (workspace: Workspace) => void;
}) {
  const phone = usePhone();
  const local = useLanes();
  const shared = useContext(Lanes);
  const sections = groupByProject(workspaces, projects, { showArchived: archived, projectId });
  return (
    <Lanes value={shared ?? local}>
      {sections.map((section) => {
        const group = groups.find((item) => item.project.id === section.projectId);
        const rows = section.parts.flatMap(({ state, workspaces }) =>
          state === "active" && group
            ? [...group.workspaces]
            : workspaces.map(
                (workspace): NavigationWorkspace => ({
                  workspace,
                  href: `#/workspaces/${encodeURIComponent(workspace.id)}`,
                  status: statuses.get(workspace.id),
                  lanes: [],
                  run: undefined,
                }),
              ),
        );
        const name = group ? projectName(group.project, projects) : section.name;
        return (
          <section
            key={section.projectId}
            aria-label={name}
            className="mb-3 rounded-[14px] border border-line/80 bg-panel/60 px-[22px] pb-1 max-md:px-[14px] max-[22rem]:px-2.5"
          >
            {group ? (
              <a
                href={group.href}
                className="flex min-h-[72px] items-center gap-2.5 text-fg no-underline hover:text-accent-strong max-md:min-h-[60px] max-[22rem]:min-h-[56px]"
              >
                <AgentSpore projectId={section.projectId} className="size-10" />
                <span className="min-w-0 flex-1">
                  <bdi className="block text-[15px] font-semibold [overflow-wrap:anywhere] max-md:text-sm">
                    {name}
                  </bdi>
                  <span className="text-[11.5px] text-muted">Project Agent</span>
                </span>
                <ArrowUpRight className="size-4 text-muted" />
              </a>
            ) : (
              <h2 className="py-3 text-sm [overflow-wrap:anywhere]">{name}</h2>
            )}
            <div className="md:ml-12">
              {rows.map((row) => (
                <WorkRow
                  key={row.workspace.id}
                  row={row}
                  current=""
                  archive={archive}
                  compact={phone}
                />
              ))}
            </div>
          </section>
        );
      })}
      {!sections.length && <p>No workspaces.</p>}
    </Lanes>
  );
}
