import { useApi } from "@pi-spore/module-api";
import { type Project, parse, Workspace } from "@pi-spore/shared";
import {
  AgentSpore,
  Button,
  closePane,
  cn,
  Dialog,
  ListRow,
  Notice,
  openPane,
  Page,
  SectionLabel,
  usePane,
  usePhone,
} from "@pi-spore/ui";
import { Bot, ChevronDown, ChevronRight, Globe, Layers, MessageCircle, X } from "lucide-react";
import { type ComponentType, useCallback, useEffect, useState } from "react";
import Type from "typebox";
import { agentUnavailable, useAgentRead } from "./agent-read.js";
import {
  forgetExternalVisit,
  recordExternalVisit,
  recordProjectAgentVisit,
} from "./project-agent-visits.js";
import {
  type ExternalAgent,
  type ExternalAgents,
  projectAgentHref,
  type WorkspaceMainProps,
} from "./web-contract.js";

const PlannerWorkspaceResponse = Type.Object({ workspace: Workspace });
function memoryHref(projectId: string, chatId?: string) {
  return `${projectAgentHref(projectId, chatId)}/memory`;
}

export function externalHref({
  assistantId,
  projectId,
  grantId,
}: Pick<ExternalAgent, "assistantId" | "projectId" | "grantId">) {
  return `#/project-agents/external/${[assistantId, projectId, grantId].map(encodeURIComponent).join("/")}`;
}

type ListProps = {
  projects: readonly Project[];
  agents: ExternalAgent[] | undefined;
  error: string | undefined;
  workspaces?: readonly Workspace[] | undefined;
  selected?: string;
  memory?: boolean;
};

export function projectName(project: Project, projects: readonly Project[]) {
  return projects.some((other) => other.id !== project.id && other.name === project.name)
    ? `${project.name} · ${project.slug}`
    : project.name;
}

function AgentList({ projects, agents, error, selected, memory, workspaces }: ListProps) {
  const active =
    workspaces &&
    Map.groupBy(
      workspaces.filter((w) => !w.planner && w.state === "active"),
      (w) => w.projectId,
    );
  const row = (href: string, project: Project, agent?: ExternalAgent) => {
    const count = active?.get(project.id)?.length ?? 0;
    return (
      <ListRow
        key={href}
        href={href}
        selected={href === selected}
        onClick={
          selected
            ? (event) => {
                event.preventDefault();
                // Replace the sheet's entry so Back returns to the previous view, not the sheet.
                if (href === selected) closePane();
                else window.location.replace(href);
              }
            : undefined
        }
        className={cn(
          "flex items-center gap-3 text-sm",
          selected
            ? "min-h-12"
            : "min-h-[77px] rounded-none border-b px-0 max-[22rem]:min-h-[71px]",
          href === selected && "bg-accent/20 text-accent-strong",
        )}
      >
        {agent ? (
          <Bot aria-hidden="true" className="size-4 shrink-0" />
        ) : (
          <AgentSpore projectId={project.id} className={selected ? "size-10" : "size-12"} />
        )}
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <bdi className={cn(!selected && "text-[15px] font-semibold")}>
            {agent?.label ?? projectName(project, projects)}
          </bdi>
          {agent ? (
            <span className="block text-xs text-muted">{projectName(project, projects)}</span>
          ) : (
            active && (
              <span className="mt-1 block text-[12.5px] text-muted">
                {count} {count === 1 ? "workspace" : "workspaces"}
              </span>
            )
          )}
        </span>
        {selected ? (
          <ChevronRight aria-hidden="true" className="size-3.5 shrink-0" />
        ) : (
          <MessageCircle className="size-4 shrink-0 text-muted" />
        )}
      </ListRow>
    );
  };
  const external = agents?.map((agent) => {
    const project = projects.find((p) => p.id === agent.projectId);
    return project && row(externalHref(agent), project, agent);
  });
  return (
    <nav aria-label="Agents" className="flex flex-col">
      {selected && <SectionLabel className="px-3 py-2">Projects</SectionLabel>}
      {projects.map((project) =>
        row((memory ? memoryHref : projectAgentHref)(project.id), project),
      )}
      {!projects.length && <a href="#/settings/projects">Add a project</a>}
      {agents?.length || error ? (
        <>
          {error && <Notice tone="fail">{error}</Notice>}
          {selected ? (
            <>
              <SectionLabel className="px-3 pb-2 pt-5">External</SectionLabel>
              {external}
            </>
          ) : (
            <details className="group mt-5 border-t pt-3">
              <summary className="flex min-h-12 cursor-pointer items-center gap-2 text-[13px]">
                <Globe className="size-3.5 text-muted" />
                External agents
                <ChevronRight className="ml-auto size-3.5 text-muted group-open:rotate-90" />
              </summary>
              {external}
            </details>
          )}
        </>
      ) : null}
    </nav>
  );
}

