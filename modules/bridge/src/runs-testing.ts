import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Actions, ActionsKey, actionsModule } from "@pi-spore/mod-actions/server";
import { type Agents, AgentsKey, createAgentsModule } from "@pi-spore/mod-agents/server";
import { type Artifacts, ArtifactsKey, artifactsModule } from "@pi-spore/mod-artifacts/server";
import { attentionModule } from "@pi-spore/mod-attention/server";
import { createGithubPrModule } from "@pi-spore/mod-github-pr/server";
import { type Cards, CardsKey, kanbanModule } from "@pi-spore/mod-kanban/server";
import { memoryModule } from "@pi-spore/mod-memory/server";
import { createPipelinesModule } from "@pi-spore/mod-pipelines/server";
import { type Projects, ProjectsKey, projectsModule } from "@pi-spore/mod-projects/server";
import { type Runs, RunsKey, runsModule } from "@pi-spore/mod-runs/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import type { BridgeCaller, JobView, ServerModule } from "@pi-spore/module-api";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import type {
  Approval,
  Lane,
  PipelineRun,
  Run,
  StartLaneRequest,
  Workspace,
} from "@pi-spore/shared";
import { vi } from "vitest";
import { bridgeModule } from "./server.js";
import { asAgent, chat, json, until } from "./testing.js";

const GATE_ACTION = fileURLToPath(new URL("../test-fixtures/gate-action.mjs", import.meta.url));

const FAKE_PI = fileURLToPath(new URL("../../agents/test-fixtures/fake-pi.mjs", import.meta.url));

const FAKE_GH = fileURLToPath(
  new URL("../../github-pr/test-fixtures/fake-gh.mjs", import.meta.url),
);

export let scratch: string;

export let servers: { server: TestServer; agents: ReturnType<typeof createAgentsModule> }[];

export let actions: Actions;
export let agentApi: Agents;

export let runs: Runs;

export let artifacts: Artifacts;

export let projects: Projects;

export let cards: Cards;

export const setUp = () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-runs-")));
  servers = [];
};

export const tearDown = async () => {
  vi.restoreAllMocks();
  for (const { server, agents } of servers) {
    // A job could start an agent after stopAll; it would exit after the store closed.
    server.services.jobs.stop();
    await agents.manager().stopAll();
    server.close();
  }
  // A lane job may still write in its worktree when the server closes; rmSync retries ENOTEMPTY.
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
};

/** A module that hands the tests the interfaces the bridge will call in slice 4. */
const probe: ServerModule = {
  id: "runs-probe",
  requires: ["runs", "artifacts", "kanban", "projects", "actions", "agents"],
  core: false,
  setup(host) {
    actions = host.use(ActionsKey);
    agentApi = host.use(AgentsKey);
    runs = host.use(RunsKey);
    projects = host.use(ProjectsKey);
    artifacts = host.use(ArtifactsKey);
    cards = host.use(CardsKey);
  },
};

const TIERS = {
  "fake/weak": "local",
  "fake/mid": "medium",
  "fake/strong": "heavy",
  "fake/one": "local",
};

/** A worker pipeline stage that the tests report by hand, so they control when a lane passes. */
export const IMPLEMENT = `id = "p"

[[stage]]
name = "implement"
role = "worker"
tier = "route"
`;

/** A worker stage, then a gate stage that runs the `lint` action. */
export const LINT_PIPELINE = `id = "lint"

[[stage]]
name = "implement"
role = "worker"
tier = "route"

[[stage]]
name = "gates"
gates = ["lint"]
`;

/** Pi exits at once while this file exists, so a delivery to an agent that is not running stays pending. */
export const PI_DOWN = () => join(scratch, "pi-down");

/** The fake GitHub's state file: every `gh` call is recorded in it. */
export const ghState = () => join(scratch, "gh.json");

