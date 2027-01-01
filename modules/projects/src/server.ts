import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { ApiError, type ServerModule } from "@pi-spore/module-api";
import {
  DEFAULT_SETTINGS,
  DEFAULT_TIERS,
  type RouterSettings,
  readRecords,
  resolveSettings,
  routerSettingEntries,
  thinkingLevelIssue,
} from "@pi-spore/router";
import {
  AddProjectRequest,
  type AgentModel,
  type Project,
  type ProjectConfigView,
  type ProjectLines,
  type ProjectTrait,
  parseJsonBody,
  SaveSettingRequest,
  type SaveSettingResponse,
  type SettingEntry,
  slugify,
  type ThinkingLevel,
} from "@pi-spore/shared";
import { resolveConfig } from "./config.js";
import {
  type Projects,
  ProjectsKey,
  type RemovalGuard,
  type ResolvedProjectConfig,
  type TraitDefinition,
  type VcsProvider,
} from "./contract.js";
import { declareSettings } from "./settings.js";

export * from "./contract.js";

const MIGRATIONS = [
  `CREATE TABLE projects_projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    path TEXT NOT NULL UNIQUE,
    vcs TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
];

interface Row {
  id: string;
  name: string;
  slug: string;
  path: string;
  vcs: string;
  created_at: number;
}

function checkThinking(key: string, settings: RouterSettings, models: AgentModel[]) {
  const issues: string[] = [];
  const check = (path: string, model: string, thinking: ThinkingLevel) => {
    const levels = models.find((m) => `${m.provider}/${m.id}` === model)?.thinkingLevels;
    if (!levels?.length) return;
    const issue = thinkingLevelIssue(path, model, thinking, levels);
    if (issue) issues.push(issue);
  };
  if (key === "router.ladders") {
    settings.ladders.forEach(({ rungs }, i) => {
      rungs.forEach(({ runtime, model, thinking }, j) => {
        if (!runtime || runtime === "pi") check(`${key}[${i}].rungs[${j}]`, model, thinking);
      });
    });
  } else if (key === "router.stageRoles") {
    for (const [role, { runtime, model, thinking }] of Object.entries(settings.stageRoles))
      if (!runtime || runtime === "pi") check(`${key}.${role}`, model, thinking);
  } else {
    settings.localTargets.forEach(({ model, thinking }, i) => {
      check(`${key}[${i}]`, model, thinking);
    });
  }
  if (issues.length) throw new Error(issues.join("; "));
}

export const projectsModule: ServerModule = {
  id: "projects",
  requires: [],
  core: true,
  setup(host) {
    host.store.migrate("projects", MIGRATIONS);
    const keys = declareSettings(host.settings);
    let listModels: (() => Promise<AgentModel[]>) | undefined;
    let checkSelection: ((ref: string) => void) | undefined;
    const providers: VcsProvider[] = [];
    const traits: TraitDefinition[] = [];
    const guards: RemovalGuard[] = [];

    const detectTraits = async (path: string): Promise<ProjectTrait[]> => {
      const found = await Promise.all(traits.map((trait) => trait.detect(path)));
      return found.filter((trait): trait is ProjectTrait => trait !== undefined);
    };

    const registration = (row: Row) => ({
      id: row.id,
      name: row.name,
      slug: row.slug,
      path: row.path,
      vcs: row.vcs,
      createdAt: row.created_at,
    });
    const withTraits = async (project: Omit<Project, "traits">): Promise<Project> => ({
      ...project,
      traits: await detectTraits(project.path),
    });

    const providerOf = (kind: string): VcsProvider => {
      const provider = providers.find((candidate) => candidate.kind === kind);
      if (!provider) {
        throw new ApiError(
          503,
          "vcs_unavailable",
          `No VCS provider "${kind}" is enabled for this project`,
        );
      }
      return provider;
    };

    const projects: Projects = {
      registerModels(list, check) {
        if (listModels) throw new Error("Model catalog is registered twice");
        listModels = list;
        checkSelection = check;
      },
      registerVcs(provider) {
        if (providers.some((existing) => existing.kind === provider.kind)) {
          throw new Error(`VCS provider "${provider.kind}" is registered twice`);
        }
        providers.push(provider);
        providers.sort((a, b) => b.priority - a.priority);
      },
      workerEditor: (id) => traits.find((trait) => trait.id === id)?.openWorkerEditor,
      registerTrait(trait) {
        if (traits.some((existing) => existing.id === trait.id)) {
          throw new Error(`Project trait "${trait.id}" is registered twice`);
        }
        traits.push(trait);
      },
      addRemovalGuard(guard) {
        guards.push(guard);
      },
      async get(id) {
        const row = host.store.get<Row>("SELECT * FROM projects_projects WHERE id = ?", id);
        if (!row) throw new ApiError(404, "project_not_found", `No project ${id}`);
        return withTraits(registration(row));
      },
      registrations() {
        return host.store.all(
          "SELECT id, name FROM projects_projects ORDER BY name COLLATE NOCASE",
        );
      },
      async list() {
        const rows = host.store.all<Row>(
          "SELECT * FROM projects_projects ORDER BY name COLLATE NOCASE",
        );
        return Promise.all(rows.map((row) => withTraits(registration(row))));
      },
      vcsFor(project) {
        return providerOf(project.vcs);
      },
      async config(project, override): Promise<ResolvedProjectConfig> {
        const view = await resolveConfig(
          host.settings,
          keys,
          project.path,
          project.traits,
          (id) => traits.find((trait) => trait.id === id)?.worktreeCopy,
          override,
        );
        const active = traits.filter((trait) =>
          project.traits.some((found) => found.id === trait.id),
        );
        return {
          ...view,
          copyWarnings: async () => {
            const lists = await Promise.all(
              active.map((trait) => trait.copyWarnings?.(project.path) ?? []),
            );
            return lists.flat();
          },
          afterCopy: async (copyPath: string) => {
            for (const trait of active) {
              await trait.afterCopy?.(copyPath);
            }
          },
        };
      },
      retentionDays: async () => (await host.settings.resolve()).get(keys.retentionDays).value,
    };
    host.provide(ProjectsKey, projects);

    const uniqueSlug = (name: string): string => {
      const base = slugify(name);
      let slug = base;
      for (let n = 2; host.store.get("SELECT 1 FROM projects_projects WHERE slug = ?", slug); n++) {
        slug = `${base}-${n}`;
      }
      return slug;
    };

    host.routes.get("/", async (c) => c.json({ projects: await projects.list() }));

    host.routes.post("/", async (c) => {
      const request = parseJsonBody(AddProjectRequest, await c.req.text(), "add project request");
      if (!isAbsolute(request.path)) {
        throw new ApiError(
          400,
          "relative_path",
          `Project path must be absolute, got "${request.path}"`,
        );
      }
      const info = await stat(request.path).catch(() => undefined);
      if (!info?.isDirectory())
        throw new ApiError(400, "not_a_folder", `${request.path} is not a folder`);

      const path = await realpath(request.path);
      let provider: VcsProvider | undefined;
      for (const candidate of providers) {
        if (await candidate.detect(path)) {
          provider = candidate;
          break;
        }
      }
      if (!provider)
        throw new ApiError(503, "vcs_unavailable", `No VCS provider can handle ${path}`);
      const root = await provider.root(path);

      const existing = host.store.get<Row>("SELECT * FROM projects_projects WHERE path = ?", root);
      if (existing) {
        throw new ApiError(
          409,
          "project_exists",
          `${root} is already registered as "${existing.name}"`,
        );
      }
      const name = request.name ?? basename(root);
      const row: Row = {
        id: host.newId(),
        name,
        slug: uniqueSlug(name),
        path: root,
        vcs: provider.kind,
        created_at: host.now(),
      };
      host.store.run(
        "INSERT INTO projects_projects (id, name, slug, path, vcs, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        row.id,
        row.name,
        row.slug,
        row.path,
        row.vcs,
        row.created_at,
      );
      return c.json({ project: await withTraits(registration(row)) }, 201);
    });

    // The router parses its own keys, so the page shows them through the router.
    const globalEntries = async (): Promise<SettingEntry[]> => {
      // One after the other: both parsers refuse some files, and the server's message must win every time.
      const resolved = await host.settings.resolve();
      const routerEntries = await routerSettingEntries(host.home.root).catch((error: unknown) => {
        throw new ApiError(422, "bad_settings", (error as Error).message);
      });
      return [...resolved.entries(), ...routerEntries].sort((a, b) =>
        a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
      );
    };

    host.routes.get("/settings", async (c) => {
      const settings = await globalEntries();
      const last = (await readRecords(host.home.root, 50)).records.find((record) => record.stage);
      const latestStage =
        last &&
        `${last.stage} → ${last.model ? `${last.runtime} · ${last.model} (${last.thinking})` : "no route"}. ${last.reasons.join("; ")}`;
      return c.json({ settings, latestStage });
    });

    const changeOf = (body: SaveSettingRequest): { value: unknown } | { unset: true } =>
      "unset" in body ? { unset: true } : { value: body.value };

    const isObject = (value: unknown): value is Record<string, unknown> =>
      typeof value === "object" && value !== null && !Array.isArray(value);

    /**
     * The change to save for a global key. A `tiers` save posts the whole tier list the router uses, while the
     * file holds only its own entries and the built-ins it removes with `null`: an entry equal to the
     * built-in is dropped, a built-in the list leaves out or sets to `null` becomes `null`, and a `null` for a model
     * with no built-in tier is dropped. Nothing left means the defaults, so unset the key. A value that is not an
     * object goes through unchanged, so the router's parser answers for it.
     */
    const changeFor = (body: SaveSettingRequest): { value: unknown } | { unset: true } => {
      const change = changeOf(body);
      const posted = "value" in change ? change.value : undefined;
      if (body.key !== "tiers" || !isObject(posted)) return change;
      // Every name comes from the request, so read and write own keys only: `model in DEFAULT_TIERS` calls
      // `constructor` a built-in, and `file[model] = tier` loses a `__proto__` entry to the prototype setter instead
      // of leaving it for the router's parser to refuse.
      const builtInTier = (model: string): unknown =>
        Object.hasOwn(DEFAULT_TIERS, model) ? DEFAULT_TIERS[model] : undefined;
      const entries: [string, unknown][] = [];
      for (const [model, tier] of Object.entries(posted)) {
        const builtIn = builtInTier(model);
        if (tier === null ? builtIn !== undefined : builtIn !== tier) entries.push([model, tier]);
      }
      for (const model of Object.keys(DEFAULT_TIERS))
        if (!Object.hasOwn(posted, model)) entries.push([model, null]);
      return entries.length === 0 ? { unset: true } : { value: Object.fromEntries(entries) };
    };

    // A key like router.pressure.weekly sits inside the entry router.pressure.
    const entryOf = (entries: SettingEntry[], key: string): SettingEntry | undefined =>
      entries.find((entry) => entry.key === key) ??
      entries.find((entry) => key.startsWith(`${entry.key}.`));

    // The seam lets a whole reserved section through for its owner, but the page changes only keys it lists.
    // These checks read no file: a save must still be able to repair a bad value on disk.
    const refuse = (code: string, key: string): never => {
      throw new ApiError(422, code, `unknown key "${key}"; the Settings page cannot change it`);
    };
    const routerKeys = Object.keys(DEFAULT_SETTINGS)
      .filter((name) => name !== "tiers")
      .map((name) => `router.${name}`);
    const checkGlobalKey = (key: string): void => {
      const inside = routerKeys.some((name) => key === name || key.startsWith(`${name}.`));
      const section = key.split(".")[0];
      if (section === "hermes" || (section === "router" && !inside)) refuse("bad_settings", key);
    };
    // The actions module owns that section and checks it itself.
    const checkProjectKey = (key: string): void => {
      if (key.split(".")[0] === "actions") refuse("bad_project_config", key);
    };

    const savedEntry = (entries: SettingEntry[], key: string): SaveSettingResponse => {
      const setting = entryOf(entries, key);
      if (!setting) throw new Error(`Saved setting ${key} is not in the settings list`);
      return { setting };
    };

    const modelRefs = (key: string, data: Readonly<Record<string, unknown>>): string[] => {
      if (key === "tiers") {
        if (!isObject(data.tiers)) return [];
        return Object.entries(data.tiers).flatMap(([ref, tier]) =>
          typeof tier === "string" ? [ref] : [],
        );
      }
      if (!isObject(data.router)) return [];
      const { localTargets, ladders, stageRoles } = data.router;
      const rows =
        key === "router.ladders"
          ? (Array.isArray(ladders) ? ladders : []).flatMap((entry) =>
              isObject(entry) && Array.isArray(entry.rungs) ? entry.rungs : [],
            )
          : key === "router.stageRoles" && isObject(stageRoles)
            ? Object.values(stageRoles)
            : localTargets;
      if (!Array.isArray(rows)) return [];
      return rows.flatMap((entry) =>
        isObject(entry) &&
        (!entry.runtime || entry.runtime === "pi") &&
        typeof entry.model === "string"
          ? [entry.model]
          : [],
      );
    };

    host.routes.put("/settings", async (c) => {
      const body = parseJsonBody(SaveSettingRequest, await c.req.text(), "save setting request");
      const { key } = body;
      checkGlobalKey(key);
      let models: AgentModel[] | undefined;
      const routerList =
        key === "router.ladders" || key === "router.localTargets" || key === "router.stageRoles";
      const needsPi =
        "unset" in body
          ? key !== "router.stageRoles"
          : modelRefs(key, { router: { [key.slice(7)]: body.value } }).length > 0;
      if (routerList && needsPi) {
        if (!listModels)
          throw new ApiError(503, "models_unavailable", "Pi model catalog is unavailable");
        models = await listModels();
      }
      // The router reads this file too, so its parser checks every save, not only router keys.
      await host.settings.write(
        { file: "global" },
        key,
        changeFor(body),
        (data, path, previous) => {
          const settings = resolveSettings(data, path);
          if (models) checkThinking(key, settings, models);
          if (checkSelection && (models || key === "tiers")) {
            const existing = new Set(modelRefs(key, previous));
            for (const ref of modelRefs(key, data)) if (!existing.has(ref)) checkSelection(ref);
          }
        },
      );
      return c.json(savedEntry(await globalEntries(), key));
    });

    host.routes.put("/:id/settings", async (c) => {
      const body = parseJsonBody(SaveSettingRequest, await c.req.text(), "save setting request");
      const project = await projects.get(c.req.param("id"));
      checkProjectKey(body.key);
      await host.settings.write(
        { file: "local", projectPath: project.path },
        body.key,
        changeOf(body),
      );
      return c.json(savedEntry((await projects.config(project)).entries, body.key));
    });

    host.routes.get("/:id", async (c) =>
      c.json({ project: await projects.get(c.req.param("id")) }),
    );

    host.routes.get("/:id/config", async (c) => {
      const config = await projects.config(await projects.get(c.req.param("id")));
      const view: ProjectConfigView = {
        worktreeCopy: config.worktreeCopy,
        branchPrefix: config.branchPrefix,
      };
      return c.json({
        config: view,
        warnings: await config.copyWarnings(),
        settings: config.settings,
      });
    });

    host.routes.get("/:id/lines", async (c) => {
      const project = await projects.get(c.req.param("id"));
      const provider = projects.vcsFor(project);
      if (!provider.lines) {
        throw new ApiError(
          422,
          "not_supported",
          `${project.vcs} projects have no lines (branches)`,
        );
      }
      const lines: ProjectLines = await provider.lines.list(project);
      return c.json(lines);
    });

    host.routes.delete("/:id", async (c) => {
      const project = await projects.get(c.req.param("id"));
      for (const guard of guards) guard(project);
      host.store.run("DELETE FROM projects_projects WHERE id = ?", project.id);
      return c.json({ removed: project.id });
    });
  },
};