export function PhoneDestinations({ projectId }: { projectId?: string }) {
  const row =
    "flex min-h-12 w-full items-center justify-between rounded-lg px-3 text-fg no-underline hover:bg-raised";
  const arrow = <ChevronRight aria-hidden="true" className="size-4 text-muted" />;
  return (
    <nav aria-label="Switch context" className="border-t border-line">
      <SectionLabel className="px-3 pb-1 pt-4">Switch context</SectionLabel>
      <Dialog.Close asChild>
        <a className={row} href="#/project-agents">
          Projects &amp; agents {arrow}
        </a>
      </Dialog.Close>
      <Dialog.Close asChild>
        {projectId ? (
          <a className={row} href={`#/workspaces/in/${encodeURIComponent(projectId)}`}>
            Workspaces {arrow}
          </a>
        ) : (
          <button type="button" className={row} onClick={() => openPane("list")}>
            Workspaces {arrow}
          </button>
        )}
      </Dialog.Close>
    </nav>
  );
}

function AgentSwitcher(props: ListProps) {
  const pane = usePane();
  return (
    <Dialog.Root
      open={pane === "list"}
      onOpenChange={(open) => (open ? openPane("list") : closePane())}
    >
      <Dialog.Trigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label="Agents" title="Switch memory project">
          <ChevronDown />
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-bg/75" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed inset-x-0 bottom-0 z-50 flex max-h-[80dvh] flex-col rounded-t-2xl border border-line bg-panel p-3"
        >
          <div className="mx-auto h-1 w-10 shrink-0 rounded-full bg-line" />
          <div className="flex shrink-0 items-center justify-between">
            <Dialog.Title className="m-0 px-3 py-3 text-lg font-semibold">Agents</Dialog.Title>
            <Dialog.Close asChild>
              <Button variant="ghost" size="icon" aria-label="Close">
                <X />
              </Button>
            </Dialog.Close>
          </div>
          <div className="overflow-y-auto">
            <AgentList {...props} />
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function ProjectAgents({
  projects,
  workspaces,
  error,
  params,
  Main,
  Memory,
  memory,
  external,
}: {
  projects: Project[] | undefined;
  workspaces: Workspace[] | undefined;
  error: string | undefined;
  params: Readonly<Record<string, string>>;
  Main: ComponentType<WorkspaceMainProps> | undefined;
  Memory: ComponentType<{ project: Project }> | undefined;
  memory: boolean;
  external: ExternalAgents | undefined;
}) {
  const api = useApi();
  const phone = usePhone();
  const { assistantId, projectId, grantId } = params;
  const [denied, setDenied] = useState(false);
  const target =
    assistantId && projectId && grantId
      ? externalHref({ assistantId, projectId, grantId })
      : undefined;
  const directory = useAgentRead(
    !projectId || target || memory || denied ? external?.list : undefined,
    true,
  );
  const agent = directory.data?.find((item) => externalHref(item) === target);
  const project = projects?.find((item) => item.id === projectId);
  const unavailable =
    denied ||
    (projectId && projects && !project) ||
    (target && (!external || directory.unavailable || (directory.data && !agent)));
  const onUnavailable = useCallback(() => setDenied(true), []);
  const onReady = useCallback(() => {
    if (target) recordExternalVisit(target);
  }, [target]);
  useEffect(() => {
    if (!unavailable) return;
    if (target) forgetExternalVisit(target);
    window.location.replace("#/project-agents");
  }, [target, unavailable]);

  const localId = target ? undefined : project?.id;
  const known = workspaces?.find((item) => item.planner && item.projectId === localId);
  const [created, setCreated] = useState<Workspace>();
  const [failure, setFailure] = useState<string>();
  const planner = known ?? created;
  const needsPlanner = !memory && workspaces !== undefined && !planner;
  useEffect(() => {
    if (!localId || !needsPlanner) return;
    api
      .send("POST", "workspaces/planner", { projectId: localId })
      .then((body) =>
        setCreated(parse(PlannerWorkspaceResponse, body, "planner workspace").workspace),
      )
      .catch((caught: unknown) => {
        if (agentUnavailable(caught)) setDenied(true);
        else setFailure(caught instanceof Error ? caught.message : String(caught));
      });
  }, [api, localId, needsPlanner]);

  const ready = memory ? !!Memory : !!planner && !!Main;
  useEffect(() => {
    if (!error && localId && ready && !denied) recordProjectAgentVisit(localId);
  }, [error, localId, ready, denied]);

  if (!projects)
    return error ? (
      <Notice tone="fail">{error}</Notice>
    ) : (
      <p className="p-4 text-sm text-muted">Loading...</p>
    );
  const list = {
    projects,
    agents: denied
      ? directory.data?.filter((item) => externalHref(item) !== target)
      : directory.data,
    error: directory.error,
  };
  if (!project || unavailable || (target && !agent))
    return (
      <Page className="max-w-[860px] gap-6 py-10 max-md:gap-4 max-md:px-[17px] max-[22rem]:px-[13px] max-[22rem]:py-3">
        <div className="flex items-center justify-between gap-2">
          <h1 className="text-[22px] font-semibold tracking-tight max-md:text-base">All agents</h1>
          <Button asChild className="h-[34px] bg-panel px-3 text-xs max-md:min-h-9">
            <a href="#/workspaces">
              <Layers /> Workspaces
            </a>
          </Button>
        </div>
        {unavailable && (
          <Notice tone="warn">
            {target ? "This external conversation is no longer available." : "No such project."}
          </Notice>
        )}
        {target && !unavailable && !directory.error && <p>Loading...</p>}
        <AgentList {...list} workspaces={workspaces} />
      </Page>
    );
  const selected = target ?? (memory ? memoryHref : projectAgentHref)(project.id);
  const name = projectName(project, projects);
  const identity = (
    <>
      {memory ? (
        <AgentSwitcher {...list} selected={selected} memory />
      ) : agent ? (
        <Bot aria-hidden="true" className="size-4 shrink-0" />
      ) : (
        <AgentSpore projectId={project.id} className="size-7" />
      )}
      <h1
        className={cn(
          "m-0 flex min-w-0 items-center gap-3 text-sm max-md:gap-2",
          (agent || memory) && "flex-1",
        )}
      >
        <span title={agent ? `${agent.label} / ${name}` : name} className="truncate font-semibold">
          {agent && (
            <>
              <a href={selected} aria-current="page" className="text-fg no-underline">
                <bdi>{agent.label}</bdi>
              </a>{" "}
              /{" "}
            </>
          )}
          {agent || memory ? (
            name
          ) : (
            <a href={projectAgentHref(project.id)} className="text-fg no-underline">
              {name}
            </a>
          )}
        </span>
        <span
          className={cn(
            "shrink-0 font-normal text-muted max-md:text-xs",
            agent && "ml-auto pr-3",
            !agent && !memory && "@max-[44rem]:sr-only",
          )}
        >
          {agent ? "External" : "Project Agent"}
        </span>
      </h1>
    </>
  );
  const chat = !target && !memory && planner !== undefined && Main !== undefined;
  const header = (
    <>
      {identity}
      {!target && (
        <nav
          aria-label="Project Agent"
          className={cn(
            "flex shrink-0 gap-1 max-md:px-2 max-md:order-last max-md:basis-full",
            !memory && "order-last",
          )}
        >
          {[
            { label: "Chat", href: projectAgentHref(project.id, params.chatId), active: !memory },
            {
              label: "Memory",
              href: memoryHref(project.id, params.chatId),
              active: memory,
            },
          ].map(({ label, href, active }) => (
            <a
              key={label}
              href={href}
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex min-h-8 items-center rounded-lg px-3 text-sm font-medium no-underline hover:bg-raised max-md:min-h-11",
                active ? "bg-raised text-accent-strong" : "text-muted",
              )}
            >
              {label}
            </a>
          ))}
        </nav>
      )}
    </>
  );
  return (
    <div className="flex h-full min-h-0">
      <div className="@container flex min-w-0 flex-1 flex-col">
        {chat ? (
          <Main
            workspace={planner}
            projectAgent={{
              name,
              header: phone ? null : header,
              memoryHref: (id) => memoryHref(project.id, id),
            }}
            phoneDestinations={<PhoneDestinations projectId={project.id} />}
            {...(params.chatId ? { chatId: params.chatId } : {})}
          />
        ) : (
          <>
            {(!phone || target || memory || error || failure || !Main) && (
              <header className="flex min-h-13 shrink-0 flex-wrap items-center gap-2 border-b border-line bg-panel px-4 max-md:gap-1 max-md:px-0">
                {header}
              </header>
            )}
            {error && <Notice tone="fail">{error}</Notice>}
            {target && directory.error && <Notice tone="fail">{directory.error}</Notice>}
            {agent && external ? (
              <external.Thread
                agent={agent}
                project={name}
                onReady={onReady}
                onUnavailable={onUnavailable}
              />
            ) : memory ? (
              Memory ? (
                <Memory project={project} />
              ) : (
                <Notice tone="fail">No module provides Project Agent memory.</Notice>
              )
            ) : !Main ? (
              <Notice tone="fail">No module provides the Project Agent chat.</Notice>
            ) : (
              failure && <Notice tone="fail">{failure}</Notice>
            )}
          </>
        )}
      </div>
    </div>
  );
}
