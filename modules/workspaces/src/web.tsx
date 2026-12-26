import { type ApiClient, ApiRequestError, useApi, type WebModule } from "@pi-spore/module-api";
import {
  ArchiveWorkspaceResponse,
  type CreateWorkspaceRequest,
  CreateWorkspaceResponse,
  type Isolation,
  type Project,
  ProjectLines,
  ProjectList,
  ProjectStatus,
  parse,
  SettingsView,
  type StepReport,
  type Workspace,
} from "@pi-spore/shared";
import {
  Button,
  Checkbox,
  Chip,
  CollapsibleSection,
  type Confirm,
  closePane,
  cn,
  EmptyState,
  Field,
  Input,
  Menu,
  MenuItem,
  MenuLabel,
  Notice,
  openPane,
  Panel,
  PanelHeader,
  PhoneHeader,
  PhoneHeaderSlot,
  ResizeHandle,
  Select,
  SidebarWidth,
  Spinner,
  splitHash,
  switchPane,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip,
  useConfirm,
  usePhone,
  useStoredFlag,
  useStoredWidth,
  useWindowWidth,
} from "@pi-spore/ui";
import {
  Bot,
  ChevronRight,
  Ellipsis,
  Layers,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  X,
} from "lucide-react";
import {
  type ComponentType,
  type ReactNode,
  type SubmitEvent,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import Type from "typebox";
import type { ShellPage, SidebarContent } from "../../../packages/module-api/src/shell.js";
import { useAgentRead } from "./agent-read.js";
import { reduceWorkspaceList } from "./list.js";
import { navigation } from "./navigation.js";
import { defaultWidths, layoutPanels, type PanelSize, phonePane } from "./panel-layout.js";
import { useExternalVisit, useProjectAgentVisits } from "./project-agent-visits.js";
import { externalHref, PhoneDestinations, ProjectAgents, projectName } from "./project-agents.js";
import {
  type CreateWorkspaceFormProps,
  type ExternalAgents,
  type LandingButton,
  type NavigationRuns,
  projectAgentHref,
  readWorkspaceTarget,
  type UseWorkspaceStatus,
  type WorkspaceMainProps,
  type WorkspacePanel,
  type WorkspaceStatus,
  type WorkspaceTab,
  type WorkspaceTarget,
  WorkspaceViewKey,
  workspaceDestinationHref,
} from "./web-contract.js";
import { NavigationSidebar, WorkspaceGroups } from "./workspace-tree.js";

export * from "./agent-read.js";
export * from "./web-contract.js";

interface Note {
  text: string;
  error?: boolean;
}

const stepNote = (step: StepReport): Note => ({
  text: step.message,
  ...(step.ok ? {} : { error: true }),
});

/** Filled by other web modules during setup; read when the workspace view renders. */
const panels: WorkspacePanel[] = [];
const tabs: WorkspaceTab[] = [];
let Main: ComponentType<WorkspaceMainProps> | undefined;
let external: ExternalAgents | undefined;
let Memory: ComponentType<{ project: Project }> | undefined;
let landing:
  | (LandingButton & { component: ComponentType<{ projectId?: string | undefined }> })
  | undefined;
const NO_STATUS: ReadonlyMap<string, WorkspaceStatus> = new Map();
const noStatus: UseWorkspaceStatus = () => NO_STATUS;
let useStatus = noStatus;
const noRuns = () => undefined;
let useRuns: () => NavigationRuns | undefined = noRuns;

const MODE_LABELS: Record<Isolation, string> = {
  new: "New worktree on a new branch",
  existing: "Worktree on an existing branch",
  "in-place": "Main checkout (no copy)",
};

const ISOLATION_CHIP: Record<Isolation, string> = {
  new: "worktree",
  existing: "worktree",
  "in-place": "main checkout",
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function subscribeHash(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

function useLocationHash(): string {
  return useSyncExternalStore(subscribeHash, () => window.location.hash);
}

/** The notes to show after a create: warnings, copied files, and step results. */
const createdNotes = (result: CreateWorkspaceResponse): Note[] => [
  ...result.warnings.map((text) => ({ text })),
  ...(result.copied.length
    ? [{ text: `Copied into the worktree: ${result.copied.join(", ")}` }]
    : []),
  ...result.steps.map(stepNote),
];

function CreateForm({
  projects,
  projectId,
  lockProject = false,
  name: firstName = "",
  title = "Start a workspace",
  submit: send,
  onCreated,
  children,
}: CreateWorkspaceFormProps) {
  const api = useApi();
  const [chosen, setChosen] = useState(projectId ?? projects[0]?.id ?? "");
  const [name, setName] = useState(firstName);
  const [mode, setMode] = useState<Isolation>("new");
  const [lines, setLines] = useState<string[]>([]);
  const [line, setLine] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const project = projects.find((candidate) => candidate.id === chosen);
  const modes: Isolation[] =
    project?.vcs === "git" ? ["new", "existing", "in-place"] : ["new", "in-place"];

  useEffect(() => {
    if (projectId) setChosen(projectId);
  }, [projectId]);

  useEffect(() => {
    setLines([]);
    setLine("");
    if (project?.vcs !== "git") return;
    api
      .get(`projects/${project.id}/lines`)
      .then((body) => {
        const result = parse(ProjectLines, body, "branches");
        setLines(result.lines);
        setLine(
          result.lines.find((candidate) => candidate !== result.current) ?? result.lines[0] ?? "",
        );
      })
      .catch((caught: unknown) => setError(message(caught)));
  }, [api, project]);

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    if (!project) return;
    setBusy(true);
    setError(undefined);
    const request: CreateWorkspaceRequest = {
      projectId: project.id,
      name: name.trim(),
      isolation: mode,
      ...(mode === "existing" ? { line } : {}),
    };
    (send
      ? send(request)
      : api
          .send("POST", "workspaces", request)
          .then((body) => parse(CreateWorkspaceResponse, body, "create workspace"))
    )
      .then((result) => {
        setName("");
        onCreated(result);
      })
      .catch((caught: unknown) => setError(message(caught)))
      .finally(() => setBusy(false));
  };

  return (
    <Panel className="w-full max-w-xl">
      <PanelHeader title={title} />
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <Field label="Project">
          <Select
            value={chosen}
            onChange={(event) => setChosen(event.target.value)}
            disabled={lockProject}
          >
            {projects.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Name">
          <Input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Fix crafting UI"
          />
        </Field>
        <Field label="Where">
          <Select value={mode} onChange={(event) => setMode(event.target.value as Isolation)}>
            {modes.map((candidate) => (
              <option key={candidate} value={candidate}>
                {MODE_LABELS[candidate]}
              </option>
            ))}
          </Select>
        </Field>
        {mode === "existing" && (
          <Field label="Branch">
            <Select
              value={line}
              onChange={(event) => setLine(event.target.value)}
              className="font-mono"
            >
              {lines.map((candidate) => (
                <option key={candidate} value={candidate}>
                  {candidate}
                </option>
              ))}
            </Select>
          </Field>
        )}
        {children}
        {error && <Notice tone="fail">{error}</Notice>}
        <div>
          <Button
            variant="primary"
            type="submit"
            disabled={busy || !project || name.trim() === "" || (mode === "existing" && !line)}
          >
            {busy ? "Creating..." : "Start workspace"}
          </Button>
        </div>
      </form>
    </Panel>
  );
}

/** Archives after a confirm. Returns the step notes, or undefined when the user says no. */
async function archiveWorkspace(
  api: ApiClient,
  confirm: Confirm,
  workspace: Workspace,
): Promise<Note[] | undefined> {
  const what =
    workspace.isolation === "in-place" ? "" : " Its copy will be removed; the branch stays.";
  const yes = await confirm({
    title: "Archive workspace?",
    message: `Archive "${workspace.name}"?${what}`,
    confirmLabel: "Archive",
    tone: "danger",
  });
  if (!yes) return undefined;
  const send = async (force: boolean) =>
    parse(
      ArchiveWorkspaceResponse,
      await api.send("POST", `workspaces/${workspace.id}/archive`, force ? { force } : {}),
      "archive",
    );
  try {
    return (await send(false)).steps.map(stepNote);
  } catch (caught) {
    // A failed step such as teardown answers `<step>_failed`; force skips it and any uncommitted-work check.
    const question =
      caught instanceof ApiRequestError && caught.code === "uncommitted_work"
        ? "Delete the uncommitted work and archive anyway?"
        : caught instanceof ApiRequestError && caught.code.endsWith("_failed")
          ? "Archive anyway? This also deletes any uncommitted work in the copy."
          : undefined;
    if (!question) throw caught;
    const force = await confirm({
      title: "Archive failed",
      message: `${(caught as Error).message}\n\n${question}`,
      confirmLabel: "Archive anyway",
      tone: "danger",
    });
    if (!force) return undefined;
    return (await send(true)).steps.map(stepNote);
  }
}

/** What the workspace is, and rename, park, resume, and archive. */
function Details({
  workspace,
  project,
  onNotes,
}: {
  workspace: Workspace;
  project: Project | undefined;
  onNotes: (notes: Note[]) => void;
}) {
  const api = useApi();
  const [renaming, setRenaming] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  // The global `workspaces.archiveOnMerge`, the default a workspace with no override follows.
  const [setting, setSetting] = useState<boolean | undefined>();
  const { confirm, dialog } = useConfirm();

  const act = (promise: Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    return promise
      .catch((caught: unknown) => setError(message(caught)))
      .finally(() => setBusy(false));
  };

  useEffect(() => {
    api
      .get("projects/settings")
      .then((body) => parse(SettingsView, body, "settings"))
      .then((view) => {
        const entry = view.settings.find((each) => each.key === "workspaces.archiveOnMerge");
        setSetting(parse(Type.Boolean(), entry?.value, "workspaces.archiveOnMerge"));
      })
      .catch((caught: unknown) => setError(message(caught)));
  }, [api]);

  const rename = (event: SubmitEvent) => {
    event.preventDefault();
    const name = renaming?.trim();
    if (!name || name === workspace.name) {
      setRenaming(undefined);
      return;
    }
    void act(api.send("PATCH", `workspaces/${workspace.id}`, { name })).then(() =>
      setRenaming(undefined),
    );
  };

  const archive = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const notes = await archiveWorkspace(api, confirm, workspace);
      if (notes) onNotes(notes);
    } catch (caught) {
      setError(message(caught));
    } finally {
      setBusy(false);
    }
  };

  const stateTone =
    workspace.state === "active" ? "ok" : workspace.state === "parked" ? "warn" : "neutral";
  const archiveChoice =
    workspace.archiveOnMerge === undefined ? "" : workspace.archiveOnMerge ? "on" : "off";
  const followLabel =
    setting === undefined ? "Use the setting" : `Use the setting (${setting ? "on" : "off"})`;
  return (
    <CollapsibleSection title="Workspace">
      {dialog}
      <div className="flex flex-col gap-3 text-sm">
        {renaming === undefined ? (
          <div className="text-base font-medium [overflow-wrap:anywhere]">{workspace.name}</div>
        ) : (
          <form onSubmit={rename} className="flex gap-1.5">
            <Input
              aria-label="New name"
              value={renaming}
              onChange={(event) => setRenaming(event.target.value)}
              className="min-w-0 flex-1"
              autoFocus
            />
            <Button type="submit" size="md" disabled={busy || renaming.trim() === ""}>
              Save
            </Button>
          </form>
        )}
        <div className="flex flex-wrap gap-1.5">
          <Chip tone={stateTone}>{workspace.state}</Chip>
          <Chip>{ISOLATION_CHIP[workspace.isolation]}</Chip>
          {workspace.line && <Chip mono>{workspace.line}</Chip>}
        </div>
        <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
          <dt className="text-muted">Project</dt>
          <dd className="m-0 truncate">
            <a href={`#/settings/projects/${workspace.projectId}`}>
              {project?.name ?? workspace.projectId}
            </a>
          </dd>
          <dt className="text-muted">Folder</dt>
          <dd className="m-0 font-mono [overflow-wrap:anywhere]">{workspace.path}</dd>
        </dl>
        {error && <Notice tone="fail">{error}</Notice>}
        {workspace.state !== "archived" && (
          <Field label="Archive when the PR merges">
            <Select
              className="w-full"
              disabled={busy}
              value={archiveChoice}
              onChange={(event) =>
                void act(
                  api.send("PATCH", `workspaces/${workspace.id}`, {
                    archiveOnMerge: event.target.value === "" ? null : event.target.value === "on",
                  }),
                )
              }
            >
              <option value="">{followLabel}</option>
              <option value="on">On</option>
              <option value="off">Off</option>
            </Select>
          </Field>
        )}
        {workspace.state !== "archived" && (
          <div className="flex flex-wrap gap-1.5">
            {renaming === undefined ? (
              <Button size="sm" disabled={busy} onClick={() => setRenaming(workspace.name)}>
                Rename
              </Button>
            ) : (
              <Button size="sm" variant="ghost" onClick={() => setRenaming(undefined)}>
                Cancel rename
              </Button>
            )}
            {workspace.state === "active" ? (
              <Button
                size="sm"
                disabled={busy}
                onClick={() => void act(api.send("POST", `workspaces/${workspace.id}/park`))}
              >
                Park
              </Button>
            ) : (
              <Button
                size="sm"
                disabled={busy}
                onClick={() => void act(api.send("POST", `workspaces/${workspace.id}/resume`))}
              >
                Resume
              </Button>
            )}
            <Button size="sm" variant="danger" disabled={busy} onClick={() => void archive()}>
              Archive
            </Button>
          </div>
        )}
      </div>
    </CollapsibleSection>
  );
}

function orderedTabs() {
  return [{ id: "details", title: "Details", order: 0 }, ...tabs].sort((a, b) => a.order - b.order);
}

function useKnownPr({ projectId, id }: Workspace, enabled: boolean) {
  const api = useApi();
  const [known, setKnown] = useState<string>();
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    api
      .get(`workspaces/projects/${encodeURIComponent(projectId)}/status`)
      .then((body) => {
        const { workspaces } = parse(ProjectStatus, body, "project status");
        const entry = workspaces.find((item) => item.id === id);
        if (current) setKnown(entry?.prNumber !== undefined ? id : undefined);
      })
      .catch((error: unknown) => console.error(`pi-spore: project status: ${message(error)}`));
    return () => {
      current = false;
    };
  }, [api, projectId, id, enabled]);
  return known === id;
}

