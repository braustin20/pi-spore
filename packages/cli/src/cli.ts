import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  ActionList,
  ActionLog,
  ActionRun,
  type Agent,
  AgentList,
  Agent as AgentSchema,
  type Approval,
  ApprovalList,
  Approval as ApprovalSchema,
  ArchiveWorkspaceResponse,
  CARD_COLUMNS,
  CalibrationResponse,
  type Card,
  type CardColumn,
  CardList,
  Card as CardSchema,
  CreateWorkspaceResponse,
  DEFAULT_URL,
  DiffList,
  type FileDiff,
  HealthResponse,
  Inbox,
  type InboxItem,
  type Isolation,
  Job,
  JobList,
  JobState,
  type ModelPerformance,
  ModelsPerformanceResponse,
  PipelineList,
  type PipelineRun,
  PipelineRunList,
  PipelineRun as PipelineRunSchema,
  type PipelineTurn,
  Project,
  ProjectList,
  PrStatus,
  parse,
  type QuestionStep,
  type Run,
  RunList,
  type RunningItem,
  Run as RunSchema,
  RunsPerformanceResponse,
  type SettingEntry,
  SettingsView,
  StartCardResponse,
  type StepReport,
  type Workspace,
  WorkspaceList,
  Workspace as WorkspaceSchema,
} from "@pi-spore/shared";
import Type, { type Static, type TSchema } from "typebox";
import { messagingCommand } from "./messaging.js";

export interface CliDeps {
  fetch: typeof fetch;
  env: Readonly<Record<string, string | undefined>>;
  out: (line: string) => void;
  /** Writes text as is, for streamed logs. */
  write: (text: string) => void;
  err: (line: string) => void;
  /** The API token from `PI_SPORE_TOKEN` or the server's token file; undefined if neither exists. */
  readToken: () => string | undefined;
  /** Reads the complete stdin request for the messaging command. */
  readStdin?: () => Promise<string>;
  /** Resolves a path argument against the shell's working folder. */
  resolvePath: (path: string) => string;
  newKey: () => string;
  /** The clock, in epoch milliseconds, for ages. */
  now: () => number;
  /** Local programs and files, for the server commands. */
  system: {
    /** Runs a program with argv, stdio inherited. Resolves to its exit code. Rejects with "<file> not found" if missing. */
    run: (
      file: string,
      args: readonly string[],
      options?: { cwd?: string; env?: Record<string, string | undefined> },
    ) => Promise<number>;
    /** Runs a program with argv, stdout and stderr captured together. Rejects with "<file> not found" if missing. */
    capture: (file: string, args: readonly string[]) => Promise<{ code: number; output: string }>;
    /** undefined when the file does not exist. */
    readFile: (path: string) => string | undefined;
    /** Makes the parent folders. */
    writeFile: (path: string, text: string) => void;
    removeFile: (path: string) => void;
    isExecutable: (path: string) => boolean;
    /** Asks y/N. false when stdin is not a TTY. */
    ask: (question: string) => Promise<boolean>;
    /** `process.execPath` and `process.version`. */
    node: { path: string; version: string };
    platform: NodeJS.Platform;
    /** The repo root, three folders up from packages/cli/dist/main.js (from import.meta.url, not the cwd). */
    repoRoot: string;
    /** `XDG_CONFIG_HOME`, else `~/.config`. */
    configHome: string;
    delay: (ms: number) => Promise<void>;
  };
}

const USAGE = `Usage: pi-spore <command> [options] [--json]

Server:
  start [--open]                           Run the server in this terminal; --open opens the UI
  open                                     Open the pi-spore UI in the browser
  service install [--yes]                  Run pi-spore as a systemd user service (Linux)
  service uninstall [--yes]                Stop and remove the systemd user service
  logs [-f]                                Show the service's log; -f follows it
  restart                                  Restart the service; asks first if agents are busy
  rebuild [--install]                      Build, then restart the service; --install runs npm ci first

Commands:
  health                                   Show whether the pi-spore server is running
  remote                                   Tell how to reach pi-spore from a phone through tailscale serve
  messaging submit --retry-key <key> [--from <name>] [--port <port>]
  messaging status [--port <port>]
  messaging replies [--port <port>]
                                           Read one JSON object from stdin; print one JSON response
  project list                             List registered projects
  project add <path> [--name <name>]       Register a Git checkout or a folder
  project rm <project>                     Unregister a project (files stay)
  ws list [--project <project>] [--state active|parked|archived]
  ws new <project> <name> [--mode new|existing|in-place] [--line <branch>] [--base <branch>]
         [--set <key>=<value>]...
                                           Start a workspace. new: worktree on a new branch (default)
  ws rename <id> <name>
  ws park <id> | ws resume <id>
  ws archive <id> [--force]                Remove the copy; --force also deletes uncommitted work
                                           and goes on after a failed teardown
  ws diff <id> [--staged | --commits | --commit <id>]
                                           Show the workspace's changes: uncommitted (default), staged,
                                           all commits since its base, or one commit
  action list <workspace>                  List a workspace's actions
  action run <workspace> <name>            Run an action and follow its log; exits 1 if it fails
  action cancel <run id>
  chat list <workspace>                    List a workspace's chats: the active worker chat, side chats,
                                           then older worker chats
  chat new <workspace> [--side [--fork]]   Start a fresh worker chat (the current one stops and stays
                                           readable), or a read-only side chat; --fork copies the
                                           worker chat's context into it
  card list [--project <project>] [--label <label>]
  card add <title> [--project <project>] [--due YYYY-MM-DD] [--label <label>] [--column <column>]
  card move <card> <column>                backlog, ready, in-progress, review, or done
  card rm <card>
  card start <card> --new [--mode new|existing|in-place] [--line <branch>] [--base <branch>]
  card start <card> --workspace <workspace>
  card start <card> --run [--base <branch>]
                                           Start work from a card in a new workspace, an active one of
                                           its project, or a new run; the brief goes to the worker chat
                                           or the run's coordinator chat. Add --blocked-ok to start a
                                           blocked card
  approvals list [--all]                   Open approvals agents asked for; --all includes decided ones
  approvals approve <approval>
  approvals decline <approval> [--note <text>]
  inbox list                               What needs you across projects: questions, approvals, dialogs,
                                           failures, finished chats, module notices, and running work
  inbox show <id>                          One inbox item in full. Use an id from inbox list
  jobs [--all]                             Background jobs that have not ended; --all includes ended ones
  jobs retry <job>                         Run an interrupted or waiting job again now
  jobs cancel <job>
  pipeline list <workspace>                Pipelines the workspace can start; a broken one shows its error
  pipeline start <workspace> <pipeline> (--brief <text> | --brief-file <path>) [--name <text>]
                                           Start a run; a workspace has one active run at a time
  pipeline runs <workspace>                The workspace's runs, newest first
  pipeline show <run>                      A run's stages, turns, verdicts, and findings
  pipeline cancel <run>
  pipeline retry <run>                     Run a stuck run's step again now, after fixing what blocked it
  run start <project> <name> [--base <branch>] [--gate <action>]... [--set <key>=<value>]...
                                           Start a run: a run workspace and a coordinator chat. Default
                                           gates: check and test
  run list [--project <project>]           Runs, newest first
  run show <run>                           A run's state, and its lanes by wave with state and workspace
  run cancel <run>                         Stop the run: its coordinator, pipelines, agents, and merge.
                                           Nothing is deleted
  usage calibration                        Routing calibration (ADR 0144): how Jev's answers spread, how
                                           local runs turned out, and a suggested bar. Never changes it
  usage models [--since <n>d|all] [--project <project>] [--role <r>] [--place local|cloud] [--stage <s>]
                                           Per model: calls, decode and prefill speed, first token,
                                           cache share, failures, cost. --since defaults to 30d
  usage runs [--since <n>d|all] [--project <project>] [--model <provider/model>]
                                           Per run: time, worker model time and wait, calls, cost, verdict
  usage compare <provider/model> <provider/model> [--since <n>d|all] [--project <project>] [--role <r>]
                [--place local|cloud] [--stage <s>]
                                           Two models side by side
  pr status <workspace> [--cached]       Show the workspace's PR, its checks, and the watch
  pr open <workspace> [--title <t>] [--body <b>] [--base <branch>] [--draft]
                                           Push the branch and open a PR on GitHub (outward-facing)
  pr push <workspace>                      Push new commits to the PR's branch (never forced)
  pr watch <workspace> on|off              Send failed checks to the worker, or stop

<project> is a project id or slug. <workspace>, <card>, <approval>, <job>, and <run> are ids.

Environment:
  PI_SPORE_URL    Server address (default ${DEFAULT_URL})
  PI_SPORE_PORT   Server port when PI_SPORE_URL is not set
  PI_SPORE_TOKEN  API token (default: read from the server's token file)`;

class CliError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
  }
}

const usageError = (message: string) => new CliError(`${message}\n\n${USAGE}`, 2);

/** Splits `--flag value` options from positional arguments. */
function parseArgs(
  args: readonly string[],
  flags: readonly string[],
  switches: readonly string[] = [],
  repeated: readonly string[] = [],
) {
  const positional: string[] = [];
  const options: Record<string, string> = {};
  const lists: Record<string, string[]> = {};
  const on = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (switches.includes(name)) on.add(name);
    else if (repeated.includes(name)) {
      const value = args[++i];
      if (value === undefined) throw usageError(`--${name} needs a value`);
      lists[name] = [...(lists[name] ?? []), value];
    } else if (flags.includes(name)) {
      const value = args[++i];
      if (value === undefined) throw usageError(`--${name} needs a value`);
      options[name] = value;
    } else throw usageError(`Unknown option ${arg}`);
  }
  return { positional, options, on, lists };
}

