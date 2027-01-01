import {
  SettingsModelsContext,
  useApi,
  useModelChoices,
  type WebModule,
} from "@pi-spore/module-api";
import {
  Project,
  ProjectList,
  parse,
  SettingEntry,
  SettingsView,
  type Workspace,
  WorkspaceList,
} from "@pi-spore/shared";
import {
  Button,
  Chip,
  EmptyState,
  Field,
  Input,
  Notice,
  Page,
  PageHeader,
  Panel,
  PanelHeader,
  Select,
  Table,
  TableCell,
  TableHead,
  useConfirm,
} from "@pi-spore/ui";
import { Bot, ChevronRight, FolderGit2, Settings } from "lucide-react";
import { type SubmitEvent, useCallback, useEffect, useRef, useState } from "react";
import Type from "typebox";
import { errorText, SettingsTable, useSaveSetting } from "./setting-row.js";
import { SettingsPageKey, type SettingsSection } from "./web-contract.js";

export * from "./web-contract.js";

const sections: SettingsSection[] = [];
const links = [{ path: "/settings/projects", title: "Projects", icon: FolderGit2 }];

const ConfigBody = Type.Object({
  warnings: Type.Array(Type.String()),
  settings: Type.Array(SettingEntry),
});
const ProjectBody = Type.Object({ project: Project });

function TraitChips({ project }: { project: Project }) {
  return (
    <span className="flex flex-wrap gap-1">
      {project.traits.map((trait) => (
        <Chip key={trait.id} tone="accent" mono>
          {trait.detail ? `${trait.id} ${trait.detail}` : trait.id}
        </Chip>
      ))}
    </span>
  );
}