export async function start(
  options: {
    home?: string;
    firstId?: number;
    record?: boolean;
    withoutGithubPr?: boolean;
    script?: Record<string, unknown[]>;
    /** A Pi agent dir whose settings.json gives the role models, in place of one fixed model for every role. */
    agentDir?: string;
  } = {},
) {
  const script = join(scratch, "script.json");
  if (!existsSync(ghState())) writeFileSync(ghState(), JSON.stringify({ prs: [] }));
  writeFileSync(script, JSON.stringify(options.script ?? { worker: ["hang", "hang", "hang"] }));
  const wrapper = join(scratch, "pi-wrapper.mjs");
  writeFileSync(
    wrapper,
    `import { existsSync } from "node:fs";\nif (existsSync(${JSON.stringify(PI_DOWN())})) process.exit(1);\nawait import(${JSON.stringify(FAKE_PI)});\n`,
  );
  const agents = createAgentsModule({
    pi: { command: process.execPath, args: [wrapper] },
    resourceArgs: async () => ["--no-extensions"],
    ...(options.agentDir
      ? { agentDir: options.agentDir }
      : { roleDefaults: async () => ({ provider: "fake", modelId: "mid" }) }),
    baseEnv: {
      PATH: process.env.PATH,
      FAKE_PI_SCRIPT: script,
      FAKE_PI_RECORD: join(scratch, "record.jsonl"),
      FAKE_PI_MODELS: "fake/weak,fake/mid,fake/strong,fake/one,claude-bridge/claude-opus-5-5",
    },
    idleStopMs: 60_000,
    startTimeoutMs: 1_000,
  });
  const server = await createTestServer(
    [
      projectsModule,
      vcsGitModule,
      vcsFolderModule,
      workspacesModule,
      agents,
      actionsModule,
      attentionModule,
      artifactsModule,
      kanbanModule,
      ...(options.withoutGithubPr
        ? []
        : [
            createGithubPrModule({
              gh: { command: process.execPath, args: [FAKE_GH, ghState()] },
            }),
          ]),
      createPipelinesModule(async () => undefined),
      runsModule,
      memoryModule,
      bridgeModule,
      probe,
    ],
    {
      listen: true,
      ...(options.home ? { home: options.home } : {}),
      ...(options.firstId ? { firstId: options.firstId } : {}),
    },
  );
  servers.push({ server, agents });
  mkdirSync(join(server.paths.root, "pipelines"), { recursive: true });
  writeFileSync(join(server.paths.root, "pipelines", "p.toml"), IMPLEMENT);
  writeFileSync(join(server.paths.root, "settings.json"), JSON.stringify({ tiers: TIERS }));
  return server;
}

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

/** The action runs the gate fixture recorded, oldest first. Each run appends its own name. */
export const counterLines = () =>
  existsSync(join(scratch, "counter.txt"))
    ? readFileSync(join(scratch, "counter.txt"), "utf8").split("\n").filter(Boolean)
    : [];

/** config.toml text that declares each gate action as the gate-action fixture in the given mode. */
export const gateConfig = (modes: Record<string, string>) =>
  Object.entries(modes)
    .map(
      ([name, mode]) =>
        `[actions.${name}]\nrun = ${JSON.stringify([process.execPath, GATE_ACTION, join(scratch, "counter.txt"), name, mode])}\n`,
    )
    .join("\n");

/** A git project on `main` with one commit. Gate actions are committed, so the run worktree sees them. */
export async function project(
  server: TestServer,
  name: string,
  gates: Record<string, string> = {},
) {
  const folder = join(scratch, name);
  mkdirSync(join(folder, ".pi-spore"), { recursive: true });
  writeFileSync(join(folder, ".pi-spore", "config.toml"), gateConfig(gates));
  writeFileSync(join(folder, "a.txt"), "one\n");
  git(folder, "init", "-q", "-b", "main");
  git(folder, "add", ".");
  git(folder, "commit", "-q", "-m", "base");
  const { project } = await json<{ project: { id: string } }>(
    await server.request("POST", "/api/projects", { path: folder }),
    201,
  );
  return { projectId: project.id, folder };
}

export async function createRun(server: TestServer, projectId: string, name: string) {
  const { run } = await json<{ run: Run }>(
    await server.request("POST", "/api/runs", { projectId, name }),
    201,
  );
  const coordinator: BridgeCaller = {
    agentId: run.coordinatorAgentId,
    workspaceId: run.workspaceId,
  };
  return { run, coordinator };
}

export const getRun = async (server: TestServer, id: string) =>
  (await json<{ run: Run }>(await server.request("GET", `/api/runs/${id}`))).run;

export const laneOf = async (server: TestServer, runId: string, laneId: string) =>
  (await getRun(server, runId)).lanes.find((lane) => lane.id === laneId) as Lane;

export const workspaceOf = async (server: TestServer, id: string) =>
  (await json<{ workspace: Workspace }>(await server.request("GET", `/api/workspaces/${id}`)))
    .workspace;