/** Builds the nested `settings` table from `--set key=value` items. A value that parses as JSON is JSON. */
function settingsFrom(list: readonly string[] | undefined): Record<string, unknown> | undefined {
  if (!list) return undefined;
  const settings: Record<string, unknown> = {};
  for (const item of list) {
    const eq = item.indexOf("=");
    const path = item.slice(0, eq).split(".");
    // `__proto__` would set a prototype instead of a key, and the key would vanish from the request.
    if (eq <= 0 || path.some((part) => part === "" || part === "__proto__"))
      throw usageError(`--set takes <key>=<value> with a dotted key, got "${item}"`);
    const raw = item.slice(eq + 1);
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      value = raw;
    }
    let table = settings;
    for (const part of path.slice(0, -1)) {
      const next = table[part];
      if (typeof next !== "object" || next === null || Array.isArray(next)) table[part] = {};
      table = table[part] as Record<string, unknown>;
    }
    table[path[path.length - 1] as string] = value;
  }
  return settings;
}

class Api {
  constructor(
    private readonly deps: CliDeps,
    private readonly base: string,
  ) {}

  async call<S extends TSchema>(
    method: string,
    path: string,
    schema: S,
    body?: unknown,
  ): Promise<Static<S>> {
    const token = this.deps.readToken();
    if (!token) {
      throw new CliError("No API token: start the pi-spore server once, or set PI_SPORE_TOKEN", 1);
    }
    const headers: Record<string, string> = { "x-pi-spore-token": token };
    if (method !== "GET") headers["idempotency-key"] = this.deps.newKey();
    if (body !== undefined) headers["content-type"] = "application/json";

    let response: Response;
    try {
      response = await this.deps.fetch(new URL(`/api/${path}`, this.base), {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new CliError(`pi-spore server is not reachable at ${this.base}: ${String(error)}`, 1);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new CliError(
        `pi-spore server at ${this.base} answered ${response.status} without JSON`,
        1,
      );
    }
    if (!response.ok) {
      const error = (payload as { error?: { message?: string } }).error;
      throw new CliError(error?.message ?? `pi-spore server answered ${response.status}`, 1);
    }
    try {
      return parse(schema, payload, `${method} ${path} response`);
    } catch (error) {
      throw new CliError(`pi-spore server sent a bad response: ${String(error)}`, 1);
    }
  }

  /** Finds a project by id or slug. */
  async project(ref: string): Promise<Project> {
    const { projects } = await this.call("GET", "projects", ProjectList);
    const found = projects.find((project) => project.id === ref || project.slug === ref);
    if (!found) throw new CliError(`No project "${ref}". See: pi-spore project list`, 1);
    return found;
  }
}

const ProjectBody = Type.Object({ project: Project });
const WorkspaceBody = Type.Object({ workspace: WorkspaceSchema });

function projectLine(project: Project): string {
  const traits = project.traits.map((trait) =>
    trait.detail ? `${trait.id} ${trait.detail}` : trait.id,
  );
  return `${project.slug.padEnd(20)} ${project.vcs.padEnd(6)} ${project.path}${traits.length ? `  [${traits.join(", ")}]` : ""}`;
}

function workspaceLine(workspace: Workspace): string {
  return `${workspace.id}  ${workspace.state.padEnd(8)} ${workspace.name}  ${workspace.line ?? workspace.isolation}  ${workspace.path}`;
}

async function health(deps: CliDeps, base: string, json: boolean): Promise<void> {
  let response: Response;
  try {
    response = await deps.fetch(new URL("/api/health", base));
  } catch (error) {
    throw new CliError(`pi-spore server is not reachable at ${base}: ${String(error)}`, 1);
  }
  if (!response.ok) {
    throw new CliError(
      `pi-spore server at ${base} answered ${response.status} ${response.statusText}`,
      1,
    );
  }
  let body: HealthResponse;
  try {
    body = parse(HealthResponse, await response.json(), "health response");
  } catch (error) {
    throw new CliError(
      `pi-spore server at ${base} sent a bad health response: ${String(error)}`,
      1,
    );
  }
  if (json) return deps.out(JSON.stringify(body));
  const modules = body.modules.length > 0 ? body.modules.join(", ") : "none";
  deps.out(
    `ok  version ${body.version}  up ${Math.round(body.uptimeMs / 1000)}s  modules: ${modules}`,
  );
}

// Server commands. Every program runs through system.run with argv.

type System = CliDeps["system"];

const unitPath = (system: System) => `${system.configHome}/systemd/user/pi-spore.service`;

function needLinux(system: System): void {
  if (system.platform !== "linux")
    throw new CliError("pi-spore service needs Linux with systemd", 1);
}

type RunOptions = NonNullable<Parameters<System["run"]>[2]>;

/** Runs a program; a missing program becomes a CliError that names it. */
async function exec(
  system: System,
  file: string,
  args: readonly string[],
  options?: RunOptions,
): Promise<number> {
  try {
    return await system.run(file, args, options);
  } catch (error) {
    throw new CliError(error instanceof Error ? error.message : String(error), 1);
  }
}

async function mustRun(
  system: System,
  file: string,
  args: readonly string[],
  options?: RunOptions,
): Promise<void> {
  const code = await exec(system, file, args, options);
  if (code !== 0) throw new CliError(`${[file, ...args].join(" ")} exited with code ${code}`, 1);
}

/**
 * Opens the UI in the browser. The opener's output is captured, not printed: desktop openers such as KDE's log
 * noise ("kf.iconthemes: Icon theme ... not found") that reads like a pi-spore failure. Its last lines go in the
 * error only when the opener fails.
 */
async function openBrowser(system: System, base: string): Promise<void> {
  const result = await system.capture("xdg-open", [base]).catch((error: unknown) => {
    throw new CliError(error instanceof Error ? error.message : String(error), 1);
  });
  if (result.code !== 0) {
    const lines = result.output
      .split("\n")
      .filter((line) => line.trim() !== "")
      .slice(-5);
    const tail = lines.length > 0 ? `\n${lines.join("\n")}` : "";
    throw new CliError(`xdg-open ${base} exited with code ${result.code}${tail}`, 1);
  }
}

/** A network error means no server. */
async function serverAnswers(deps: CliDeps, base: string): Promise<boolean> {
  try {
    return (await deps.fetch(new URL("/api/health", base))).ok;
  } catch {
    return false;
  }
}

const ENDED = Symbol("server ended");

async function start(deps: CliDeps, base: string, args: readonly string[]): Promise<void> {
  const { positional, on } = parseArgs(args, [], ["open"]);
  if (positional.length > 0) throw usageError("start takes no arguments");
  const { system } = deps;
  const server = exec(
    system,
    system.node.path,
    [`${system.repoRoot}/packages/server/dist/main.js`],
    {
      cwd: system.repoRoot,
    },
  );
  // Also handles a server that fails while we poll, so that is not an unhandled rejection.
  const ended = server.then(
    () => ENDED,
    () => ENDED,
  );
  // Each wait gives up when the server ends, so a late health answer never opens the browser.
  const untilEnd = <T>(work: Promise<T>) => Promise.race([work, ended]);
  if (on.has("open")) {
    for (let tries = 0; tries < 40; tries++) {
      const up = await untilEnd(serverAnswers(deps, base));
      if (up === ENDED) break;
      if (up) {
        // The server keeps running if the browser does not open.
        await openBrowser(system, base).catch((error: CliError) => deps.err(error.message));
        break;
      }
      if ((await untilEnd(system.delay(250))) === ENDED) break;
    }
  }
  const code = await server;
  if (code !== 0) throw new CliError(`pi-spore server exited with code ${code}`, 1);
}

async function serviceInstall(deps: CliDeps, base: string, yes: boolean): Promise<void> {
  const { system, env } = deps;
  const want = system.readFile(`${system.repoRoot}/.nvmrc`)?.trim();
  if (system.node.version.replace(/^v/, "").split(".")[0] !== want) {
    throw new CliError(
      `The service needs Node ${want} (.nvmrc); this CLI runs on Node ${system.node.version} at ${system.node.path}. Run \`nvm use\`, then try again.`,
      1,
    );
  }
  const dirs = (env.PATH ?? "").split(":").filter(Boolean);
  const find = (name: string) => dirs.find((dir) => system.isExecutable(`${dir}/${name}`));
  const piDir = find("pi");
  if (!piDir)
    throw new CliError("pi is not on PATH. Install Pi and make sure `pi` runs in this shell.", 1);
  const pathDirs = [
    ...new Set([
      dirname(system.node.path),
      piDir,
      ...["git", "gh", "unity"].flatMap((name) => find(name) ?? []),
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
    ]),
  ];
  const home = env.PI_SPORE_HOME;
  // systemd splits and expands these characters in unit values.
  for (const path of [system.node.path, system.repoRoot, ...pathDirs, ...(home ? [home] : [])]) {
    if (/[\s"\\$%]/.test(path)) {
      throw new CliError(
        `"${path}" cannot go in a systemd unit: it has whitespace, ", \\, $, or %. Move it to a path without them.`,
        1,
      );
    }
  }
  const unit = unitPath(system);
  const existed = system.readFile(unit) !== undefined;
  // A foreground server holds the lock, so the service would not start.
  if (!existed && (await serverAnswers(deps, base))) {
    throw new CliError(
      `A pi-spore server already runs at ${base}. Stop it (Ctrl+C in its terminal), then run this again.`,
      1,
    );
  }
  const text = [
    "[Unit]",
    "Description=pi-spore agent workbench",
    "After=graphical-session.target",
    "",
    "[Service]",
    `ExecStart=${system.node.path} ${system.repoRoot}/packages/server/dist/main.js`,
    `WorkingDirectory=${system.repoRoot}`,
    `Environment=PATH=${pathDirs.join(":")}`,
    ...(home ? [`Environment=PI_SPORE_HOME=${home}`] : []),
    ...(env.PI_SPORE_PORT ? [`Environment=PI_SPORE_PORT=${env.PI_SPORE_PORT}`] : []),
    // systemd does not read the shell's rc files; the user puts the keys their shell sets here.
    "EnvironmentFile=-%h/.config/pi-spore/service.env",
    "Restart=on-failure",
    "RestartSec=2",
    "",
    "[Install]",
    "WantedBy=graphical-session.target",
    "",
  ].join("\n");
  deps.out(`Unit file: ${unit}`);
  deps.out("");
  deps.out(text);
  if (!yes && !(await system.ask("Write this unit and start the service?"))) {
    deps.out("Nothing changed.");
    return;
  }
  // disable reads the old [Install] and drops its link, such as default.target.wants; it does not stop the service.
  if (existed) await mustRun(system, "systemctl", ["--user", "disable", "pi-spore"]);
  system.writeFile(unit, text);
  await mustRun(system, "systemctl", ["--user", "daemon-reload"]);
  await mustRun(system, "systemctl", ["--user", "enable", "--now", "pi-spore"]);
  deps.out("The pi-spore service is installed.");
  if (existed) deps.out("Run pi-spore restart to use the new unit.");
  deps.out("Open the UI: pi-spore open");
  deps.out("Read the log: pi-spore logs -f");
}

async function serviceUninstall(deps: CliDeps, yes: boolean): Promise<void> {
  const { system } = deps;
  const unit = unitPath(system);
  if (system.readFile(unit) === undefined)
    return deps.out("The pi-spore service is not installed.");
  if (!yes && !(await system.ask("Stop and remove the pi-spore service?"))) {
    deps.out("Nothing changed.");
    return;
  }
  await mustRun(system, "systemctl", ["--user", "disable", "--now", "pi-spore"]);
  system.removeFile(unit);
  await mustRun(system, "systemctl", ["--user", "daemon-reload"]);
  deps.out("The pi-spore service is removed.");
}

/**
 * True to go ahead with a restart. A restart stops the turns of the agents at work, so list them and ask
 * first. A server that does not answer runs nothing, so there is nothing to stop.
 */
async function confirmRestart(deps: CliDeps, base: string): Promise<boolean> {
  if (!(await serverAnswers(deps, base))) {
    deps.out("The pi-spore server does not answer, so no agent is busy.");
    return true;
  }
  const api = new Api(deps, base);
  const { agents } = await api.call("GET", "agents", AgentList);
  const { workspaces } = await api.call("GET", "workspaces", WorkspaceList);
  const busy = agents.filter(
    (agent) =>
      agent.status === "busy" || agent.status === "starting" || (agent.helpersRunning ?? 0) > 0,
  );
  if (busy.length === 0) return true;
  deps.out("These agents are busy. A restart stops their turns:");
  for (const agent of busy) {
    const name = workspaces.find((workspace) => workspace.id === agent.workspaceId)?.name;
    deps.out(
      `  ${agent.id}  ${agent.role}  ${name ?? agent.workspaceId}  ${agent.title ?? "(no messages yet)"}`,
    );
  }
  return deps.system.ask("Restart pi-spore anyway?");
}

/** The step both `restart` and `rebuild` end with: check, ask, restart. */
async function restartService(deps: CliDeps, base: string): Promise<void> {
  if (!(await confirmRestart(deps, base))) return deps.out("Not restarted.");
  await mustRun(deps.system, "systemctl", ["--user", "restart", "pi-spore"]);
  deps.out("pi-spore restarted. Read the log: pi-spore logs -f");
}

async function restart(deps: CliDeps, base: string): Promise<void> {
  if (deps.system.readFile(unitPath(deps.system)) === undefined)
    throw new CliError(
      "The pi-spore service is not installed. Run pi-spore service install, or restart the server in its terminal.",
      1,
    );
  await restartService(deps, base);
}

/** The folder of the node a unit runs, so the build uses the same Node as the service. */
function unitNodeDir(unit: string, path: string): string {
  const start = unit.split("\n").find((line) => line.startsWith("ExecStart="));
  const file = start?.slice("ExecStart=".length).trim().split(/\s+/)[0];
  if (!file)
    throw new CliError(
      `The pi-spore unit at ${path} has no ExecStart line. Run pi-spore service install again.`,
      1,
    );
  return dirname(file);
}

async function rebuild(deps: CliDeps, base: string, args: readonly string[]): Promise<void> {
  const { positional, on } = parseArgs(args, [], ["install"]);
  if (positional.length > 0) throw usageError("rebuild takes only --install");
  const { system, env } = deps;
  const unit = unitPath(system);
  const text = system.readFile(unit);
  const nodeDir = text === undefined ? dirname(system.node.path) : unitNodeDir(text, unit);
  // npm's `#!/usr/bin/env node` must find that same node, so its folder goes first on PATH.
  const options = {
    cwd: system.repoRoot,
    env: { ...env, PATH: env.PATH ? `${nodeDir}:${env.PATH}` : nodeDir },
  };
  const npm = `${nodeDir}/npm`;
  // Never `npm ci` unasked: it deletes node_modules under the running server.
  if (on.has("install")) await mustRun(system, npm, ["ci"], options);
  const code = await exec(system, npm, ["run", "build"], options);
  if (code !== 0)
    throw new CliError(`The build failed (exit ${code}). The running server was not touched.`, 1);
  if (system.platform !== "linux" || text === undefined)
    return deps.out(
      "Build done. The service is not installed; restart the server in its terminal.",
    );
  await restartService(deps, base);
}

async function serverCommand(
  deps: CliDeps,
  base: string,
  command: string,
  args: readonly string[],
): Promise<void> {
  if (command === "start") return start(deps, base, args);
  if (command === "open") {
    if (args.length > 0) throw usageError("open takes no arguments");
    return openBrowser(deps.system, base);
  }
  // The build works on any platform and without a unit; only its last step needs systemd.
  if (command === "rebuild") return rebuild(deps, base, args);
  needLinux(deps.system);
  if (command === "restart") {
    if (args.length > 0) throw usageError("restart takes no arguments");
    return restart(deps, base);
  }
  if (command === "logs") {
    const { positional, on } = parseArgs(
      args.map((arg) => (arg === "-f" ? "--follow" : arg)),
      [],
      ["follow"],
    );
    if (positional.length > 0) throw usageError("logs takes only -f");
    return mustRun(deps.system, "journalctl", [
      "--user",
      "-u",
      "pi-spore",
      ...(on.has("follow") ? ["-f"] : []),
    ]);
  }
  const [sub, ...rest] = args;
  const { positional, on } = parseArgs(rest, [], ["yes"]);
  if (positional.length > 0) throw usageError(`Unknown command: service ${args.join(" ")}`);
  if (sub === "install") return serviceInstall(deps, base, on.has("yes"));
  if (sub === "uninstall") return serviceUninstall(deps, on.has("yes"));
  throw usageError(`Unknown command: service ${args.join(" ")}`);
}

/** One setting's value, checked against the type the command needs. */
function settingList(settings: readonly SettingEntry[], key: string): string[] {
  const entry = settings.find((entry) => entry.key === key);
  if (!entry) throw new CliError(`pi-spore server did not report ${key}`, 1);
  try {
    return parse(Type.Array(Type.String({ minLength: 1 })), entry.value, key);
  } catch (error) {
    throw new CliError(`pi-spore server sent a bad ${key}: ${String(error)}`, 1);
  }
}

/** Advice only: pi-spore never runs tailscale. */
async function remote(api: Api, deps: CliDeps, base: string, json: boolean): Promise<void> {
  const { settings } = await api.call("GET", "projects/settings", SettingsView);
  // No port means we cannot name the port to serve, so say which knob to turn.
  const portText = new URL(base).port;
  if (!portText) {
    throw new CliError(
      `PI_SPORE_URL must name the port pi-spore listens on, such as ${DEFAULT_URL}`,
      1,
    );
  }
  const port = Number(portText);
  const hosts = settingList(settings, "server.allowedHosts");
  const logins = settingList(settings, "server.allowedLogins");
  const serve = `tailscale serve --bg ${port}`;
  if (json) {
    return deps.out(
      JSON.stringify({
        port,
        allowedHosts: hosts,
        allowedLogins: logins,
        serve,
        urls: hosts.map((host) => `https://${host}/`),
      }),
    );
  }
  if (hosts.length === 0) {
    deps.out("Remote access is off.");
    deps.out(
      "1. Find this machine's name: tailscale status --json (Self.DNSName, without the last dot).",
    );
    deps.out("2. Add it and your Tailscale login to ~/.pi-spore/settings.json:");
    deps.out('   {"server": {"allowedHosts": ["<name>"], "allowedLogins": ["<you@example.com>"]}}');
    deps.out("3. Restart pi-spore, then run pi-spore remote again.");
    return;
  }
  deps.out(`Run once (it stays on after a reboot): ${serve}`);
  for (const host of hosts) deps.out(`Open: https://${host}/`);
  deps.out(`Allowed logins: ${logins.join(", ")}`);
  deps.out("Turn off: tailscale serve --https=443 off");
  deps.out("Never use tailscale funnel: it publishes pi-spore to the internet.");
  deps.out(
    "Phone notifications: add the page to the Home Screen, open it from there, and tap Turn on notifications on Home.",
  );
}

async function projectCommand(
  api: Api,
  deps: CliDeps,
  args: string[],
  json: boolean,
): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === "list" && rest.length === 0) {
    const { projects } = await api.call("GET", "projects", ProjectList);
    if (json) return deps.out(JSON.stringify(projects));
    if (projects.length === 0)
      return deps.out("No projects. Add one with: pi-spore project add <path>");
    for (const project of projects) deps.out(projectLine(project));
    return;
  }
  if (sub === "add") {
    const { positional, options } = parseArgs(rest, ["name"]);
    if (positional.length !== 1) throw usageError("project add takes one path");
    const request = {
      path: deps.resolvePath(positional[0] as string),
      ...(options.name ? { name: options.name } : {}),
    };
    const { project } = await api.call("POST", "projects", ProjectBody, request);
    return deps.out(json ? JSON.stringify(project) : `Added ${projectLine(project)}`);
  }
  if (sub === "rm" && rest.length === 1) {
    const project = await api.project(rest[0] as string);
    await api.call("DELETE", `projects/${project.id}`, Type.Object({ removed: Type.String() }));
    return deps.out(
      json ? JSON.stringify({ removed: project.id }) : `Removed ${project.slug} (files kept)`,
    );
  }
  throw usageError(`Unknown command: project ${args.join(" ")}`);
}

const MODES: readonly Isolation[] = ["new", "existing", "in-place"];

async function workspaceCommand(
  api: Api,
  deps: CliDeps,
  args: string[],
  json: boolean,
): Promise<void> {
  const [sub, ...rest] = args;
  const print = (workspace: Workspace, verb: string) =>
    deps.out(json ? JSON.stringify(workspace) : `${verb} ${workspaceLine(workspace)}`);

  if (sub === "list") {
    const { positional, options } = parseArgs(rest, ["project", "state"]);
    if (positional.length > 0) throw usageError("ws list takes no positional arguments");
    const query = new URLSearchParams();
    if (options.project) query.set("projectId", (await api.project(options.project)).id);
    if (options.state) query.set("state", options.state);
    const { workspaces } = await api.call("GET", `workspaces?${query}`, WorkspaceList);
    if (json) return deps.out(JSON.stringify(workspaces));
    if (workspaces.length === 0) return deps.out("No workspaces.");
    for (const workspace of workspaces) deps.out(workspaceLine(workspace));
    return;
  }
  if (sub === "new") {
    const { positional, options, lists } = parseArgs(rest, ["mode", "line", "base"], [], ["set"]);
    if (positional.length < 2) throw usageError("ws new takes a project and a name");
    const mode = (options.mode ?? "new") as Isolation;
    if (!MODES.includes(mode)) throw usageError(`--mode must be one of ${MODES.join(", ")}`);
    const settings = settingsFrom(lists.set);
    const project = await api.project(positional[0] as string);
    const result = await api.call("POST", "workspaces", CreateWorkspaceResponse, {
      projectId: project.id,
      name: positional.slice(1).join(" "),
      isolation: mode,
      ...(options.line ? { line: options.line } : {}),
      ...(options.base ? { base: options.base } : {}),
      ...(settings ? { settings } : {}),
    });
    if (json) deps.out(JSON.stringify(result));
    else {
      for (const warning of result.warnings) deps.err(`warning: ${warning}`);
      print(result.workspace, "Created");
      if (result.copied.length > 0) deps.out(`Copied: ${result.copied.join(", ")}`);
    }
    return reportSteps(deps, result.steps, json);
  }
  if (sub === "rename" && rest.length >= 2) {
    const [id, ...name] = rest;
    const { workspace } = await api.call("PATCH", `workspaces/${id}`, WorkspaceBody, {
      name: name.join(" "),
    });
    return print(workspace, "Renamed");
  }
  if ((sub === "park" || sub === "resume") && rest.length === 1) {
    const { workspace } = await api.call("POST", `workspaces/${rest[0]}/${sub}`, WorkspaceBody);
    return print(workspace, sub === "park" ? "Parked" : "Resumed");
  }
  if (sub === "archive") {
    const { positional, on } = parseArgs(rest, [], ["force"]);
    if (positional.length !== 1) throw usageError("ws archive takes one workspace id");
    const result = await api.call(
      "POST",
      `workspaces/${positional[0]}/archive`,
      ArchiveWorkspaceResponse,
      {
        ...(on.has("force") ? { force: true } : {}),
      },
    );
    if (json) deps.out(JSON.stringify(result));
    else print(result.workspace, "Archived");
    return reportSteps(deps, result.steps, json);
  }
  if (sub === "diff") {
    const { positional, options, on } = parseArgs(rest, ["commit"], ["staged", "commits"]);
    if (positional.length !== 1) throw usageError("ws diff takes one workspace id");
    const picked = [on.has("staged"), on.has("commits"), options.commit !== undefined].filter(
      Boolean,
    );
    if (picked.length > 1) throw usageError("Use one of --staged, --commits, and --commit");
    const query = new URLSearchParams();
    if (on.has("staged")) query.set("scope", "staged");
    if (on.has("commits")) query.set("scope", "line");
    if (options.commit) {
      query.set("scope", "record");
      query.set("record", options.commit);
    }
    const result = await api.call(
      "GET",
      `changes/workspaces/${positional[0]}/diff?${query}`,
      DiffList,
    );
    if (json) return deps.out(JSON.stringify(result));
    if (result.diffs.length === 0) return deps.out("No changes.");
    for (const diff of result.diffs) printDiff(deps, diff);
    if (result.truncated) deps.err("More files changed than shown.");
    return;
  }
  throw usageError(`Unknown command: ws ${args.join(" ")}`);
}

const STATUS_LETTERS = { added: "A", modified: "M", deleted: "D", renamed: "R" } as const;

/** One file's diff in the usual unified form, with a header line of status, path, and counts. */
function printDiff(deps: CliDeps, diff: FileDiff): void {
  const { file } = diff;
  const path = file.oldPath ? `${file.oldPath} -> ${file.path}` : file.path;
  deps.out(`${STATUS_LETTERS[file.status]} ${path}  +${file.additions} -${file.deletions}`);
  if (diff.note === "binary") deps.out("  (binary file)");
  if (diff.note === "too_large") deps.out("  (too large to show)");
  for (const hunk of diff.hunks) {
    const oldCount = hunk.lines.filter((line) => line.kind !== "add").length;
    const newCount = hunk.lines.filter((line) => line.kind !== "del").length;
    deps.out(
      `@@ -${hunk.oldStart},${oldCount} +${hunk.newStart},${newCount} @@${hunk.section ? ` ${hunk.section}` : ""}`,
    );
    for (const line of hunk.lines) {
      deps.out(`${line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}${line.text}`);
      if (line.noNewline) deps.out("\\ No newline at end of file");
    }
  }
  deps.out("");
}

/** Prints what setup or teardown did. A failed step exits 1, though the workspace change happened. */
function reportSteps(deps: CliDeps, steps: readonly StepReport[], json: boolean): void {
  const failed = steps.filter((step) => !step.ok);
  if (!json) for (const step of steps.filter((candidate) => candidate.ok)) deps.out(step.message);
  if (failed.length > 0) throw new CliError(failed.map((step) => step.message).join("\n"), 1);
}

const ActionRunBody = Type.Object({ run: ActionRun });

async function actionCommand(
  api: Api,
  deps: CliDeps,
  args: string[],
  json: boolean,
): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === "list" && rest.length === 1) {
    const { actions } = await api.call("GET", `actions/workspaces/${rest[0]}`, ActionList);
    if (json) return deps.out(JSON.stringify(actions));
    if (actions.length === 0) return deps.out("No actions in .pi-spore/config.toml.");
    for (const action of actions) {
      const command = typeof action.run === "string" ? `sh -c ${action.run}` : action.run.join(" ");
      const flags = action.exclusive ? "  [exclusive]" : "";
      deps.out(`${action.name.padEnd(16)} ${command}  (${action.source})${flags}`);
    }
    return;
  }
  if (sub === "run" && rest.length === 2) {
    const { run: started } = await api.call(
      "POST",
      `actions/workspaces/${rest[0]}/runs`,
      ActionRunBody,
      { action: rest[1] },
    );
    if (!json) deps.err(`Run ${started.id} (${started.status}), log: ${started.logPath}`);
    // The server holds each request until there is new output or the run ends, so this loop does not spin.
    let from = 0;
    let run = started;
    for (;;) {
      const log = await api.call(
        "GET",
        `actions/runs/${started.id}/log?from=${from}&wait=15000`,
        ActionLog,
      );
      if (!json) deps.write(log.text);
      from = log.end;
      run = log.run;
      if (run.status !== "queued" && run.status !== "running" && log.end >= log.size) break;
    }
    if (json) deps.out(JSON.stringify(run));
    if (run.status !== "succeeded") {
      const how =
        run.exitCode !== undefined ? `exit code ${run.exitCode}` : (run.error ?? run.status);
      throw new CliError(`Action ${run.action} ${run.status} (${how})`, 1);
    }
    return;
  }
  if (sub === "cancel" && rest.length === 1) {
    const { run } = await api.call("POST", `actions/runs/${rest[0]}/cancel`, ActionRunBody);
    return deps.out(json ? JSON.stringify(run) : `Run ${run.id} ${run.status}`);
  }
  throw usageError(`Unknown command: action ${args.join(" ")}`);
}