function ProjectsRedirect() {
  useEffect(() => {
    window.location.replace(window.location.hash.replace(/^#\/*projects/, "#/settings/projects"));
  }, []);
  return null;
}

function ProjectsPage() {
  const api = useApi();
  const [projects, setProjects] = useState<Project[] | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [path, setPath] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    api
      .get("projects")
      .then((body) => setProjects(parse(ProjectList, body, "project list").projects))
      .catch((caught: unknown) => setError(String(caught)));
  }, [api]);
  useEffect(load, [load]);

  const add = (event: SubmitEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    api
      .send("POST", "projects", {
        path: path.trim(),
        ...(name.trim() ? { name: name.trim() } : {}),
      })
      .then(() => {
        setPath("");
        setName("");
        load();
      })
      .catch((caught: unknown) =>
        setError(caught instanceof Error ? caught.message : String(caught)),
      )
      .finally(() => setBusy(false));
  };

  return (
    <Page>
      <PageHeader title="Projects" above={<a href="#/settings">Settings</a>} />
      <Panel>
        <PanelHeader title="Add a project" />
        <form className="flex flex-wrap items-end gap-3" onSubmit={add}>
          <Field
            label="Folder (absolute path)"
            className="min-w-80 flex-1 max-md:min-w-0 max-md:basis-full"
          >
            <Input
              value={path}
              onChange={(event) => setPath(event.target.value)}
              placeholder="/home/you/code/game"
              className="font-mono"
            />
          </Field>
          <Field label="Name (optional)">
            <Input value={name} onChange={(event) => setName(event.target.value)} />
          </Field>
          <Button variant="primary" type="submit" disabled={busy || path.trim() === ""}>
            Add project
          </Button>
        </form>
      </Panel>
      {error && <Notice tone="fail">{error}</Notice>}
      {projects === undefined && !error && <p className="text-muted">Loading...</p>}
      {projects?.length === 0 && (
        <EmptyState icon={FolderGit2} title="No projects yet">
          Add a Git checkout or a folder above.
        </EmptyState>
      )}
      {projects && projects.length > 0 && (
        <Table>
          <thead>
            <tr>
              <TableHead>Name</TableHead>
              <TableHead>Kind</TableHead>
              <TableHead>Detected</TableHead>
              <TableHead>Path</TableHead>
            </tr>
          </thead>
          <tbody>
            {projects.map((project) => (
              <tr key={project.id}>
                <TableCell>
                  <a href={`#/settings/projects/${project.id}`}>{project.name}</a>
                </TableCell>
                <TableCell>
                  <Chip mono>{project.vcs}</Chip>
                </TableCell>
                <TableCell>
                  {project.traits.length === 0 ? (
                    <span className="text-muted">-</span>
                  ) : (
                    <TraitChips project={project} />
                  )}
                </TableCell>
                <TableCell>
                  <code className="text-muted">{project.path}</code>
                </TableCell>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Page>
  );
}

function ProjectPage({ params }: { params: Readonly<Record<string, string>> }) {
  const api = useApi();
  const { confirm, dialog } = useConfirm();
  const id = params.id ?? "";
  const [project, setProject] = useState<Project | undefined>();
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    api
      .get(`projects/${id}`)
      .then((body) => setProject(parse(ProjectBody, body, "project").project))
      .catch((caught: unknown) => setError(String(caught)));
  }, [api, id]);
  const loaded = useLatestLoad(
    useCallback(
      () =>
        api.get(`projects/${id}/config`).then((body) => parse(ConfigBody, body, "project config")),
      [api, id],
    ),
  );
  const config = loaded.data;
  const settings = useSaveSetting(`projects/${id}/settings`, loaded.load);

  const remove = async () => {
    if (!project) return;
    const yes = await confirm({
      title: "Unregister project?",
      message: `Unregister ${project.name}? Its files stay where they are.`,
      confirmLabel: "Unregister",
      tone: "danger",
    });
    if (!yes) return;
    api
      .send("DELETE", `projects/${project.id}`)
      .then(() => {
        window.location.hash = "#/settings/projects";
      })
      .catch((caught: unknown) =>
        setError(caught instanceof Error ? caught.message : String(caught)),
      );
  };

  return (
    <Page>
      <PageHeader
        title={project?.name ?? "Project"}
        above={
          <>
            <a href="#/settings">Settings</a> / <a href="#/settings/projects">Projects</a>
          </>
        }
      >
        {project && (
          <>
            <Button variant="primary" asChild>
              <a href={`#/workspaces/in/${project.id}`}>Workspaces</a>
            </Button>
            <Button variant="danger" onClick={() => void remove()}>
              Unregister
            </Button>
          </>
        )}
      </PageHeader>
      {dialog}
      {settings.dialog}
      {error && <Notice tone="fail">{error}</Notice>}
      {loaded.error && <Notice tone="fail">{loaded.error}</Notice>}
      {project && (
        <div className="flex flex-wrap items-center gap-2">
          <Chip mono>{project.vcs}</Chip>
          <TraitChips project={project} />
          <code className="text-muted [overflow-wrap:anywhere]">{project.path}</code>
        </div>
      )}
      {config && (
        <Panel>
          <PanelHeader title="Settings" />
          <div className="flex flex-col gap-3">
            {config.warnings.map((warning) => (
              <Notice key={warning} tone="warn">
                {warning}
              </Notice>
            ))}
            <SettingsTable
              entries={config.settings}
              save={settings.save}
              stale={loaded.error !== undefined}
            />
            <p className="m-0 text-sm text-muted">
              Edit and Reset save to <code>.pi-spore/config.local.toml</code> (yours only). They
              never write <code>.pi-spore/config.toml</code> (committed).
            </p>
          </div>
        </Panel>
      )}
    </Page>
  );
}

/**
 * Loads with `fetch` now and on each `load()`. An answer that a newer load replaced never shows, and the promise ends
 * once the newest answer shows, so a row stays busy until it sees its own change. It rejects when the newest load
 * fails, so a save does not count as done while the page still shows the old value.
 */
function useLatestLoad<T>(fetch: () => Promise<T>): {
  data: T | undefined;
  error: string | undefined;
  load: () => Promise<void>;
} {
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<string | undefined>();
  const latest = useRef<Promise<void>>(undefined);
  const load = useCallback(() => {
    const run: Promise<void> = fetch()
      .then(
        (value) => {
          if (latest.current !== run) return;
          setData(value);
          setError(undefined);
        },
        (caught: unknown) => {
          if (latest.current !== run) return;
          setError(errorText(caught));
          throw caught;
        },
      )
      .then(() => (latest.current === run ? undefined : latest.current));
    latest.current = run;
    return run;
  }, [fetch]);
  // The first load's error shows through `error`.
  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);
  return { data, error, load };
}

function WorkspaceSettingsPanel() {
  const api = useApi();
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [picked, setPicked] = useState("");
  const [view, setView] = useState<SettingsView | undefined>();
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    api
      .get("workspaces?state=active")
      .then((body) => setWorkspaces(parse(WorkspaceList, body, "workspace list").workspaces))
      .catch((caught: unknown) => setError(errorText(caught)));
  }, [api]);

  // The cleanup drops the answer of an earlier pick, so a slow request cannot show under a later one.
  useEffect(() => {
    setView(undefined);
    setError(undefined);
    if (!picked) return;
    let current = true;
    api
      .get(`workspaces/${picked}/settings`)
      .then((body) => {
        if (current) setView(parse(SettingsView, body, "workspace settings"));
      })
      .catch((caught: unknown) => {
        if (current) setError(errorText(caught));
      });
    return () => {
      current = false;
    };
  }, [api, picked]);

  return (
    <Panel>
      <PanelHeader title="Workspace settings" />
      <div className="flex flex-col gap-3">
        <Select
          value={picked}
          onChange={(event) => setPicked(event.target.value)}
          aria-label="Workspace"
        >
          <option value="">Pick a workspace</option>
          {workspaces.map((workspace) => (
            <option key={workspace.id} value={workspace.id}>
              {workspace.name}
            </option>
          ))}
        </Select>
        {error && <Notice tone="fail">{error}</Notice>}
        {picked && !view && !error && <p className="text-muted">Loading...</p>}
        {view && <SettingsTable entries={view.settings} />}
        <p className="m-0 text-sm text-muted">
          A workspace or run gets an override when it is made, with <code>--set key=value</code> in
          the CLI. It beats every file. Workspace settings are fixed when the workspace is made, so
          this list is read-only.
        </p>
      </div>
    </Panel>
  );
}

