import { useApi } from "@pi-spore/module-api";
import { type Project, parse, Workspace } from "@pi-spore/shared";
import {
  Button,
  closePane,
  cn,
  Dialog,
  ListRow,
  Notice,
  openPane,
  Page,
  PageHeader,
  usePane,
  usePhone,
} from "@pi-spore/ui";
import { Bot, ChevronRight, PanelLeft } from "lucide-react";
import { type ComponentType, useEffect, useState } from "react";
import Type from "typebox";
import { recordProjectAgentVisit } from "./project-agent-visits.js";
import { projectAgentHref, type WorkspaceMainProps } from "./web-contract.js";

const PlannerWorkspaceResponse = Type.Object({ workspace: Workspace });

type ListProps = { projects: readonly Project[]; selected?: string; memory?: boolean };

const memoryHref = (projectId: string) => `${projectAgentHref(projectId)}/memory`;

function AgentList({ projects, selected, memory }: ListProps) {
  const href = memory ? memoryHref : projectAgentHref;
  const phone = usePhone();
  return (
    <nav aria-label="Project Agents" className={cn("flex flex-col", !selected && "gap-1.5")}>
      {projects.map((project) => (
        <ListRow
          key={project.id}
          href={href(project.id)}
          selected={project.id === selected}
          onClick={
            phone && selected
              ? (event) => {
                  event.preventDefault();
                  // Replace the sheet's entry so Back returns to the previous project, not the sheet.
                  if (project.id === selected) closePane();
                  else window.location.replace(href(project.id));
                }
              : undefined
          }
          className={cn(
            "flex items-center gap-3 text-sm",
            selected ? "min-h-12" : "min-h-14 bg-raised/60 px-4",
            project.id === selected && "bg-accent/20 text-accent-strong",
          )}
        >
          <Bot aria-hidden="true" className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{project.name}</span>
          <ChevronRight aria-hidden="true" className="size-3.5 shrink-0" />
        </ListRow>
      ))}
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
        <Button variant="ghost" size="icon-sm" aria-label="Project Agents">
          <PanelLeft />
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-bg/75" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed inset-x-0 bottom-0 z-50 h-[46dvh] overflow-y-auto rounded-t-2xl border border-line bg-panel p-3"
        >
          <Dialog.Title className="m-0 px-3 py-3 text-lg font-semibold">
            Project Agents
          </Dialog.Title>
          <AgentList {...props} />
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
}: {
  projects: Project[] | undefined;
  workspaces: Workspace[] | undefined;
  error: string | undefined;
  params: Readonly<Record<string, string>>;
  Main: ComponentType<WorkspaceMainProps> | undefined;
  Memory: ComponentType<{ project: Project }> | undefined;
  memory: boolean;
}) {
  const api = useApi();
  const phone = usePhone();
  const project = projects?.find((item) => item.id === params.projectId);
  const known = workspaces?.find((item) => item.planner && item.projectId === project?.id);
  const [created, setCreated] = useState<Workspace>();
  const [failure, setFailure] = useState<string>();
  const planner = known ?? created;
  const needsPlanner = !memory && workspaces !== undefined && !planner;
  useEffect(() => {
    if (!project || !needsPlanner) return;
    api
      .send("POST", "workspaces/planner", { projectId: project.id })
      .then((body) =>
        setCreated(parse(PlannerWorkspaceResponse, body, "planner workspace").workspace),
      )
      .catch((caught: unknown) =>
        setFailure(caught instanceof Error ? caught.message : String(caught)),
      );
  }, [api, project, needsPlanner]);

  const projectId = project?.id;
  const ready = memory ? !!Memory : !!planner && !!Main;
  useEffect(() => {
    if (!error && projectId && ready) recordProjectAgentVisit(projectId);
  }, [error, projectId, ready]);

  if (error) return <Notice tone="fail">{error}</Notice>;
  if (!projects) return <p className="p-4 text-sm text-muted">Loading...</p>;
  if (!params.projectId)
    return (
      <Page className="max-w-[45rem] py-8 max-md:py-8">
        <PageHeader title="Project Agents" />
        {projects.length ? (
          <AgentList projects={projects} />
        ) : (
          <a href="#/settings/projects">Add a project</a>
        )}
      </Page>
    );
  if (!project) return <Notice tone="fail">No such project.</Notice>;
  const list = { projects, selected: project.id, memory };
  const header = (
    <>
      {phone ? <AgentSwitcher {...list} /> : <Bot aria-hidden="true" className="size-4 shrink-0" />}
      <h1 className="m-0 flex min-w-0 flex-1 items-center gap-3 text-sm max-md:gap-2">
        <span title={project.name} className="truncate font-semibold">
          {project.name}
        </span>
        <span className="shrink-0 font-normal text-muted max-md:text-xs">Project Agent</span>
      </h1>
      <nav
        aria-label="Project Agent"
        className="flex shrink-0 gap-1 @max-[36rem]:order-last @max-[36rem]:basis-full max-md:px-2 max-md:order-last max-md:basis-full"
      >
        {[
          { label: "Chat", href: projectAgentHref(project.id, params.chatId), active: !memory },
          { label: "Memory", href: memoryHref(project.id), active: memory },
        ].map(({ label, href, active }) => {
          return (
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
          );
        })}
      </nav>
    </>
  );
  return (
    <div className="flex h-full min-h-0">
      {!phone && (
        <aside className="w-72 shrink-0 overflow-y-auto border-r border-line bg-panel px-3 py-4">
          <h2 className="m-0 px-3 pb-3 pt-2 text-lg font-semibold">Project Agents</h2>
          <AgentList {...list} />
        </aside>
      )}
      <div className="@container flex min-w-0 flex-1 flex-col">
        {!memory && planner && Main ? (
          <Main
            workspace={planner}
            projectAgent={{ name: project.name, header }}
            {...(params.chatId ? { chatId: params.chatId } : {})}
          />
        ) : (
          <>
            <header className="flex min-h-13 shrink-0 flex-wrap items-center gap-2 border-b border-line bg-panel px-4 max-md:gap-1 max-md:px-0">
              {header}
            </header>
            {memory ? (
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