const AgentBody = Type.Object({ agent: AgentSchema });

function chatLine(chat: Agent): string {
  const kind = chat.kind !== "worker" ? chat.kind : chat.active ? "worker" : "older";
  const from = chat.forkedFrom ? `  (from ${chat.forkedFrom})` : "";
  return `${chat.id}  ${kind.padEnd(6)}  ${chat.status.padEnd(8)}  ${chat.title ?? "(no messages yet)"}${from}`;
}

async function chatCommand(api: Api, deps: CliDeps, args: string[], json: boolean): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === "list") {
    const { positional } = parseArgs(rest, []);
    if (positional.length !== 1) throw usageError("chat list takes one workspace id");
    const { agents } = await api.call(
      "GET",
      `agents?workspaceId=${encodeURIComponent(positional[0] as string)}`,
      AgentList,
    );
    if (json) return deps.out(JSON.stringify(agents));
    if (agents.length === 0)
      return deps.out("No chats yet. Start one: pi-spore chat new <workspace>");
    for (const chat of agents) deps.out(chatLine(chat));
    return;
  }
  if (sub === "new") {
    const { positional, on } = parseArgs(rest, [], ["side", "fork"]);
    if (positional.length !== 1) throw usageError("chat new takes one workspace id");
    if (on.has("fork") && !on.has("side")) throw usageError("--fork needs --side");
    const { agent } = await api.call("POST", "agents/chats", AgentBody, {
      workspaceId: positional[0],
      kind: on.has("side") ? "side" : "worker",
      ...(on.has("fork") ? { fork: true } : {}),
    });
    return deps.out(json ? JSON.stringify(agent) : `Started ${chatLine(agent)}`);
  }
  throw usageError(`Unknown command: chat ${args.join(" ")}`);
}

