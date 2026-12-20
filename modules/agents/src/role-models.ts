import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ApiError } from "@pi-spore/module-api";
import type { AgentModel, RoleModel, SetRoleModelRequest } from "@pi-spore/shared";
import { piSettingsPath, readPiSettings } from "./launch.js";

/**
 * The roles pi-spore starts agents for, in the order the list shows them, each with the one line the list says about
 * it. These win over an agent file of the same name. A Map, so an agent named
 * `__proto__` or `toString` cannot answer with an inherited `Object` property instead of its own description.
 */
const ROLE_NOTES = new Map<string, string>([
  ["orchestrator", "The chat that plans a workspace's work and checks it."],
  ["planner", "The read-only chat that plans a project and adds its cards."],
  ["coordinator", "The chat that runs a run: its lanes, questions, and gates."],
  ["worker", "The agent that writes the code, in a workspace or a pipeline stage."],
  ["reviewer", "Reviews a pipeline stage's change with a verdict and findings."],
  ["adversarial-reviewer", "Looks for what a change breaks."],
]);
const SPORE_ROLES: readonly string[] = [...ROLE_NOTES.keys()];
/** Roles that inherit both defaults unless they set either one. */
export const FALLBACK_ROLES: ReadonlySet<string> = new Set(["planner", "coordinator"]);

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const notJson = (error: Error) => new ApiError(409, "pi_settings_not_json", error.message);
const shapeError = (path: string, message: string) =>
  new ApiError(409, "pi_settings_shape", `${path}: ${message}`);

/** An agent file: its name, and its one-line description when the file has one. */
type AgentFile = { name: string; description?: string };

/**
 * An agent file's name and description from its YAML frontmatter (`name`, `package`, `description`). No YAML
 * parser: only these lines matter. Without a closing `---` there is no frontmatter, and pi-subagents does not find
 * the agent either. A `description` with no value, or one that is an unquoted `|` or `>` (a block whose text is on
 * the lines below), has no single line to show. A quoted value does, even when it starts with those characters.
 */
