import { ApiError, type Settings } from "@pi-spore/module-api";
import type { ActionView, Project } from "@pi-spore/shared";
import Type from "typebox";

/** `[actions.<name>]` in `<project>/.pi-spore/config.toml`. */
const ActionTable = Type.Object(
  {
    run: Type.Union([
      Type.String({ minLength: 1 }),
      Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    ]),
    shell: Type.Optional(Type.Boolean()),
    exclusive: Type.Optional(Type.Boolean()),
    repeatable_test: Type.Optional(Type.Boolean()),
    description: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

const ActionsSection = Type.Object(
  { actions: Type.Optional(Type.Record(Type.String(), ActionTable)) },
  { additionalProperties: true },
);

const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function readSection(
  settings: Settings,
  file: { path: string; data: Record<string, unknown> } | undefined,
  source: "project file" | "local override",
): ActionView[] {
  if (!file) return [];
  const section = settings.checkSection(ActionsSection, file.data, file.path);
  return Object.entries(section.actions ?? {}).map(([name, table]) => {
    const where = `${file.path}: action "${name}"`;
    if (!NAME.test(name)) {
      throw new ApiError(
        422,
        "bad_project_config",
        `${where}: names use lowercase letters, digits, "-" and "_"`,
      );
    }
    const shell = table.shell === true;
    // A string is only run through a shell, and only when the file says so; argv arrays never are.
    if (typeof table.run === "string" && !shell) {
      throw new ApiError(
        422,
        "bad_project_config",
        `${where}: "run" is a string, which needs shell = true. Use an argv array to run without a shell.`,
      );
    }
    if (Array.isArray(table.run) && shell) {
      throw new ApiError(
        422,
        "bad_project_config",
        `${where}: shell = true needs "run" as one string`,
      );
    }
    if (shell && table.repeatable_test) {
      throw new ApiError(
        422,
        "bad_project_config",
        `${where}: repeatable_test needs an argv array`,
      );
    }
    return {
      name,
      run: table.run,
      ...(table.repeatable_test ? { repeatableTest: true as const } : {}),
      shell,
      exclusive: table.exclusive === true,
      ...(table.description === undefined ? {} : { description: table.description }),
      source,
    };
  });
}

const MANDATORY_ACTIONS = new Set(["check", "test"]);

/** The project's actions, sorted by name. The local override replaces a whole action of the same name. */
export async function readActions(settings: Settings, project: Project): Promise<ActionView[]> {
  const files = await settings.configFiles(project.path);
  const projectNames = new Set<string>();
  const byName = new Map<string, ActionView>();
  for (const action of readSection(settings, files.project, "project file")) {
    projectNames.add(action.name);
    byName.set(action.name, action);
  }
  for (const action of readSection(settings, files.local, "local override")) {
    byName.set(
      action.name,
      projectNames.has(action.name) || MANDATORY_ACTIONS.has(action.name)
        ? action
        : { ...action, localOnly: true },
    );
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}