const CardBody = Type.Object({ card: CardSchema });

function cardLine(card: Card, projects: readonly Project[]): string {
  const project = card.projectId
    ? (projects.find((candidate) => candidate.id === card.projectId)?.slug ?? card.projectId)
    : "-";
  const extras = [
    card.due ? `due ${card.due}` : "",
    card.labels.length ? `[${card.labels.join(", ")}]` : "",
    card.blocked ? "blocked" : "",
  ].filter((extra) => extra !== "");
  return `${card.id}  ${card.column.padEnd(11)} ${project.padEnd(16)} ${card.title}${extras.length ? `  ${extras.join("  ")}` : ""}`;
}

function columnArg(value: string): CardColumn {
  if (!(CARD_COLUMNS as readonly string[]).includes(value)) {
    throw usageError(`The column must be one of ${CARD_COLUMNS.join(", ")}`);
  }
  return value as CardColumn;
}

async function cardCommand(api: Api, deps: CliDeps, args: string[], json: boolean): Promise<void> {
  const [sub, ...rest] = args;
  const projects = async () => (await api.call("GET", "projects", ProjectList)).projects;
  if (sub === "list") {
    const { positional, options } = parseArgs(rest, ["project", "label"]);
    if (positional.length > 0) throw usageError("card list takes no positional arguments");
    const query = new URLSearchParams();
    if (options.project) query.set("projectId", (await api.project(options.project)).id);
    if (options.label) query.set("label", options.label);
    const { cards } = await api.call("GET", `kanban/cards?${query}`, CardList);
    if (json) return deps.out(JSON.stringify(cards));
    if (cards.length === 0) return deps.out("No cards.");
    const known = await projects();
    for (const card of cards) deps.out(cardLine(card, known));
    return;
  }
  if (sub === "add") {
    const { positional, options } = parseArgs(rest, ["project", "due", "label", "column"]);
    if (positional.length === 0) throw usageError("card add takes a title");
    const project = options.project ? await api.project(options.project) : undefined;
    const { card } = await api.call("POST", "kanban/cards", CardBody, {
      title: positional.join(" "),
      ...(project ? { projectId: project.id } : {}),
      ...(options.due ? { due: options.due } : {}),
      ...(options.label ? { labels: [options.label] } : {}),
      ...(options.column ? { column: columnArg(options.column) } : {}),
    });
    return deps.out(
      json ? JSON.stringify(card) : `Added ${cardLine(card, project ? [project] : [])}`,
    );
  }
  if (sub === "move" && rest.length === 2) {
    const column = columnArg(rest[1] as string);
    const { card } = await api.call("POST", `kanban/cards/${rest[0]}/move`, CardBody, { column });
    return deps.out(json ? JSON.stringify(card) : `Moved ${cardLine(card, await projects())}`);
  }
  if (sub === "rm" && rest.length === 1) {
    await api.call("DELETE", `kanban/cards/${rest[0]}`, Type.Object({ removed: Type.String() }));
    return deps.out(json ? JSON.stringify({ removed: rest[0] }) : `Removed card ${rest[0]}`);
  }
  if (sub === "start") {
    const { positional, options, on } = parseArgs(
      rest,
      ["workspace", "mode", "line", "base"],
      ["new", "run", "blocked-ok"],
    );
    if (positional.length !== 1) throw usageError("card start takes one card id");
    const targets = [on.has("new"), on.has("run"), options.workspace !== undefined];
    if (targets.filter(Boolean).length !== 1)
      throw usageError("card start needs one of --new, --workspace <id>, or --run");
    if (options.workspace && (options.mode || options.line || options.base))
      throw usageError("--mode, --line, and --base go with --new only");
    if (on.has("run") && (options.mode || options.line))
      throw usageError("--run takes --base only");
    const mode = (options.mode ?? "new") as Isolation;
    if (!MODES.includes(mode)) throw usageError(`--mode must be one of ${MODES.join(", ")}`);
    const request = options.workspace
      ? { workspaceId: options.workspace }
      : on.has("run")
        ? { run: true, ...(options.base ? { base: options.base } : {}) }
        : {
            isolation: mode,
            ...(options.line ? { line: options.line } : {}),
            ...(options.base ? { base: options.base } : {}),
          };
    const result = await api.call(
      "POST",
      `kanban/cards/${positional[0]}/start`,
      StartCardResponse,
      {
        ...request,
        ...(on.has("blocked-ok") ? { confirmBlocked: true } : {}),
      },
    );
    if (json) return deps.out(JSON.stringify(result));
    for (const warning of result.created?.warnings ?? []) deps.err(`warning: ${warning}`);
    deps.out(`Started ${cardLine(result.card, await projects())}`);
    deps.out(
      result.run
        ? `In run ${result.run.id} (${workspaceLine(result.workspace)})`
        : `In ${workspaceLine(result.workspace)}`,
    );
    deps.out(`Brief sent to ${result.run ? "coordinator " : ""}chat ${result.chatId}`);
    return reportSteps(deps, result.created?.steps ?? [], json);
  }
  throw usageError(`Unknown command: card ${args.join(" ")}`);
}