/** Writes a brief into the run workspace and starts a lane on it. */
export async function startLane(
  run: Run,
  coordinator: BridgeCaller,
  name: string,
  request: Partial<StartLaneRequest> = {},
) {
  const brief = `briefs/${name}.md`;
  await artifacts.write({ scope: "workspace", id: run.workspaceId }, brief, `Build ${name}`);
  return runs.startLane(coordinator, { name, brief, wave: 1, pipeline: "p", ...request });
}

export const laneJob = (server: TestServer, laneId: string) =>
  server.services.jobs.list({ kind: "runs.lane", key: laneId })[0] as JobView;

/** The worker stage agent of a lane's pipeline run, once it has one. */
export async function laneWorker(server: TestServer, lane: Lane) {
  let found: PipelineRun | undefined;
  await until(async () => {
    const { runs: pipelineRuns } = await json<{ runs: PipelineRun[] }>(
      await server.request("GET", `/api/pipelines/workspaces/${lane.workspaceId}/runs`),
    );
    found = pipelineRuns.find(
      (entry) => entry.workerAgentId && (!lane.pipelineRunId || entry.id === lane.pipelineRunId),
    );
    return found !== undefined;
  });
  const turn = found?.turns[0];
  return { agentId: turn?.agentId as string, turnId: turn?.id as string };
}

/** Reports the lane's worker turn, so its pipeline passes. */
export async function passLane(server: TestServer, runId: string, laneId: string) {
  await until(async () => (await laneOf(server, runId, laneId)).state === "running");
  const lane = await laneOf(server, runId, laneId);
  const worker = await laneWorker(server, lane);
  await json(
    await asAgent(server, worker.agentId, lane.workspaceId as string)("POST", "reports", {
      turn: worker.turnId,
      summary: "Done",
    }),
  );
  await until(async () => (await laneOf(server, runId, laneId)).state === "passed");
}

const launches = () =>
  readFileSync(join(scratch, "record.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string> });

export const launchOf = (agentId: string) =>
  launches().find((entry) => entry.env.PI_SPORE_AGENT_ID === agentId);

export const openApprovals = async (server: TestServer) =>
  (
    await json<{ approvals: Approval[] }>(
      await server.request("GET", "/api/attention/approvals?state=open"),
    )
  ).approvals;

/** Commits a file in a lane's workspace, as its worker would, and passes the lane. */
export async function laneChanges(
  server: TestServer,
  run: Run,
  laneId: string,
  file: string,
  content: string,
) {
  await until(async () => (await laneOf(server, run.id, laneId)).state === "running");
  const workspace = await workspaceOf(
    server,
    (await laneOf(server, run.id, laneId)).workspaceId as string,
  );
  mkdirSync(dirname(join(workspace.path, file)), { recursive: true });
  writeFileSync(join(workspace.path, file), content);
  git(workspace.path, "add", ".");
  git(workspace.path, "commit", "-q", "-m", `change ${file}`);
  await passLane(server, run.id, laneId);
}

export const untilDelivered = (server: TestServer, agentId: string, text: string) =>
  until(async () => (await chat(server, agentId)).some((message) => message.includes(text)));

/** The agent's first message that holds `text`. A delivery reaches the chat after the commit that wrote it. */
export const deliveredWith = async (server: TestServer, agentId: string, text: string) => {
  let found: string | undefined;
  await until(async () => {
    found = (await chat(server, agentId)).find((message) => message.includes(text));
    return found !== undefined;
  });
  return found as string;
};

/** A started lane whose worker stage agent is up, with a bridge client for it and for the coordinator. */
export async function laneWithWorker(server: TestServer, run: Run, coordinator: BridgeCaller) {
  const started = await startLane(run, coordinator, "asker");
  await until(async () => (await laneOf(server, run.id, started.id)).state === "running");
  const lane = await laneOf(server, run.id, started.id);
  const worker = await laneWorker(server, lane);
  return {
    lane,
    worker: worker.agentId,
    asWorker: asAgent(server, worker.agentId, lane.workspaceId as string),
    asCoordinator: asAgent(server, coordinator.agentId, coordinator.workspaceId),
  };
}

export const newWorkerChat = async (server: TestServer, workspaceId: string) =>
  (
    await json<{ agent: { id: string } }>(
      await server.request("POST", "/api/agents/chats", { workspaceId, kind: "worker" }),
      201,
    )
  ).agent.id;

/** A chat that works cannot be replaced (409 worker_busy), so the tests stop the coordinator first. */
export const stopped = async (server: TestServer, agentId: string) => {
  await json(await server.request("POST", `/api/agents/${agentId}/stop`));
};