function frontmatter(text: string): AgentFile | undefined {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return undefined;
  const fields: Record<string, string> = {};
  let block = false;
  let closed = false;
  for (const line of lines.slice(1)) {
    if (line.trim() === "---") {
      closed = true;
      break;
    }
    const match = /^(name|package|description):\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const value = match[2] as string;
    if (match[1] === "description") block = /^[|>]/.test(value);
    fields[match[1] as string] = value.replace(/^(["'])(.*)\1$/, "$2");
  }
  if (!closed || !fields.name) return undefined;
  const file: AgentFile = {
    name: fields.package ? `${fields.package}.${fields.name}` : fields.name,
  };
  const description = fields.description;
  if (description && !block) file.description = description;
  return file;
}

/** The agent files in a folder. A missing folder has none. A file with no `name` is skipped. */
async function agentFiles(dir: string, recursive: boolean): Promise<AgentFile[]> {
  let entries: string[];
  try {
    entries = await readdir(dir, { recursive });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const files: AgentFile[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".md") || entry.endsWith(".chain.md")) continue;
    let text: string;
    try {
      text = await readFile(join(dir, entry), "utf8");
    } catch (error) {
      // A folder named like a file.
      if ((error as NodeJS.ErrnoException).code === "EISDIR") continue;
      throw error;
    }
    const file = frontmatter(text);
    if (file) files.push(file);
  }
  return files;
}

/**
 * Pi's settings file with its containers checked: the top level, `subagents`, and `subagents.agentOverrides` are
 * objects when they exist. A file that is missing is empty. Anything else that is not an object is an error, so a
 * write never replaces data it did not understand.
 */
async function loadSettings(agentDir: string) {
  const path = piSettingsPath(agentDir);
  let raw: unknown;
  try {
    raw = await readPiSettings(agentDir);
  } catch (error) {
    throw notJson(error as Error);
  }
  const settings = raw === undefined ? {} : raw;
  if (!isObject(settings)) throw shapeError(path, "the top level is not an object");
  const subagents = settings.subagents as Json | undefined;
  if (subagents !== undefined && !isObject(subagents))
    throw shapeError(path, "`subagents` is not an object");
  const overrides = subagents?.agentOverrides as Json | undefined;
  if (overrides !== undefined && !isObject(overrides))
    throw shapeError(path, "`subagents.agentOverrides` is not an object");
  return { path, settings, overrides };
}

/**
 * Every name that can have a default model, with its model and a one-line description: the pi-spore
 * roles, pi-subagents' built-in agents, the user's agents, and every name already in `agentOverrides`. Project
 * agents and other packages' agents are not listed.
 */
export async function listRoleModels(
  agentDir: string,
  builtinAgentsDir: string | undefined,
): Promise<RoleModel[]> {
  const { overrides = {} } = await loadSettings(agentDir);
  const others = new Set<string>(Object.keys(overrides));
  const notes = new Map<string, string>();
  const found = [
    ...(builtinAgentsDir ? await agentFiles(builtinAgentsDir, false) : []),
    ...(await agentFiles(join(agentDir, "agents"), true)),
  ];
  for (const file of found) {
    others.add(file.name);
    // The user's files come last, so the last file read of a name decides, even when it has no description at all.
    if (file.description) notes.set(file.name, file.description);
    else notes.delete(file.name);
  }
  for (const role of SPORE_ROLES) others.delete(role);

  const names = [...SPORE_ROLES, ...[...others].sort()];
  return names.map((name) => {
    const override = overrides[name];
    const { model, thinking } = isObject(override) ? override : {};
    const entry: RoleModel = { name, kind: SPORE_ROLES.includes(name) ? "role" : "subagent" };
    const note = ROLE_NOTES.get(name) ?? notes.get(name);
    if (note) entry.description = note;
    if (typeof model === "string") entry.model = model;
    if (typeof thinking === "string" || thinking === false) entry.thinking = thinking;
    if (FALLBACK_ROLES.has(name)) entry.fallback = "orchestrator";
    return entry;
  });
}

/** Writes run one at a time, so two requests never read the same file and lose one change. */
let queue: Promise<unknown> = Promise.resolve();

export function writeRoleModel(
  agentDir: string,
  role: string,
  request: SetRoleModelRequest,
  availableModels: () => Promise<AgentModel[]>,
): Promise<void> {
  const run = queue.then(async () => {
    const { path, settings, overrides } = await loadSettings(agentDir);
    const override = overrides && Object.hasOwn(overrides, role) ? overrides[role] : undefined;
    if (override !== undefined && !isObject(override))
      throw shapeError(path, `\`subagents.agentOverrides.${role}\` is not an object`);
    const thinking = "thinking" in request ? request.thinking : undefined;
    if ("unset" in request || thinking === null) {
      const key = "unset" in request ? "model" : "thinking";
      if (!overrides || !override || !Object.hasOwn(override, key)) return;
      delete override[key];
      if (Object.keys(override).length === 0) delete overrides[role];
    } else {
      const ref = "model" in request ? request.model : override?.model;
      const models = typeof ref === "string" && ref.trim() ? await availableModels() : [];
      const listed = models.find((model) => `${model.provider}/${model.id}` === ref);
      if ("model" in request && !listed)
        throw new ApiError(422, "unknown_model", `Unknown model: ${request.model}`);
      if (thinking && listed?.thinkingLevels && !listed.thinkingLevels.includes(thinking))
        throw new ApiError(
          422,
          "unsupported_thinking",
          `${ref} does not support thinking level ${thinking}`,
        );
      settings.subagents ??= {};
      const subagents = settings.subagents as Json;
      subagents.agentOverrides = { ...overrides, [role]: { ...override, ...request } };
    }
    await mkdir(dirname(path), { recursive: true });
    try {
      await writeFile(`${path}.tmp`, `${JSON.stringify(settings, null, 2)}\n`);
      await rename(`${path}.tmp`, path);
    } catch (error) {
      await rm(`${path}.tmp`, { force: true });
      throw error;
    }
  });
  queue = run.catch(() => undefined);
  return run;
}