const ApprovalBody = Type.Object({ approval: ApprovalSchema });

function approvalLine(approval: Approval): string {
  const state = approval.state === "open" ? "" : `  ${approval.state}`;
  return `${approval.id}  ${approval.title}${state}\n    reason: ${approval.reason}`;
}

async function approvalsCommand(
  api: Api,
  deps: CliDeps,
  args: string[],
  json: boolean,
): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === "list") {
    const { positional, on } = parseArgs(rest, [], ["all"]);
    if (positional.length > 0) throw usageError("approvals list takes no positional arguments");
    const { approvals } = await api.call(
      "GET",
      `attention/approvals${on.has("all") ? "" : "?state=open"}`,
      ApprovalList,
    );
    if (json) return deps.out(JSON.stringify(approvals));
    if (approvals.length === 0) return deps.out("No approvals waiting.");
    for (const approval of approvals) deps.out(approvalLine(approval));
    return;
  }
  if (sub === "approve" && rest.length === 1) {
    const { approval } = await api.call(
      "POST",
      `attention/approvals/${rest[0]}/approve`,
      ApprovalBody,
      {},
    );
    return deps.out(
      json ? JSON.stringify(approval) : `Approved ${approval.id}: ${approval.outcome ?? ""}`,
    );
  }
  if (sub === "decline") {
    const { positional, options } = parseArgs(rest, ["note"]);
    if (positional.length !== 1) throw usageError("approvals decline takes one approval id");
    const { approval } = await api.call(
      "POST",
      `attention/approvals/${positional[0]}/decline`,
      ApprovalBody,
      options.note ? { note: options.note } : {},
    );
    return deps.out(json ? JSON.stringify(approval) : `Declined ${approval.id}`);
  }
  throw usageError(`Unknown command: approvals ${args.join(" ")}`);
}

/** One row of Home: an item that needs the user, or running work. `id` is unique across kinds. */
interface InboxEntry {
  id: string;
  kind: InboxItem["kind"] | "running";
  at: number;
  link: string;
  item: InboxItem | RunningItem;
}

function inboxEntries({ items, running }: Inbox): InboxEntry[] {
  const link = (entry: Exclude<InboxItem, { kind: "notice" }> | RunningItem) =>
    `#/workspaces/${entry.workspace.id}/chats/${entry.chat.id}`;
  return [
    ...items.map((item): InboxEntry => {
      if (item.kind === "notice")
        return {
          id: `notice:${item.source}:${item.id}`,
          kind: "notice",
          at: item.at,
          link: item.href,
          item,
        };
      const id =
        item.kind === "question"
          ? item.question.id
          : item.kind === "approval"
            ? item.approval.id
            : item.kind === "dialog"
              ? `${item.agentId}:${item.dialog.id}`
              : item.agentId;
      return { id: `${item.kind}:${id}`, kind: item.kind, at: item.at, link: link(item), item };
    }),
    ...running.map(
      (item): InboxEntry => ({
        id: `running:${item.agentId}`,
        kind: "running",
        at: item.since,
        link: link(item),
        item,
      }),
    ),
  ];
}