function SettingsPage() {
  const api = useApi();
  const {
    data: view,
    error,
    load,
  } = useLatestLoad(
    useCallback(
      () => api.get("projects/settings").then((body) => parse(SettingsView, body, "settings")),
      [api],
    ),
  );
  const settings = useSaveSetting("projects/settings", load);
  const models = useModelChoices({ settings: true });
  const modelsError = models.error;

  return (
    <Page>
      <PageHeader title="Settings" />
      {links.map(({ path, title, icon: Icon }) => (
        <a
          key={path}
          href={`#${path}`}
          className="flex items-center gap-3 rounded-xl border border-line bg-panel px-4 py-3 font-medium text-fg hover:bg-raised"
        >
          <Icon aria-hidden="true" className="size-5 text-accent-strong" />
          {title}
          <ChevronRight aria-hidden="true" className="ml-auto size-4 text-muted" />
        </a>
      ))}
      {settings.dialog}
      <SettingsModelsContext value={models}>
        <Panel>
          <PanelHeader title="Global settings" />
          <div className="flex flex-col gap-3">
            {error && <Notice tone="fail">{error}</Notice>}
            {modelsError && (
              <Notice tone="warn">
                Could not load the model list: {modelsError}. Reload Settings before saving Pi
                models or local targets. Native-only ladders and role pins still work.
              </Notice>
            )}
            {!view && !error && <p className="text-muted">Loading...</p>}
            {view && (
              <div className="flex flex-col gap-1 rounded-md border border-line p-3 text-sm [overflow-wrap:anywhere]">
                <strong>Pipeline routing</strong>
                <span>
                  Rungs default to Pi. Native routes need an explicit runtime in a user pipeline’s{" "}
                  <code>runtimes</code> list. Order the ladders by preference; later plans may cost
                  money. A role pin never falls back.
                </span>
                {view.latestStage && <span>Last stage decision: {view.latestStage}</span>}
                <a className="text-accent-strong" href="#/usage">
                  See decisions and skipped routes in Usage
                </a>
              </div>
            )}
            {view && (
              <SettingsTable
                entries={view.settings}
                save={settings.save}
                stale={error !== undefined}
              />
            )}
            <p className="m-0 text-sm text-muted">
              Edit and Reset save to <code>~/.pi-spore/settings.json</code>. Reset removes the key,
              so the default applies. A project can also set some keys on its own page; a later
              source wins. The <code>agents.*</code> and <code>server.*</code> keys apply after a
              restart.
            </p>
          </div>
        </Panel>
        {[...sections]
          .sort((a, b) => a.order - b.order)
          .map(({ id, component: Section }) => Section && <Section key={id} />)}
      </SettingsModelsContext>
      <WorkspaceSettingsPanel />
    </Page>
  );
}

export const projectsWeb: WebModule = {
  id: "projects",
  requires: [],
  core: true,
  setup(host) {
    host.provide(SettingsPageKey, {
      addSection: (section) => {
        if (sections.some((existing) => existing.id === section.id))
          throw new Error(`Settings section "${section.id}" is added twice`);
        sections.push(section);
      },
      addExternalAgentsPage: (ExternalAgents) => {
        const page = { path: "/settings/external-agents", title: "External agents" };
        links.push({ ...page, icon: Bot });
        host.addPage({
          ...page,
          component: () => (
            <ExternalAgents>
              {sections.map(({ id, externalAgentLink: Link }) => Link && <Link key={id} />)}
            </ExternalAgents>
          ),
        });
      },
    });
    host.addPage({ path: "/projects", title: "Projects", component: ProjectsRedirect });
    host.addPage({ path: "/projects/:id", title: "Project", component: ProjectsRedirect });
    host.addPage({ path: "/settings/projects", title: "Projects", component: ProjectsPage });
    host.addPage({ path: "/settings/projects/:id", title: "Project", component: ProjectPage });
    host.addPage({
      path: "/settings",
      title: "Settings",
      rail: { order: 90, icon: Settings },
      component: SettingsPage,
    });
  },
};