function RightColumn({
  workspace,
  project,
  tab,
  onTab,
  size,
  phone,
  onResize,
  onResetWidth,
  onNotes,
  onCollapse,
  target,
  chatId,
}: {
  workspace: Workspace;
  project: Project | undefined;
  tab: string;
  onTab: (tab: string) => void;
  size: PanelSize;
  phone: boolean;
  onResize: (width: number) => void;
  onResetWidth: () => void;
  onNotes: (notes: Note[]) => void;
  onCollapse: () => void;
  target?: WorkspaceTarget | undefined;
  chatId?: string | undefined;
}) {
  const choices = orderedTabs();
  const work = choices[0]?.id === "work";
  const knownPr = useKnownPr(workspace, work && tab !== "pr" && tabs.some(({ id }) => id === "pr"));
  const header = useContext(PhoneHeaderSlot);
  const inHeader = phone && header;
  const currentTab = useRef<HTMLButtonElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reveal the trigger only on open or tab change.
  useEffect(() => {
    currentTab.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [tab]);

  // The panels mount while Details is open, and again for each workspace. Each mount is a new round with no panel
  // loaded, so a late call from an earlier round finds a different number and changes nothing.
  const mounted = tab === "details" ? workspace.id : undefined;
  const [loaded, setLoaded] = useState<{
    mounted: string | undefined;
    round: number;
    ids: ReadonlySet<string>;
  }>({ mounted, round: 0, ids: new Set() });
  if (loaded.mounted !== mounted) setLoaded({ mounted, round: loaded.round + 1, ids: new Set() });
  const loading =
    mounted !== undefined &&
    (loaded.mounted !== mounted || panels.some((panel) => !loaded.ids.has(panel.id)));
  const onLoaded = (round: number, panelId: string) => () =>
    setLoaded((current) =>
      current.round !== round || current.ids.has(panelId)
        ? current
        : { ...current, ids: new Set([...current.ids, panelId]) },
    );
  const bar = (
    <div
      className={cn(
        "flex h-[54px] shrink-0 items-center pr-2",
        !inHeader && "border-b border-line",
      )}
    >
      <TabsList
        aria-label="Workspace tools"
        className="h-full min-w-0 flex-1 gap-4 overflow-x-auto border-b-0 px-4 [scrollbar-width:none] max-md:px-1"
      >
        {choices.map(
          ({ id, title }) =>
            (!work || ["work", "changes", tab].includes(id) || (id === "pr" && knownPr)) && (
              <TabsTrigger
                key={id}
                value={id}
                className="mb-0 h-full text-[13px]"
                ref={tab === id ? currentTab : undefined}
              >
                {title}
                {id === "details" && loading && <Spinner className="ml-1.5" />}
              </TabsTrigger>
            ),
        )}
      </TabsList>
      <Menu
        align="end"
        trigger={
          <Button variant="ghost" size="icon-sm" aria-label="More workspace tools">
            <Ellipsis />
          </Button>
        }
      >
        {choices.map(({ id, title }) => (
          <MenuItem
            key={id}
            current={tab === id}
            href={
              id === tab && target
                ? window.location.hash
                : workspaceDestinationHref({ workspaceId: workspace.id, chatId, tab: id })
            }
            onSelect={() => {
              if (id !== tab) onTab(id);
            }}
          >
            {title}
          </MenuItem>
        ))}
      </Menu>
      {phone ? (
        <Button variant="ghost" size="icon-sm" aria-label="Back" onClick={closePane}>
          <X />
        </Button>
      ) : (
        <Tooltip label="Hide details" side="bottom">
          <Button variant="ghost" size="icon-sm" aria-label="Hide details" onClick={onCollapse}>
            <PanelRightClose />
          </Button>
        </Tooltip>
      )}
    </div>
  );
  return (
    <aside
      aria-label="Workspace details"
      style={phone ? undefined : { width: size.width }}
      className={cn(
        "relative flex shrink-0 flex-col border-l border-line bg-panel",
        phone && "absolute inset-0 z-40 border-l-0 pb-[env(safe-area-inset-bottom)]",
      )}
    >
      {!phone && (
        <ResizeHandle
          label="Resize the details"
          {...size}
          grow={-1}
          onChange={onResize}
          onReset={onResetWidth}
        />
      )}
      <Tabs value={tab} onValueChange={onTab} className="min-h-0 flex-1">
        {inHeader ? <PhoneHeader title={bar} /> : bar}
        <TabsContent value="details" className="overflow-y-auto">
          {loading && (
            <div role="status" className="flex items-center gap-2 px-4 py-2 text-sm text-muted">
              <Spinner /> Loading workspace
            </div>
          )}
          {/* Keyed by id, so a rename or error of one workspace does not carry over to the next. */}
          <Details key={workspace.id} workspace={workspace} project={project} onNotes={onNotes} />
          {[...panels]
            .sort((a, b) => a.order - b.order)
            .map((panel) => (
              // Keyed by workspace too, so a panel's state and late answers do not carry over to the next one.
              <panel.component
                key={`${panel.id}:${workspace.id}`}
                workspace={workspace}
                onLoaded={onLoaded(loaded.round, panel.id)}
              />
            ))}
        </TabsContent>
        {tabs.map((extra) => (
          <TabsContent key={extra.id} value={extra.id} className="flex flex-col">
            <extra.component
              key={workspace.id}
              workspace={workspace}
              target={target}
              chatId={chatId}
            />
          </TabsContent>
        ))}
      </Tabs>
    </aside>
  );
}

function WorkspaceDirectory({
  projects,
  workspaces,
  projectId,
  archive,
  graph,
}: {
  projects: Project[];
  workspaces: Workspace[];
  projectId: string | undefined;
  archive: (workspace: Workspace) => void;
  graph: boolean;
}) {
  const [archived, setArchived] = useStoredFlag("pi-spore.workspaces.archived", false);
  const statuses = useStatus(workspaces);
  const runs = useRuns();
  const groups = navigation(projects, workspaces, statuses, runs);
  const filter = projectId ? `/in/${encodeURIComponent(projectId)}` : "";
  const href = `#/workspaces${filter}`;
  const title = projectId
    ? (projects.find((project) => project.id === projectId)?.name ?? projectId)
    : "All workspaces";
  const Landing = graph && landing?.component;
  return (
    <div
      className={cn(
        "h-full",
        Landing
          ? "flex flex-col"
          : "overflow-y-auto px-4 max-[22rem]:px-3 pb-[max(1rem,env(safe-area-inset-bottom))]",
      )}
    >
      <div
        className={cn(
          "mx-auto w-full max-w-[795px]",
          Landing ? "px-4 pt-2" : "pt-10 max-md:pt-4 max-[22rem]:pt-3",
        )}
      >
        <div className={cn("flex items-center gap-2", !Landing && "mb-6 max-md:mb-4")}>
          <h1
            title={title}
            className="min-w-0 flex-1 truncate text-[22px] font-semibold tracking-tight max-md:text-base"
          >
            {title}
          </h1>
          {projectId && (
            <Button
              variant="ghost"
              size="icon"
              aria-label="Show all projects"
              title="Show all projects"
              asChild
            >
              <a href={Landing ? "#/workspaces?view=graph" : "#/workspaces"}>
                <X />
              </a>
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="max-md:min-h-9 max-md:min-w-9"
            aria-label="New workspace"
            title="New workspace"
            asChild
          >
            <a href={`#/workspaces/new${filter}`}>
              <Plus />
            </a>
          </Button>
          {landing && (
            <Button asChild className="h-[34px] bg-panel px-3 text-xs max-md:min-h-9">
              <a
                href={Landing ? href : `${href}?view=graph`}
                aria-label={Landing ? "Workspace list" : landing.label}
              >
                {Landing ? (
                  <>
                    <Layers />
                    List
                  </>
                ) : (
                  <>
                    <landing.icon />
                    Graph
                  </>
                )}
              </a>
            </Button>
          )}
        </div>
        {!Landing && (
          <>
            {projects.length === 0 && (
              <Button asChild variant="primary">
                <a href="#/settings/projects">Add a project</a>
              </Button>
            )}
            <WorkspaceGroups
              groups={groups}
              projects={projects}
              workspaces={workspaces}
              statuses={statuses}
              projectId={projectId}
              archived={archived}
              archive={archive}
            />
            {(archived ||
              workspaces.some(
                (w) => w.state === "archived" && (!projectId || w.projectId === projectId),
              )) && (
              <Checkbox
                label="Show archived"
                checked={archived}
                onChange={(event) => setArchived(event.target.checked)}
              />
            )}
          </>
        )}
      </div>
      {Landing && (
        <div className="min-h-0 flex-1">
          <Landing projectId={projectId} />
        </div>
      )}
    </div>
  );
}

function ChatAncestors({
  project,
  workspace,
  workspaces,
}: {
  project: string;
  workspace: Workspace;
  workspaces: readonly Workspace[];
}) {
  const run = useRuns()?.runs?.find(
    (run) =>
      run.projectId === workspace.projectId &&
      run.lanes.some((lane) => lane.workspaceId === workspace.id),
  );
  const parent = run && workspaces.find((item) => item.id === run.workspaceId);
  const link = (href: string, name: string) => (
    <>
      <a href={href} title={name} className="truncate text-muted no-underline hover:text-fg">
        {name}
      </a>
      <span aria-hidden="true" className="text-muted/60">
        /
      </span>
    </>
  );
  return (
    <>
      {link(projectAgentHref(workspace.projectId), project)}
      {parent && link(`#/workspaces/${encodeURIComponent(parent.id)}`, parent.name)}
    </>
  );
}

function WorkspacesView({
  params,
  create = false,
}: {
  params: Readonly<Record<string, string>>;
  create?: boolean;
}) {
  const api = useApi();
  const selectedId = params.workspaceId;
  const projectId = params.projectId;
  const { projects = [], workspaces, error } = useWorkspaceLists();
  const [notes, setNotes] = useState<Note[]>([]);
  const { confirm, dialog } = useConfirm();
  const list = useContext(SidebarWidth);
  const [rightOpen, setRightOpen] = useStoredFlag("pi-spore.workspaces.details", true);
  const windowWidth = useWindowWidth();
  const defaults = defaultWidths(windowWidth);
  const [rightWidth, setRightWidth] = useStoredWidth(
    "pi-spore.workspaces.details-width",
    defaults.right,
  );
  const header = useContext(PhoneHeaderSlot);
  const phone = usePhone();
  const hash = useLocationHash();
  const routeTarget = readWorkspaceTarget(hash);

  // Notes belong to the workspace they were made for.
  // biome-ignore lint/correctness/useExhaustiveDependencies: clears on selection change only
  useEffect(() => setNotes([]), [selectedId]);

  const workspace = workspaces?.find((candidate) => candidate.id === selectedId);
  const project = projects.find((candidate) => candidate.id === workspace?.projectId);
  useEffect(() => {
    if (workspace?.planner)
      window.location.replace(projectAgentHref(workspace.projectId, params.chatId));
  }, [workspace, params.chatId]);
  const details = workspace !== undefined && !workspace.planner;
  const paneTabs = details ? orderedTabs() : [];
  const requestedTab = paneTabs.find((candidate) => candidate.id === routeTarget.tab)?.id;
  const tab = requestedTab ?? paneTabs[0]?.id ?? "details";
  useEffect(() => {
    if (!phone && details && routeTarget.tab !== undefined) setRightOpen(true);
  }, [phone, details, routeTarget.tab, setRightOpen]);
  const shown = phone
    ? phonePane({
        pane: routeTarget.tab === "work" ? tab : routeTarget.tab,
        tabIds: paneTabs.map((candidate) => candidate.id),
        hasWorkspace: workspace !== undefined,
      })
    : "main";
  const target = requestedTab ? routeTarget.target : undefined;
  const wide = tabs.find((candidate) => candidate.id === tab)?.wide === true;
  const layout = layoutPanels({
    window: windowWidth,
    list,
    right: !details ? "absent" : rightOpen ? rightWidth : "closed",
    wide,
  });

  const trigger = useRef<HTMLButtonElement>(null);
  const toolOpen = typeof shown === "object";
  useEffect(() => {
    if (toolOpen) return () => trigger.current?.focus();
  }, [toolOpen]);

  if (workspace?.planner) return null;

  const tools = phone && details && (
    <>
      <MenuLabel>Workspace tools</MenuLabel>
      {paneTabs.map(({ id, title }) => (
        <MenuItem
          key={id}
          href={workspaceDestinationHref({
            workspaceId: workspace.id,
            chatId: params.chatId,
            tab: id,
          })}
          onSelect={() => openPane(id)}
        >
          <span className="flex-1">{title}</span>
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted" />
        </MenuItem>
      ))}
    </>
  );
  let middle: ReactNode;
  if (selectedId && workspaces && !workspace) {
    middle = (
      <EmptyState icon={Layers} title="No such workspace">
        It may have been removed. Pick one from the list.
      </EmptyState>
    );
  } else if (workspace) {
    middle = Main ? (
      <Main
        workspace={workspace}
        phoneDestinations={
          phone ? (
            <PhoneDestinations />
          ) : (
            project &&
            workspaces && (
              <ChatAncestors
                project={projectName(project, projects)}
                workspace={workspace}
                workspaces={workspaces}
              />
            )
          )
        }
        {...(tools && { phoneTools: { items: tools, trigger } })}
        {...(params.chatId ? { chatId: params.chatId } : {})}
      />
    ) : (
      <EmptyState icon={Layers} title={workspace.name}>
        No module shows a workspace here.
      </EmptyState>
    );
  } else if (selectedId) {
    middle = null;
  } else if (!create) {
    middle = !workspaces ? (
      <p className="p-4 text-muted">Loading workspaces…</p>
    ) : (
      <WorkspaceDirectory
        projects={projects}
        workspaces={workspaces}
        projectId={projectId}
        graph={new URLSearchParams(hash.split("?")[1]).get("view") === "graph"}
        archive={(target) =>
          void archiveWorkspace(api, confirm, target).then(
            (result) => result && setNotes(result),
            (caught: unknown) => setNotes([{ text: message(caught), error: true }]),
          )
        }
      />
    );
  } else if (projects.length === 0) {
    middle = (
      <EmptyState
        icon={Layers}
        title="No projects yet"
        action={
          <Button variant="primary" asChild>
            <a href="#/settings/projects">Add a project</a>
          </Button>
        }
      >
        A workspace is a copy of a project for one piece of work. Add a project first.
      </EmptyState>
    );
  } else {
    middle = (
      <div className="flex h-full items-start justify-center overflow-y-auto px-6 py-10">
        <CreateForm
          projects={projects}
          projectId={projectId}
          onCreated={(result) => {
            window.location.hash = `#/workspaces/${result.workspace.id}`;
            // After the hash change, so the selection change does not clear them.
            setTimeout(() => setNotes(createdNotes(result)), 0);
          }}
        />
      </div>
    );
  }

  const selectTab = (next: string) => {
    if (routeTarget.tab !== undefined || routeTarget.target !== undefined) switchPane(next);
    else openPane(next);
  };

  return (
    <div className={cn("flex h-full min-h-0", phone && "relative")}>
      {dialog}
      <div className="flex min-w-0 flex-1 flex-col" inert={toolOpen}>
        {error && <Notice tone="fail">{error}</Notice>}
        {notes.length > 0 && (
          <div className="flex shrink-0 flex-col gap-1.5 border-b border-line px-4 py-3">
            {notes.map((note) => (
              <Notice key={note.text} tone={note.error ? "fail" : "warn"}>
                {note.text}
              </Notice>
            ))}
            <div>
              <Button size="sm" variant="ghost" onClick={() => setNotes([])}>
                Dismiss
              </Button>
            </div>
          </div>
        )}
        <div className="min-h-0 flex-1">
          <PhoneHeaderSlot value={toolOpen ? null : header}>{middle}</PhoneHeaderSlot>
        </div>
      </div>
      {phone && workspace && details && typeof shown === "object" && (
        <RightColumn
          workspace={workspace}
          project={project}
          tab={shown.tab}
          onTab={switchPane}
          size={layout.right}
          target={target}
          chatId={params.chatId}
          phone
          onResize={setRightWidth}
          onResetWidth={() => setRightWidth(defaults.right)}
          onNotes={setNotes}
          onCollapse={() => setRightOpen(false)}
        />
      )}
      {!phone &&
        workspace &&
        details &&
        (rightOpen ? (
          <RightColumn
            workspace={workspace}
            project={project}
            tab={tab}
            onTab={selectTab}
            size={layout.right}
            target={target}
            chatId={params.chatId}
            phone={false}
            onResize={setRightWidth}
            onResetWidth={() => setRightWidth(defaults.right)}
            onNotes={setNotes}
            onCollapse={() => setRightOpen(false)}
          />
        ) : (
          <div className="flex w-10 shrink-0 flex-col items-center border-l bg-panel py-2">
            <Tooltip label="Show details" side="left">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Show details"
                onClick={() => setRightOpen(true)}
              >
                <PanelRightOpen />
              </Button>
            </Tooltip>
          </div>
        ))}
    </div>
  );
}

async function loadProjects(api: ApiClient) {
  return parse(ProjectList, await api.get("projects"), "project list").projects;
}

function useWorkspaceLists(externalView = false, refreshKey?: string) {
  const api = useApi();
  const { data: projects, error } = useAgentRead(loadProjects, externalView, refreshKey);
  const [workspaces, setWorkspaces] = useState<Workspace[]>();
  useEffect(() => {
    if (externalView) return;
    return api.subscribe("workspaces:list", (event) => {
      setWorkspaces((current) => reduceWorkspaceList(current ?? [], event));
    });
  }, [api, externalView]);
  return { projects, workspaces, error };
}

function orderVisitedProjects(
  projects: readonly Project[] | undefined,
  visits: readonly string[],
): readonly Project[] | undefined {
  if (!projects) return undefined;
  const byId = new Map(projects.map((project) => [project.id, project]));
  const ordered: Project[] = [];
  for (const id of visits) {
    const project = byId.get(id);
    if (!project) continue;
    ordered.push(project);
    byId.delete(id);
  }
  return [...ordered, ...byId.values()];
}

function useProjectAgentData(refreshKey?: string) {
  const { projects, workspaces, error } = useWorkspaceLists(false, refreshKey);
  const visits = useProjectAgentVisits();
  const ordered = useMemo(() => orderVisitedProjects(projects, visits), [projects, visits]);
  return { projects: ordered, workspaces, error };
}

function useNavigation() {
  const { projects, workspaces, error } = useProjectAgentData(useLocationHash());
  const statuses = useStatus(workspaces ?? []);
  const source = useRuns();
  const groups = useMemo(() => {
    if (!projects || !workspaces || (source && !source.runs)) return undefined;
    return navigation(projects, workspaces, statuses, source);
  }, [projects, workspaces, statuses, source]);
  return { groups, error };
}

function WorkspaceSidebar({ children }: { children: (content: SidebarContent) => ReactNode }) {
  const { groups, error } = useNavigation();
  return (
    <NavigationSidebar groups={groups} projectError={error} external={external}>
      {children}
    </NavigationSidebar>
  );
}

function useProjectAgentResumeHref(): string {
  const hash = useLocationHash();
  const { data: projects, error } = useAgentRead(loadProjects, false, hash);
  const visits = useProjectAgentVisits();
  const resume = useExternalVisit();
  const agents = useAgentRead(
    resume && resume !== "#/project-agents" ? external?.list : undefined,
    false,
    `${hash}:${resume}`,
  );
  if (resume !== undefined) {
    const match = agents.data?.find((agent) => externalHref(agent) === resume);
    return !error && !agents.error && match && projects?.some((p) => p.id === match.projectId)
      ? externalHref(match)
      : "#/project-agents";
  }
  const last = visits[0];
  if (error || !last || !projects?.some((project) => project.id === last))
    return "#/project-agents";
  return projectAgentHref(last);
}

function ProjectAgentsPage({
  params,
  memory = false,
}: {
  params: Readonly<Record<string, string>>;
  memory?: boolean;
}) {
  const lists = useWorkspaceLists(!!params.assistantId);
  return (
    <ProjectAgents
      key={params.projectId}
      {...lists}
      external={external}
      params={params}
      Main={Main}
      Memory={Memory}
      memory={memory}
    />
  );
}

/** `#/workspaces/new` and `#/workspaces/new/in/<project>`. */
const NEW_PAGE_PATH = "/workspaces/new";

/**
 * One page component keeps creation notes across the redirect to the new workspace.
 */
function WorkspacesPage({ params }: { params: Readonly<Record<string, string>> }) {
  const { path } = splitHash(window.location.hash);
  return (
    <WorkspacesView
      params={params}
      create={path === NEW_PAGE_PATH || path.startsWith(`${NEW_PAGE_PATH}/`)}
    />
  );
}

export const workspacesWeb: WebModule = {
  id: "workspaces",
  requires: ["projects"],
  core: true,
  setup(host) {
    host.provide(WorkspaceViewKey, {
      addPanel: (panel) => {
        if (panels.some((existing) => existing.id === panel.id))
          throw new Error(`Workspace panel "${panel.id}" is added twice`);
        panels.push(panel);
      },
      addTab: (tab) => {
        if (tab.id === "details" || tabs.some((existing) => existing.id === tab.id))
          throw new Error(`Workspace tab "${tab.id}" is added twice`);
        tabs.push(tab);
      },
      setMain: (component) => {
        if (Main) throw new Error("The workspace main pane is set twice");
        Main = component;
      },
      setMemory: (component) => {
        if (Memory) throw new Error("The Project Agent memory pane is set twice");
        Memory = component;
      },
      setExternalAgents: (view) => {
        if (external) throw new Error("The external agent view is set twice");
        external = view;
      },
      setLanding: (component, button) => {
        if (landing) throw new Error("The workspaces landing page is set twice");
        landing = { component, ...button };
      },
      setStatus: (hook) => {
        if (useStatus !== noStatus) throw new Error("The workspace status source is set twice");
        useStatus = hook;
      },
      setRuns: (hook) => {
        if (useRuns !== noRuns) throw new Error("The workspace runs source is set twice");
        useRuns = hook;
      },
      useNavigation: () => useNavigation().groups,
      CreateForm,
      useProjectAgentData,
    });
    const agents: ShellPage = {
      path: "/project-agents",
      title: "Project Agents",
      rail: { order: 15, icon: Bot, useHref: useProjectAgentResumeHref },
      sidebar: WorkspaceSidebar,
      component: ProjectAgentsPage,
    };
    host.addPage(agents);
    host.addPage({
      path: "/project-agents/external/:assistantId/:projectId/:grantId",
      title: "Agents",
      component: ({ params }) => <ProjectAgentsPage key={JSON.stringify(params)} params={params} />,
    });
    host.addPage({
      path: "/project-agents/:projectId",
      title: "Project Agent",
      component: ProjectAgentsPage,
    });
    for (const path of [
      "/project-agents/:projectId/memory",
      "/project-agents/:projectId/chats/:chatId/memory",
    ]) {
      host.addPage({
        path,
        title: "Project Agent",
        component: (props) => <ProjectAgentsPage {...props} memory />,
      });
    }
    host.addPage({
      path: "/project-agents/:projectId/chats/:chatId",
      title: "Project Agent",
      component: ProjectAgentsPage,
    });
    host.addPage({
      path: "/workspaces",
      title: "Workspaces",
      rail: { order: 3, icon: Layers },
      component: WorkspacesPage,
    });
    host.addPage({
      path: "/workspaces/in/:projectId",
      title: "Workspaces",
      component: WorkspacesPage,
    });
    host.addPage({
      path: NEW_PAGE_PATH,
      title: "New workspace",
      component: WorkspacesPage,
    });
    host.addPage({
      path: `${NEW_PAGE_PATH}/in/:projectId`,
      title: "New workspace",
      component: WorkspacesPage,
    });
    // The router takes the first match, so the new workspace pages must come before this one: `new` is not an id.
    host.addPage({
      path: "/workspaces/:workspaceId",
      title: "Workspace",
      component: WorkspacesPage,
    });
    host.addPage({
      path: "/workspaces/:workspaceId/chats/:chatId",
      title: "Workspace",
      component: WorkspacesPage,
    });
  },
};