function age(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

/** Markdown from the step, on one line, so the terminal keeps one entry per line. */
const flat = (text: string) => text.replace(/\n/g, " ");

/**
 * One step of a question with several steps: its prompt, then its options. Previews are long Markdown for the
 * browser, so they stay out of the terminal.
 */
function stepLines(step: QuestionStep, index: number, total: number): string[] {
  const recommended =
    step.type === "confirm" && step.recommended !== undefined
      ? ` (recommended: ${step.recommended ? "yes" : "no"})`
      : "";
  const lines = [
    `step ${index + 1} of ${total} (${step.type}): ${flat(step.prompt)}${recommended}`,
  ];
  if (step.type === "select" || step.type === "multiselect")
    step.options.forEach((option, i) => {
      lines.push(`  - ${option.label}${i === step.recommended ? " (recommended)" : ""}`);
      if (option.description) lines.push(`    ${flat(option.description)}`);
    });
  return lines;
}

const placeOf = ({ item }: InboxEntry) =>
  "workspace" in item ? `${item.workspace.projectName} / ${item.workspace.name}` : item.source;

function inboxDetails(entry: InboxEntry): string[] {
  const { item } = entry;
  if ("status" in item)
    return [`status: ${item.status}`, ...(item.detail ? [`detail: ${item.detail}`] : [])];
  switch (item.kind) {
    case "question": {
      const { question } = item;
      // The old form (`choices`) and a lone text step print as before; any other step needs its own lines.
      const [first] = question.steps;
      if (question.steps.length === 1 && (question.choices || first?.type === "text"))
        return [
          `question: ${question.question}`,
          ...(question.choices
            ? [
                `choices: ${question.choices
                  .map((choice, i) =>
                    i === question.recommended ? `${choice} (recommended)` : choice,
                  )
                  .join(", ")}`,
              ]
            : []),
        ];
      return [
        `question: ${question.question}`,
        ...question.steps.flatMap((step, i) => stepLines(step, i, question.steps.length)),
        `answer: on Home, at ${entry.link}`,
      ];
    }
    case "approval":
      return [
        `gate: ${item.approval.kind}`,
        `title: ${item.approval.title}`,
        `reason: ${item.approval.reason}`,
        `subject: ${JSON.stringify(item.approval.subject)}`,
      ];
    case "dialog": {
      const { method, title, message, options, placeholder, prefill } = item.dialog;
      return [
        `dialog: ${method}`,
        ...(title ? [`title: ${title}`] : []),
        ...(message ? [`message: ${message}`] : []),
        ...(options ? [`options: ${options.join(", ")}`] : []),
        ...(placeholder ? [`placeholder: ${placeholder}`] : []),
        ...(prefill ? [`prefill: ${prefill}`] : []),
      ];
    }
    case "failed":
      return [`error: ${item.error}`];
    case "finished":
      return ["The agent's last run ended. It waits for you."];
    case "notice":
      return [
        `source: ${item.source}`,
        `title: ${item.title}`,
        ...(item.detail ? [`detail: ${item.detail}`] : []),
      ];
  }
}

async function inboxCommand(api: Api, deps: CliDeps, args: string[], json: boolean): Promise<void> {
  const [sub, ...rest] = args;
  if (!(sub === "list" && rest.length === 0) && !(sub === "show" && rest.length === 1))
    throw usageError(
      sub === "list" ? "inbox list takes no arguments" : `Unknown command: inbox ${args.join(" ")}`,
    );
  const entries = inboxEntries(await api.call("GET", "attention/inbox", Inbox));
  if (sub === "list") {
    if (json) return deps.out(JSON.stringify(entries));
    if (entries.length === 0) return deps.out("Nothing needs you.");
    for (const entry of entries)
      deps.out(
        `${entry.id}  ${entry.kind}  ${age(deps.now() - entry.at)}  ${placeOf(entry)}  ${entry.link}`,
      );
    return;
  }
  const entry = entries.find((candidate) => candidate.id === rest[0]);
  if (!entry) throw new CliError(`No inbox item "${rest[0]}". See: pi-spore inbox list`, 1);
  if (json) return deps.out(JSON.stringify(entry));
  const { item } = entry;
  for (const line of [
    `id: ${entry.id}`,
    `kind: ${entry.kind}`,
    `age: ${age(deps.now() - entry.at)}`,
    ...("chat" in item
      ? [
          `workspace: ${placeOf(entry)}`,
          `chat: ${item.chat.title ?? item.chat.id} (${item.chat.kind})`,
        ]
      : []),
    `link: ${entry.link}`,
    ...inboxDetails(entry),
  ])
    deps.out(line);
}

function jobLine(job: Job): string {
  return `${job.id}  ${job.kind}  ${job.state}  ${job.step}${job.error ? `  ${job.error}` : ""}`;
}

async function jobsCommand(api: Api, deps: CliDeps, args: string[], json: boolean): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === "retry" || sub === "cancel") {
    if (rest.length !== 1) throw usageError(`jobs ${sub} takes one job id`);
    const job = await api.call("POST", `jobs/${rest[0]}/${sub}`, Job, {});
    return deps.out(json ? JSON.stringify(job) : `${job.id} is now ${job.state}`);
  }
  const { positional, on } = parseArgs(args, [], ["all"]);
  if (positional.length > 0) throw usageError(`Unknown command: jobs ${args.join(" ")}`);
  const query = on.has("all")
    ? `?${JobState.anyOf.map((state) => `state=${state.const}`).join("&")}`
    : "";
  const { jobs } = await api.call("GET", `jobs${query}`, JobList);
  if (json) return deps.out(JSON.stringify(jobs));
  if (jobs.length === 0) return deps.out("No jobs.");
  for (const job of jobs) deps.out(jobLine(job));
}

const RunBody = Type.Object({ run: PipelineRunSchema });

function runLine(run: PipelineRun): string {
  const stage = run.stages[run.stageIndex]?.name ?? "-";
  const note = run.blocked ? `  blocked: ${run.blocked}` : run.message ? `  ${run.message}` : "";
  return `${run.id}  ${run.state.padEnd(12)} ${run.pipelineId}${run.name ? ` "${run.name}"` : ""}  stage ${stage}${note.split("\n")[0]}`;
}

function turnLines(turn: PipelineTurn): string[] {
  const { report } = turn;
  const lines = [
    `  ${turn.kind} round ${turn.round}  ${turn.role}  chat ${turn.agentId}  ${report ? (report.verdict ?? "reported") : "waiting for report"}`,
  ];
  if (!report) return lines;
  lines.push(`    ${report.summary.split("\n").join("\n    ")}`);
  for (const severity of ["blocking", "important", "minor"] as const) {
    for (const finding of (report.findings ?? []).filter((found) => found.severity === severity)) {
      const where = finding.file
        ? ` (${finding.file}${finding.line ? `:${finding.line}` : ""})`
        : "";
      lines.push(`    ${severity}: ${finding.title}${where}`);
    }
  }
  for (const test of report.tests ?? [])
    lines.push(
      `    test: ${test.name}${test.regression ? "  regression" : ""}${test.proof ? `  proof ${test.proof}` : ""}`,
    );
  if (report.earlyStop) {
    const { stop, probability, error } = report.earlyStop;
    const chance = probability === undefined ? "" : ` (${Math.round(probability * 100)}%)`;
    lines.push(`    Jev: ${stop ? "stop" : "go on"}${chance}${error ? `  ${error}` : ""}`);
  }
  return lines;
}

function printRun(deps: CliDeps, run: PipelineRun): void {
  deps.out(`Run ${run.id}  ${run.pipelineId} (${run.source})  ${run.state}`);
  if (run.name) deps.out(`Name ${run.name}`);
  deps.out(`Workspace ${run.workspaceId}`);
  if (run.message) deps.out(`Message: ${run.message}`);
  if (run.blocked)
    deps.out(`Blocked: ${run.blocked}\nFix it, then: pi-spore pipeline retry ${run.id}`);
  run.stages.forEach((stage, index) => {
    deps.out("");
    deps.out(`Stage ${stage.name}${index === run.stageIndex ? "  (current)" : ""}`);
    const turns = run.turns.filter((turn) => turn.stageIndex === index);
    if (turns.length === 0 && stage.gates) deps.out(`  gates: ${stage.gates.join(", ")}`);
    for (const turn of turns) for (const line of turnLines(turn)) deps.out(line);
  });
}

async function pipelineCommand(
  api: Api,
  deps: CliDeps,
  args: string[],
  json: boolean,
): Promise<void> {
  const [sub, ...rest] = args;
  const show = (run: PipelineRun, verb: string) =>
    deps.out(json ? JSON.stringify(run) : `${verb} ${runLine(run)}`);
  if (sub === "list" && rest.length === 1) {
    const { pipelines } = await api.call("GET", `pipelines/workspaces/${rest[0]}`, PipelineList);
    if (json) return deps.out(JSON.stringify(pipelines));
    if (pipelines.length === 0) return deps.out("No pipelines.");
    for (const pipeline of pipelines) {
      const what = pipeline.error
        ? `error: ${pipeline.error}`
        : (pipeline.stages ?? []).map((stage) => stage.name).join(" > ");
      deps.out(`${pipeline.id.padEnd(20)} ${pipeline.source.padEnd(9)} ${what}`);
    }
    return;
  }
  if (sub === "start") {
    const { positional, options } = parseArgs(rest, ["brief", "brief-file", "name"]);
    if (positional.length !== 2)
      throw usageError("pipeline start takes a workspace and a pipeline");
    if ((options.brief === undefined) === (options["brief-file"] === undefined))
      throw usageError("pipeline start needs --brief <text> or --brief-file <path>");
    const brief = options.brief ?? readBriefFile(deps.resolvePath(options["brief-file"] as string));
    const { run } = await api.call("POST", `pipelines/workspaces/${positional[0]}/runs`, RunBody, {
      pipeline: positional[1],
      brief,
      ...(options.name === undefined ? {} : { name: options.name }),
    });
    return show(run, "Started");
  }
  if (sub === "runs" && rest.length === 1) {
    const { runs } = await api.call("GET", `pipelines/workspaces/${rest[0]}/runs`, PipelineRunList);
    if (json) return deps.out(JSON.stringify(runs));
    if (runs.length === 0) return deps.out("No runs.");
    for (const run of runs) deps.out(runLine(run));
    return;
  }
  if (sub === "show" && rest.length === 1) {
    const { run } = await api.call("GET", `pipelines/runs/${rest[0]}`, RunBody);
    return json ? deps.out(JSON.stringify(run)) : printRun(deps, run);
  }
  if ((sub === "cancel" || sub === "retry") && rest.length === 1) {
    const { run } = await api.call("POST", `pipelines/runs/${rest[0]}/${sub}`, RunBody, {});
    return show(run, sub === "cancel" ? "Cancelled" : "Retried");
  }
  throw usageError(`Unknown command: pipeline ${args.join(" ")}`);
}

/** "23/30 (77%)": the sample size sits next to the share. */
const share = (count: number, total: number) =>
  `${count}/${total}${total > 0 ? ` (${Math.round((count / total) * 100)}%)` : ""}`;

const TOO_LITTLE = "  too little data";

const DAY_MS = 86_400_000;
const DEFAULT_SINCE = "30d";

async function performanceQuery(
  api: Api,
  deps: CliDeps,
  options: Record<string, string>,
  names: readonly string[],
): Promise<URLSearchParams> {
  const query = new URLSearchParams();
  const since = options.since ?? DEFAULT_SINCE;
  if (since !== "all") {
    const days = /^\d+d$/.test(since) ? Number.parseInt(since, 10) : 0;
    if (days < 1)
      throw usageError(`--since takes <n>d with n of 1 or more, or all, got "${since}"`);
    query.set("since", String(deps.now() - days * DAY_MS));
  }
  if (options.project) query.set("projectId", (await api.project(options.project)).id);
  for (const name of names) if (options[name] !== undefined) query.set(name, options[name]);
  return query;
}

const dollars = (value: number) => `$${value.toFixed(2)}`;
const percent = (fraction: number | null) =>
  fraction === null ? "-" : `${Math.round(fraction * 100)}%`;
const minutes = (ms: number | undefined) => (ms === undefined ? "-" : (ms / 60_000).toFixed(1));
const seconds = (ms: number | null) => (ms === null ? "-" : (ms / 1000).toFixed(1));
const rounded = (value: number | null) => (value === null ? "-" : String(Math.round(value)));

/** Values joined by "/", then the sample size; a sample under `minSample` ends with "*". */
const speed = (values: (number | null)[], n: number, minSample: number, format = rounded) =>
  `${values.map(format).join("/")} (n=${n})${n < minSample ? "*" : ""}`;

const SPEEDS = [
  { label: "decode", key: "decodeTps", format: rounded },
  { label: "prefill", key: "prefillTps", format: rounded },
  { label: "first token", key: "firstTokenMs", format: seconds },
] as const;

/** Left-aligned columns; the last one is not padded. */
function table(rows: string[][]): string[] {
  const widths = rows[0]?.map((_, column) =>
    Math.max(...rows.map((row) => row[column]?.length ?? 0)),
  );
  return rows.map((row) =>
    row
      .map((cell, column) =>
        column === row.length - 1 ? cell : cell.padEnd((widths?.[column] ?? 0) + 2),
      )
      .join("")
      .trimEnd(),
  );
}

const ranked = (counts: Record<string, number>) =>
  Object.entries(counts)
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .map(([name, count]) => `${name} ${count}`)
    .join(", ");

function mixLine(model: ModelPerformance): string {
  const parts = [`roles ${ranked(model.mix.roles)}; stages ${ranked(model.mix.stages)}`];
  if (model.backfilledCalls > 0) parts.push(`backfilled ${model.backfilledCalls}`);
  return `  ${parts.join("  ")}`;
}

const refOf = (model: ModelPerformance) => `${model.provider}/${model.model}`;
const day = (at: number) => new Date(at).toISOString().slice(0, 10);

function modelLines(models: ModelPerformance[], minSample: number, oldestRawAt: number | null) {
  const rows = [
    ["model", "calls", "decode tok/s", "prefill tok/s", "first token s", "cache", "failed", "cost"],
  ];
  for (const model of models) {
    const [decode, prefill, first] = SPEEDS.map(({ key, format }) =>
      speed([model[key].p50, model[key].p90], model[key].n, minSample, format),
    ) as [string, string, string];
    rows.push([
      refOf(model),
      String(model.calls),
      decode,
      prefill,
      first,
      percent(model.cacheShare),
      String(model.failures),
      dollars(model.cost),
    ]);
  }
  const lines = table(rows);
  const out = [lines[0] as string];
  models.forEach((model, index) => {
    out.push(lines[index + 1] as string, mixLine(model));
  });
  const small = models.some((model) => SPEEDS.some(({ key }) => model[key].n < minSample));
  if (small) out.push(`* fewer than ${minSample} samples`);
  if (oldestRawAt !== null) out.push(`Raw rows since ${day(oldestRawAt)}`);
  return out;
}

const MODEL_FILTERS = ["role", "place", "stage"] as const;

async function usageModels(api: Api, deps: CliDeps, args: string[], json: boolean) {
  const { positional, options } = parseArgs(args, ["since", "project", ...MODEL_FILTERS]);
  if (positional.length > 0) throw usageError("usage models takes no positional arguments");
  const query = await performanceQuery(api, deps, options, MODEL_FILTERS);
  const body = await api.call("GET", `usage/models?${query}`, ModelsPerformanceResponse);
  if (json) return deps.out(JSON.stringify(body));
  if (body.models.length === 0) return deps.out("No calls in this range.");
  for (const line of modelLines(body.models, body.minSample, body.oldestRawAt)) deps.out(line);
}

async function usageCompare(api: Api, deps: CliDeps, args: string[], json: boolean) {
  const { positional, options } = parseArgs(args, ["since", "project", ...MODEL_FILTERS]);
  if (positional.length !== 2) throw usageError("usage compare takes two models");
  const query = await performanceQuery(api, deps, options, MODEL_FILTERS);
  const { models, minSample } = await api.call(
    "GET",
    `usage/models?${query}`,
    ModelsPerformanceResponse,
  );
  const pair = positional.map((ref) => {
    const found = models.find((model) => refOf(model) === ref);
    if (!found) throw new CliError(`No calls of ${ref} in this range`, 1);
    return found;
  }) as [ModelPerformance, ModelPerformance];
  if (json) return deps.out(JSON.stringify({ models: pair, minSample }));
  const [a, b] = pair;
  const both = (cell: (model: ModelPerformance) => string, label: string) => [
    label,
    cell(a),
    cell(b),
  ];
  const speedRows = SPEEDS.flatMap(({ label, key, format }) =>
    (["p50", "p90"] as const).map((percentile) =>
      both(
        (model) => speed([model[key][percentile]], model[key].n, minSample, format),
        `${label} ${percentile}`,
      ),
    ),
  );
  const rows = [
    ["", refOf(a), refOf(b)],
    both((model) => String(model.calls), "calls"),
    both((model) => String(model.timedCalls), "timed calls"),
    ...speedRows,
    both((model) => percent(model.cacheShare), "cache share"),
    both((model) => String(model.failures), "failures"),
    both((model) => String(model.tokens.output), "output tokens"),
    both((model) => dollars(model.cost), "cost"),
  ];
  for (const line of table(rows)) deps.out(line);
  for (const model of pair) {
    deps.out(refOf(model));
    deps.out(mixLine(model));
  }
}

const localMinute = (at: number | undefined) => {
  if (at === undefined) return "-";
  const date = new Date(at);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
};

async function usageRuns(api: Api, deps: CliDeps, args: string[], json: boolean) {
  const { positional, options } = parseArgs(args, ["since", "project", "model"]);
  if (positional.length > 0) throw usageError("usage runs takes no positional arguments");
  const query = await performanceQuery(api, deps, options, ["model"]);
  const body = await api.call("GET", `usage/runs?${query}`, RunsPerformanceResponse);
  if (json) return deps.out(JSON.stringify(body));
  if (body.runs.length === 0) return deps.out("No runs in this range.");
  const rows = [
    [
      "started",
      "run",
      "state",
      "wall min",
      "worker min/wait",
      "calls",
      "cost",
      "verdict/rounds",
      "card",
    ],
  ];
  for (const run of body.runs) {
    rows.push([
      localMinute(run.createdAt),
      run.name ?? run.runId,
      run.state ?? "-",
      minutes(run.wallMs),
      `${minutes(run.workerModelMs)}/${minutes(run.workerWaitMs)}`,
      String(run.calls),
      dollars(run.cost),
      run.outcome ? `${run.outcome.verdict ?? "-"}/${run.outcome.reviewRounds}` : "-",
      run.card?.title ?? "",
    ]);
  }
  for (const line of table(rows)) deps.out(line);
}

async function usageCommand(api: Api, deps: CliDeps, args: string[], json: boolean): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === "models") return usageModels(api, deps, rest, json);
  if (sub === "runs") return usageRuns(api, deps, rest, json);
  if (sub === "compare") return usageCompare(api, deps, rest, json);
  if (args.length !== 1 || sub !== "calibration")
    throw usageError(`Unknown command: usage ${args.join(" ")}`);
  const report = await api.call("GET", "usage/calibration", CalibrationResponse);
  if (json) return deps.out(JSON.stringify(report));
  deps.out(
    `Bar now ${report.threshold}. ${report.decisions} decisions with Jev answers, ${report.outcomes} local outcomes.`,
  );
  deps.out(
    report.suggestedBar === undefined
      ? `Suggested bar: none (no bar has ${report.minSample} local outcomes with 90% passed)`
      : `Suggested bar: ${report.suggestedBar}`,
  );
  deps.out(`${"bar".padEnd(5)}${"would go local".padEnd(17)}passed`);
  for (const bar of report.bars) {
    const passed = `${share(bar.passed, bar.localOutcomes)}${bar.enough ? "" : TOO_LITTLE}`;
    deps.out(
      `${String(bar.bar).padEnd(5)}${share(bar.wouldGoLocal, bar.decisions).padEnd(17)}${passed}`,
    );
  }
  deps.out(`${"rung".padEnd(5)}${"place".padEnd(12)}${"decisions".padEnd(11)}passed`);
  for (const rung of report.rungs) {
    const passed = `${share(rung.passed, rung.outcomes)}${rung.outcomes < report.minSample ? TOO_LITTLE : ""}`;
    deps.out(
      `${String(rung.rung).padEnd(5)}${rung.place.padEnd(12)}${String(rung.decisions).padEnd(11)}${passed}`,
    );
  }
  if (report.model) deps.out(`Pass shares count ${report.model}`);
  if (report.localModels.length > 0) {
    const rows = report.localModels.map((row) => [
      row.model,
      String(row.outcomes),
      String(row.passed),
      row.reviewRounds.toFixed(1),
      row.fixPasses.toFixed(1),
    ]);
    for (const line of table([
      ["local model", "outcomes", "passed", "rounds", "fix passes"],
      ...rows,
    ]))
      deps.out(line);
  }
  for (const [question, buckets] of Object.entries(report.buckets)) {
    deps.out(question);
    for (const bucket of buckets) {
      const range = `${bucket.from.toFixed(1)}-${bucket.to.toFixed(1)}`;
      const passed = `${share(bucket.passed, bucket.localOutcomes)}${bucket.enough ? "" : TOO_LITTLE}`;
      deps.out(`  ${range}  ${`answers ${bucket.answers}`.padEnd(12)}passed ${passed}`);
    }
  }
}

const CoordinatedRunBody = Type.Object({ run: RunSchema });

function laneLines(run: Run): string[] {
  return run.lanes.map((lane) => {
    const where = lane.workspaceId ? `  workspace ${lane.workspaceId}` : "";
    const note = lane.message ? `  ${lane.message.split("\n")[0]}` : "";
    return `  wave ${lane.wave}  ${lane.state.padEnd(9)} ${lane.name}${where}${note}`;
  });
}

async function runCommand(api: Api, deps: CliDeps, args: string[], json: boolean): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === "start") {
    const { positional, options, lists } = parseArgs(rest, ["base"], [], ["gate", "set"]);
    if (positional.length !== 2) throw usageError("run start takes a project and a name");
    const settings = settingsFrom(lists.set);
    const project = await api.project(positional[0] as string);
    const { run } = await api.call("POST", "runs", CoordinatedRunBody, {
      projectId: project.id,
      name: positional[1],
      ...(options.base ? { base: options.base } : {}),
      ...(lists.gate ? { gates: lists.gate } : {}),
      ...(settings ? { settings } : {}),
    });
    return deps.out(
      json
        ? JSON.stringify(run)
        : `Started run ${run.id}  ${run.line}  from ${run.base}\nWorkspace ${run.workspaceId}`,
    );
  }
  if (sub === "list") {
    const { positional, options } = parseArgs(rest, ["project"]);
    if (positional.length > 0) throw usageError("run list takes no positional arguments");
    const query = new URLSearchParams();
    if (options.project) query.set("projectId", (await api.project(options.project)).id);
    const { runs } = await api.call("GET", `runs?${query}`, RunList);
    if (json) return deps.out(JSON.stringify(runs));
    if (runs.length === 0) return deps.out("No runs.");
    for (const run of runs)
      deps.out(`${run.id}  ${run.line}  ${run.state}  ${run.lanes.length} lanes`);
    return;
  }
  if (sub === "show" && rest.length === 1) {
    const { run } = await api.call("GET", `runs/${rest[0]}`, CoordinatedRunBody);
    if (json) return deps.out(JSON.stringify(run));
    deps.out(`Run ${run.id}  ${run.line}  from ${run.base}  ${run.state}`);
    deps.out(`Workspace ${run.workspaceId}  gates: ${run.gates.join(", ")}`);
    if (run.lanes.length === 0) return deps.out("No lanes.");
    for (const line of laneLines(run)) deps.out(line);
    for (const question of run.questions) deps.out(`Open question: ${question.question}`);
    return;
  }
  if (sub === "cancel" && rest.length === 1) {
    const { run } = await api.call("POST", `runs/${rest[0]}/cancel`, CoordinatedRunBody, {});
    return deps.out(json ? JSON.stringify(run) : `Cancelled run ${run.id}  ${run.line}`);
  }
  throw usageError(`Unknown command: run ${args.join(" ")}`);
}

/** The only file read in the CLI; a missing file is an error that names the path. */
function readBriefFile(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new CliError(`Cannot read the brief file ${path}: ${(error as Error).message}`, 1);
  }
}

function printPr(deps: CliDeps, status: PrStatus): void {
  const { pr, watch } = status;
  if (!pr) {
    deps.out(
      status.publishable
        ? `No PR yet. Open one: pi-spore pr open ${status.workspaceId}`
        : `No PR. ${status.reason ?? ""}`.trim(),
    );
    return;
  }
  deps.out(`#${pr.number} ${pr.draft ? "draft" : pr.state}  ${pr.line} -> ${pr.base}  ${pr.url}`);
  deps.out(`  ${pr.title}`);
  const mergeable = pr.mergeable === "conflicting" ? `conflicts with ${pr.base}` : pr.mergeable;
  deps.out(`Review: ${pr.review.replace("_", " ")}   Mergeable: ${mergeable}`);
  if (status.local.headId && status.local.headId !== pr.headId) {
    deps.out("Local commits differ from the PR. Push them: pi-spore pr push <workspace>");
  }
  if (status.local.uncommitted > 0) {
    deps.out(`${status.local.uncommitted} uncommitted files are not in the PR.`);
  }
  if (pr.checks.length === 0) deps.out("Checks: none");
  else {
    deps.out("Checks:");
    for (const check of pr.checks) {
      const name = check.workflow ? `${check.workflow} / ${check.name}` : check.name;
      deps.out(`  ${check.state.padEnd(9)} ${name}${check.url ? `  ${check.url}` : ""}`);
    }
  }
  const tries =
    watch.state === "off" || watch.state === "done"
      ? ""
      : `  tries ${watch.tries}/${watch.maxTries}`;
  deps.out(`Watch: ${watch.state === "waiting" ? "waiting for you" : watch.state}${tries}`);
  if (watch.message) deps.out(`  ${watch.message}`);
}

async function prCommand(api: Api, deps: CliDeps, args: string[], json: boolean): Promise<void> {
  const [sub, ...rest] = args;
  const show = (status: PrStatus) =>
    json ? deps.out(JSON.stringify(status)) : printPr(deps, status);
  if (sub === "status") {
    const { positional, on } = parseArgs(rest, [], ["cached"]);
    if (positional.length !== 1) throw usageError("pr status takes one workspace id");
    const query = on.has("cached") ? "" : "?refresh=1";
    return show(await api.call("GET", `github-pr/workspaces/${positional[0]}${query}`, PrStatus));
  }
  if (sub === "open") {
    const { positional, options, on } = parseArgs(rest, ["title", "body", "base"], ["draft"]);
    if (positional.length !== 1) throw usageError("pr open takes one workspace id");
    const id = positional[0] as string;
    const { defaults } = await api.call("GET", `github-pr/workspaces/${id}`, PrStatus);
    const base = options.base ?? defaults.base;
    if (!base) throw new CliError("The workspace has no base branch. Give one with --base.", 1);
    const status = await api.call("POST", `github-pr/workspaces/${id}/publish`, PrStatus, {
      title: options.title ?? defaults.title,
      body: options.body ?? defaults.body,
      base,
      ...(on.has("draft") ? { draft: true } : {}),
      confirm: true,
    });
    return show(status);
  }
  if (sub === "push" && rest.length === 1) {
    return show(
      await api.call("POST", `github-pr/workspaces/${rest[0]}/push`, PrStatus, { confirm: true }),
    );
  }
  if (sub === "watch" && rest.length === 2 && (rest[1] === "on" || rest[1] === "off")) {
    return show(
      await api.call("POST", `github-pr/workspaces/${rest[0]}/watch`, PrStatus, {
        on: rest[1] === "on",
      }),
    );
  }
  throw usageError(`Unknown command: pr ${args.join(" ")}`);
}

/** Runs one CLI invocation and returns the process exit code. */
export async function run(argv: readonly string[], deps: CliDeps): Promise<number> {
  const args = argv.filter((arg) => arg !== "--json");
  const json = args.length !== argv.length;
  const [command, ...rest] = args;
  if (command === "messaging") return messagingCommand(rest, deps);
  const port = deps.env.PI_SPORE_PORT;
  const base = deps.env.PI_SPORE_URL ?? (port ? `http://127.0.0.1:${port}` : DEFAULT_URL);

  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    deps.out(USAGE);
    return command === undefined ? 2 : 0;
  }
  try {
    if (command === "health" && rest.length === 0) await health(deps, base, json);
    else if (["start", "open", "service", "logs", "restart", "rebuild"].includes(command))
      await serverCommand(deps, base, command, rest);
    else if (command === "remote" && rest.length === 0)
      await remote(new Api(deps, base), deps, base, json);
    else if (command === "project") await projectCommand(new Api(deps, base), deps, rest, json);
    else if (command === "ws" || command === "workspace")
      await workspaceCommand(new Api(deps, base), deps, rest, json);
    else if (command === "action") await actionCommand(new Api(deps, base), deps, rest, json);
    else if (command === "chat") await chatCommand(new Api(deps, base), deps, rest, json);
    else if (command === "card") await cardCommand(new Api(deps, base), deps, rest, json);
    else if (command === "approvals") await approvalsCommand(new Api(deps, base), deps, rest, json);
    else if (command === "inbox") await inboxCommand(new Api(deps, base), deps, rest, json);
    else if (command === "jobs") await jobsCommand(new Api(deps, base), deps, rest, json);
    else if (command === "pipeline") await pipelineCommand(new Api(deps, base), deps, rest, json);
    else if (command === "usage") await usageCommand(new Api(deps, base), deps, rest, json);
    else if (command === "run") await runCommand(new Api(deps, base), deps, rest, json);
    else if (command === "pr") await prCommand(new Api(deps, base), deps, rest, json);
    else throw usageError(`Unknown command: ${args.join(" ")}`);
    return 0;
  } catch (error) {
    if (error instanceof CliError) {
      deps.err(error.message);
      return error.code;
    }
    throw error;
  }
}
