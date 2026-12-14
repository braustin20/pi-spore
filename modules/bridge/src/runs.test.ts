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
import { actionsModule } from "@pi-spore/mod-actions/server";
import { createAgentsModule } from "@pi-spore/mod-agents/server";
import { type Artifacts, ArtifactsKey, artifactsModule } from "@pi-spore/mod-artifacts/server";
import { attentionModule } from "@pi-spore/mod-attention/server";
import { createGithubPrModule } from "@pi-spore/mod-github-pr/server";
import { type Cards, CardsKey, kanbanModule } from "@pi-spore/mod-kanban/server";
import { pipelinesModule } from "@pi-spore/mod-pipelines/server";
import { type Projects, ProjectsKey, projectsModule } from "@pi-spore/mod-projects/server";
import { COORDINATOR_TOOLS, type Runs, RunsKey, runsModule } from "@pi-spore/mod-runs/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import type { BridgeCaller, JobView, ServerModule } from "@pi-spore/module-api";
import { createTestServer, TEST_TOKEN, type TestServer } from "@pi-spore/server-core/testing";
import type {
  Approval,
  Lane,
  PipelineRun,
  PipelineTurn,
  Run,
  RunEvent,
  RunPrSubject,
  RunStatus,
  StartLaneRequest,
  Workspace,
} from "@pi-spore/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeModule } from "./server.js";
import { asAgent, chat, json, until } from "./testing.js";

const GATE_ACTION = fileURLToPath(new URL("../test-fixtures/gate-action.mjs", import.meta.url));
const FAKE_PI = fileURLToPath(new URL("../../agents/test-fixtures/fake-pi.mjs", import.meta.url));
const FAKE_GH = fileURLToPath(
  new URL("../../github-pr/test-fixtures/fake-gh.mjs", import.meta.url),
);

let scratch: string;
let servers: { server: TestServer; agents: ReturnType<typeof createAgentsModule> }[];
let runs: Runs;
let artifacts: Artifacts;
let projects: Projects;
let cards: Cards;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-runs-")));
  servers = [];
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { server, agents } of servers) {
    // A job could start an agent after stopAll; it would exit after the store closed.
    server.services.jobs.stop();
    await agents.manager().stopAll();
    server.close();
  }
  // A lane job may still write in its worktree when the server closes; rmSync retries ENOTEMPTY.
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
});

/** A module that hands the tests the interfaces the bridge will call in slice 4. */
const probe: ServerModule = {
  id: "runs-probe",
  requires: ["runs", "artifacts", "kanban", "projects"],
  core: false,
  setup(host) {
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
const IMPLEMENT = `id = "p"

[[stage]]
name = "implement"
role = "worker"
tier = "route"
`;

/** A worker stage, then a gate stage that runs the `lint` action. */
const LINT_PIPELINE = `id = "lint"

[[stage]]
name = "implement"
role = "worker"
tier = "route"

[[stage]]
name = "gates"
gates = ["lint"]
`;

/** Pi exits at once while this file exists, so a delivery to an agent that is not running stays pending. */
const PI_DOWN = () => join(scratch, "pi-down");

/** The fake GitHub's state file: every `gh` call is recorded in it. */
const ghState = () => join(scratch, "gh.json");

async function start(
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
      FAKE_PI_MODELS: "fake/weak,fake/mid,fake/strong,fake/one",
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
      pipelinesModule,
      runsModule,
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

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

/** The action runs the gate fixture recorded, oldest first. Each run appends its own name. */
const counterLines = () =>
  existsSync(join(scratch, "counter.txt"))
    ? readFileSync(join(scratch, "counter.txt"), "utf8").split("\n").filter(Boolean)
    : [];

/** config.toml text that declares each gate action as the gate-action fixture in the given mode. */
const gateConfig = (modes: Record<string, string>) =>
  Object.entries(modes)
    .map(
      ([name, mode]) =>
        `[actions.${name}]\nrun = ${JSON.stringify([process.execPath, GATE_ACTION, join(scratch, "counter.txt"), name, mode])}\n`,
    )
    .join("\n");

/** A git project on `main` with one commit. Gate actions are committed, so the run worktree sees them. */
async function project(server: TestServer, name: string, gates: Record<string, string> = {}) {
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

async function createRun(server: TestServer, projectId: string, name: string) {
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

const getRun = async (server: TestServer, id: string) =>
  (await json<{ run: Run }>(await server.request("GET", `/api/runs/${id}`))).run;
const laneOf = async (server: TestServer, runId: string, laneId: string) =>
  (await getRun(server, runId)).lanes.find((lane) => lane.id === laneId) as Lane;
const workspaceOf = async (server: TestServer, id: string) =>
  (await json<{ workspace: Workspace }>(await server.request("GET", `/api/workspaces/${id}`)))
    .workspace;

/** Writes a brief into the run workspace and starts a lane on it. */
async function startLane(
  run: Run,
  coordinator: BridgeCaller,
  name: string,
  request: Partial<StartLaneRequest> = {},
) {
  const brief = `briefs/${name}.md`;
  await artifacts.write({ scope: "workspace", id: run.workspaceId }, brief, `Build ${name}`);
  return runs.startLane(coordinator, { name, brief, wave: 1, pipeline: "p", ...request });
}

const laneJob = (server: TestServer, laneId: string) =>
  server.services.jobs.list({ kind: "runs.lane", key: laneId })[0] as JobView;

/** The worker stage agent of a lane's pipeline run, once it has one. */
async function laneWorker(server: TestServer, lane: Lane) {
  let found: PipelineRun | undefined;
  await until(async () => {
    const { runs: pipelineRuns } = await json<{ runs: PipelineRun[] }>(
      await server.request("GET", `/api/pipelines/workspaces/${lane.workspaceId}/runs`),
    );
    found = pipelineRuns.find((entry) => entry.workerAgentId !== undefined);
    return found !== undefined;
  });
  const turn = found?.turns[0];
  return { agentId: turn?.agentId as string, turnId: turn?.id as string };
}

/** Reports the lane's worker turn, so its pipeline passes. */
async function passLane(server: TestServer, runId: string, laneId: string) {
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

/**
 * The workspace labels the agents module published last on `agents:working`, which the workspace list row shows
 * while a pipeline run works in that workspace (R7).
 */
const workspaceLabels = (server: TestServer): Record<string, string> =>
  (server.events.eventsOf("agents:working") as { workspaces?: Record<string, string> }[]).at(-1)
    ?.workspaces ?? {};

const launches = () =>
  readFileSync(join(scratch, "record.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string> });
const launchOf = (agentId: string) =>
  launches().find((entry) => entry.env.PI_SPORE_AGENT_ID === agentId);

const openApprovals = async (server: TestServer) =>
  (
    await json<{ approvals: Approval[] }>(
      await server.request("GET", "/api/attention/approvals?state=open"),
    )
  ).approvals;

describe("creating a run", () => {
  it("makes run/<slug>-<short> at the base, a run workspace on it, and a coordinator chat", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "create");
    const before = git(folder, "rev-parse", "main");

    const { run } = await createRun(server, projectId, "Big Feature");

    expect(run.line).toMatch(/^run\/big-feature-[0-9a-z]{6}$/);
    expect(run).toMatchObject({ base: "main", gates: ["check", "test"], lanes: [] });
    expect(git(folder, "rev-parse", run.line)).toBe(before);
    expect(git(folder, "rev-parse", "main")).toBe(before);
    expect(await workspaceOf(server, run.workspaceId)).toMatchObject({
      isolation: "existing",
      line: run.line,
      base: "main",
    });
    const { agent } = await json<{ agent: { kind: string; workspaceId: string } }>(
      await server.request("GET", `/api/agents/${run.coordinatorAgentId}`),
    );
    expect(agent).toMatchObject({ kind: "worker", workspaceId: run.workspaceId });
    const listed = await json<{ runs: Run[] }>(
      await server.request("GET", `/api/runs?projectId=${projectId}`),
    );
    expect(listed.runs.map((entry) => entry.id)).toEqual([run.id]);
  });

  it("gives its settings override to the run workspace and every lane workspace (R17.2)", async () => {
    const server = await start();
    const { projectId } = await project(server, "override");
    const created = await json<{ run: Run }>(
      await server.request("POST", "/api/runs", {
        projectId,
        name: "Over",
        settings: { worktree: { branch_prefix: "lane" } },
      }),
      201,
    );
    const run = created.run;
    const coordinator: BridgeCaller = {
      agentId: run.coordinatorAgentId,
      workspaceId: run.workspaceId,
    };
    const prefixOf = async (workspaceId: string) =>
      (
        await json<{ settings: { key: string; value: unknown; source: string }[] }>(
          await server.request("GET", `/api/workspaces/${workspaceId}/settings`),
          200,
        )
      ).settings.find((entry) => entry.key === "worktree.branch_prefix");

    expect(await prefixOf(run.workspaceId)).toMatchObject({ value: "lane", source: "run" });
    const lane = await startLane(run, coordinator, "feature");
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const started = await laneOf(server, run.id, lane.id);
    expect((await workspaceOf(server, started.workspaceId as string)).line).toMatch(/^lane\//);
    expect(await prefixOf(started.workspaceId as string)).toMatchObject({
      value: "lane",
      source: "run",
    });
  });

  it("answers 422 bad_override for a bad settings override and makes no run", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "bad-override");

    const response = await server.request("POST", "/api/runs", {
      projectId,
      name: "Bad",
      settings: { retention: { days: 1 } },
    });

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "bad_override" } });
    const listed = await json<{ runs: Run[] }>(
      await server.request("GET", `/api/runs?projectId=${projectId}`),
    );
    expect(listed.runs).toEqual([]);
    expect(git(folder, "branch", "--list", "run/*")).toBe("");
  });

  it("answers 422 not_supported for a project without a provider that integrates", async () => {
    const server = await start();
    const folder = join(scratch, "plain");
    mkdirSync(folder);
    const { project: plain } = await json<{ project: { id: string } }>(
      await server.request("POST", "/api/projects", { path: folder }),
      201,
    );

    const response = await server.request("POST", "/api/runs", { projectId: plain.id, name: "x" });

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "not_supported" } });
  });
});

describe("launch context", () => {
  it("launches the coordinator read-only and a lane's stage agent as a lane", async () => {
    const server = await start();
    const { projectId } = await project(server, "context");
    const { run, coordinator } = await createRun(server, projectId, "ctx");
    await json(
      await server.request("POST", `/api/agents/${run.coordinatorAgentId}/prompt`, {
        message: "hello",
      }),
    );
    await until(() => launchOf(run.coordinatorAgentId) !== undefined);

    const lane = await startLane(run, coordinator, "one");
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const worker = await laneWorker(server, await laneOf(server, run.id, lane.id));
    await until(() => launchOf(worker.agentId) !== undefined);

    const coordinatorLaunch = launchOf(run.coordinatorAgentId);
    const { argv, env } = coordinatorLaunch as NonNullable<typeof coordinatorLaunch>;
    expect(env).toMatchObject({ PI_SPORE_RUN_ID: run.id, PI_SPORE_RUN_ROLE: "coordinator" });
    expect(argv[argv.indexOf("--tools") + 1]).toBe(COORDINATOR_TOOLS.join(","));
    expect(COORDINATOR_TOOLS).toEqual(
      expect.arrayContaining(["kanban_list_cards", "kanban_read_card", "kanban_add_card"]),
    );
    expect(COORDINATOR_TOOLS).not.toContain("kanban_update_card");
    expect(COORDINATOR_TOOLS).not.toContain("kanban_start_card");
    // A coordinator starts read-only helpers; the raw `subagent` tool could start a worker (ADR 0194).
    expect(COORDINATOR_TOOLS).toContain("start_helper");
    expect(COORDINATOR_TOOLS).not.toContain("subagent");
    expect(launchOf(worker.agentId)?.env).toMatchObject({
      PI_SPORE_RUN_ID: run.id,
      PI_SPORE_RUN_ROLE: "lane",
    });
    expect(launchOf(worker.agentId)?.argv).not.toContain("--tools");
  });
});

describe("coordinator role (ADR 0181)", () => {
  const withSettings = (overrides: Record<string, unknown>) => {
    const agentDir = join(scratch, "pi-agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ subagents: { agentOverrides: overrides } }),
    );
    return agentDir;
  };
  /** The value after each model flag in an agent's first launch. */
  const modelFlags = async (server: TestServer, agentId: string) => {
    await json(await server.request("POST", `/api/agents/${agentId}/prompt`, { message: "hi" }));
    await until(() => launchOf(agentId) !== undefined);
    const argv = launchOf(agentId)?.argv ?? [];
    const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
    return { provider: flag("--provider"), model: flag("--model"), thinking: flag("--thinking") };
  };

  it("starts the coordinator on the model set with PUT /api/agents/role-models/coordinator", async () => {
    const server = await start({
      agentDir: withSettings({ orchestrator: { model: "fake/weak" } }),
    });
    await json(
      await server.request("PUT", "/api/agents/role-models/coordinator", { model: "fake/strong" }),
    );
    const { projectId } = await project(server, "put");
    const { run } = await createRun(server, projectId, "put");

    expect(await modelFlags(server, run.coordinatorAgentId)).toMatchObject({
      provider: "fake",
      model: "strong",
    });
  });

  it("gives the coordinator its own model and thinking, and a lane's worker chat the orchestrator's", async () => {
    const server = await start({
      agentDir: withSettings({
        orchestrator: { model: "fake/weak", thinking: "low" },
        coordinator: { model: "fake/strong", thinking: "high" },
      }),
    });
    const { projectId } = await project(server, "own");
    const { run, coordinator } = await createRun(server, projectId, "own");
    const [shown] = (await server.events.snapshot(`agent:${run.coordinatorAgentId}`)) as {
      model?: unknown;
      thinkingLevel?: string;
    }[];
    expect(shown).toMatchObject({
      model: { provider: "fake", id: "strong" },
      thinkingLevel: "high",
    });
    expect(await modelFlags(server, run.coordinatorAgentId)).toEqual({
      provider: "fake",
      model: "strong",
      thinking: "high",
    });

    const lane = await startLane(run, coordinator, "one");
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const { workspaceId } = await laneOf(server, run.id, lane.id);
    const { agent } = await json<{ agent: { id: string } }>(
      await server.request("POST", "/api/agents", { workspaceId }),
      201,
    );
    expect(await modelFlags(server, agent.id)).toEqual({
      provider: "fake",
      model: "weak",
      thinking: "low",
    });
  });

  it("starts the coordinator on the orchestrator model and thinking when it has no entry", async () => {
    const server = await start({
      agentDir: withSettings({ orchestrator: { model: "fake/one", thinking: "medium" } }),
    });
    const { projectId } = await project(server, "fallback");
    const { run } = await createRun(server, projectId, "fallback");

    expect(await modelFlags(server, run.coordinatorAgentId)).toEqual({
      provider: "fake",
      model: "one",
      thinking: "medium",
    });
  });
});

describe("a lane", () => {
  it("starts at once in wave 1 from the run line, passes, and tells the coordinator where its diff is", async () => {
    const server = await start();
    const { projectId } = await project(server, "lane");
    const { run, coordinator } = await createRun(server, projectId, "lane");

    const lane = await startLane(run, coordinator, "feature");
    expect(lane.state).toBe("waiting");
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const started = await laneOf(server, run.id, lane.id);
    const workspace = await workspaceOf(server, started.workspaceId as string);
    expect(workspace.base).toBe(run.line);
    writeFileSync(join(workspace.path, "feature.txt"), "lane change\n");
    git(workspace.path, "add", ".");
    git(workspace.path, "commit", "-q", "-m", "lane work");
    await passLane(server, run.id, lane.id);

    const diffPath = `runs/${run.id}/lanes/${lane.id}.diff`;
    await until(async () =>
      (await chat(server, run.coordinatorAgentId)).some((message) => message.includes(diffPath)),
    );
    const message = (await chat(server, run.coordinatorAgentId)).find((entry) =>
      entry.includes(diffPath),
    );
    expect(message).toContain(`"feature" (${lane.id}) passed`);
    expect(message).toContain("merge_lane");
    expect(message).toContain("revise_lane");
    const diff = await artifacts.read({ scope: "workspace", id: run.workspaceId }, diffPath);
    expect(diff.bytes.toString("utf8")).toContain("+lane change");
    expect(runs.laneOf(started.workspaceId as string)).toEqual({ runId: run.id, laneId: lane.id });
    expect(runs.runOf(run.workspaceId)?.id).toBe(run.id);
  });

  it("names the lane's pipeline run after the lane", async () => {
    const server = await start();
    const { projectId } = await project(server, "lanename");
    const { run, coordinator } = await createRun(server, projectId, "lanename");

    const lane = await startLane(run, coordinator, "feature");
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const started = await laneOf(server, run.id, lane.id);
    await laneWorker(server, started);

    const { runs: pipelineRuns } = await json<{ runs: PipelineRun[] }>(
      await server.request("GET", `/api/pipelines/workspaces/${started.workspaceId}/runs`),
    );
    expect(pipelineRuns.map((entry) => entry.name)).toEqual(["feature"]);
  });

  it("labels the lane's workspace as working while its run works", async () => {
    const server = await start();
    const { projectId } = await project(server, "lanelabel");
    const { run, coordinator } = await createRun(server, projectId, "lanelabel");
    const { lane } = await laneWithWorker(server, run, coordinator);
    const workingFor = async (agentId: string) =>
      (
        await json<{ agent: { workingFor?: string } }>(
          await server.request("GET", `/api/agents/${agentId}`),
        )
      ).agent.workingFor;
    await until(async () => (await workingFor(run.coordinatorAgentId)) === "Pipeline: implement");

    // A lane's workspace has no worker chat of its own, so its row reads the workspace label.
    expect(workspaceLabels(server)[lane.workspaceId as string]).toBe("Pipeline: implement");
    // The coordinator keeps its chat label, unchanged by the workspace label (ADR 0030).
    expect(await workingFor(run.coordinatorAgentId)).toBe("Pipeline: implement");
  });

  it("sends the coordinator no pipelines end message for its lane's run (ADR 0162)", async () => {
    const server = await start();
    const { projectId } = await project(server, "laneend");
    const { run, coordinator } = await createRun(server, projectId, "laneend");

    const lane = await startLane(run, coordinator, "feature");
    await passLane(server, run.id, lane.id);
    await untilDelivered(server, run.coordinatorAgentId, `"feature" (${lane.id}) passed`);

    const messages = await chat(server, run.coordinatorAgentId);
    expect(messages.filter((message) => message.includes("ended passed"))).toEqual([]);
  });

  it("does not report a lane as passed while its pipeline run is paused (ADR 0187)", async () => {
    const server = await start();
    const { projectId } = await project(server, "lanepause");
    const { run, coordinator } = await createRun(server, projectId, "lanepause");
    const started = await startLane(run, coordinator, "feature");
    await until(async () => (await laneOf(server, run.id, started.id)).state === "running");
    const lane = await laneOf(server, run.id, started.id);
    const { agentId, turnId } = await laneWorker(server, lane);
    const { runs: pipelineRuns } = await json<{ runs: PipelineRun[] }>(
      await server.request("GET", `/api/pipelines/workspaces/${lane.workspaceId}/runs`),
    );
    const pipelineRunId = (pipelineRuns[0] as PipelineRun).id;
    const stageJob = () =>
      server.services.jobs
        .list({ kind: "pipelines.stage", key: lane.workspaceId as string })
        .at(-1) as JobView;
    await json(await server.request("POST", `/api/pipelines/runs/${pipelineRunId}/pause`));
    const before = stageJob().updatedAt;

    await json(
      await asAgent(server, agentId, lane.workspaceId as string)("POST", "reports", {
        turn: turnId,
        summary: "Done",
      }),
    );
    await until(() => stageJob().state === "waiting" && stageJob().updatedAt > before);

    expect((await laneOf(server, run.id, lane.id)).state).toBe("running");
    const messages = await chat(server, run.coordinatorAgentId);
    expect(messages.filter((message) => message.includes("its pipeline"))).toEqual([]);

    await json(await server.request("POST", `/api/pipelines/runs/${pipelineRunId}/resume`));
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "passed");
  });

  it("tells the coordinator once when the lane's pipeline blocks on a missing gate action, and passes after the fix", async () => {
    const server = await start();
    writeFileSync(
      join(server.paths.root, "pipelines", "gated.toml"),
      `${IMPLEMENT.replace('id = "p"', 'id = "gated"')}\n[[stage]]\nname = "gates"\ngates = ["check", "test"]\n`,
    );
    const { projectId, folder } = await project(server, "blocked-gate", { test: "pass" });
    const { run, coordinator } = await createRun(server, projectId, "blocked-gate");
    const lane = await startLane(run, coordinator, "feature", { pipeline: "gated" });
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const started = await laneOf(server, run.id, lane.id);
    const worker = await laneWorker(server, started);
    await json(
      await asAgent(server, worker.agentId, started.workspaceId as string)("POST", "reports", {
        turn: worker.turnId,
        summary: "Done",
      }),
    );

    const first = await deliveredWith(server, run.coordinatorAgentId, "is blocked at stage");
    expect(first).toContain('"feature"');
    expect(first).toContain(lane.id);
    expect(first).toContain('stage "gates"');
    expect(first).toContain('"check"');
    expect(first).toContain(join(folder, ".pi-spore", "config.toml"));
    expect(first).toContain("/retry");
    const stageJob = () =>
      server.services.jobs.list({
        kind: "pipelines.stage",
        key: started.workspaceId as string,
        states: ["running", "waiting"],
      })[0] as JobView;
    const pipelineRunId = (stageJob().subject as { runId: string }).runId;
    const blockedMessages = async () =>
      (await chat(server, run.coordinatorAgentId)).filter(
        (line) => line.startsWith("user: ") && line.includes("is blocked at stage"),
      );
    expect(await blockedMessages()).toHaveLength(1);

    // The same error again sends nothing.
    const attempts = stageJob().attempts;
    await json(await server.request("POST", `/api/pipelines/runs/${pipelineRunId}/retry`));
    await until(() => stageJob().attempts > attempts && stageJob().state === "waiting");
    expect(await blockedMessages()).toHaveLength(1);

    writeFileSync(
      join(folder, ".pi-spore", "config.toml"),
      gateConfig({ check: "pass", test: "pass" }),
    );
    await json(await server.request("POST", `/api/pipelines/runs/${pipelineRunId}/retry`));
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "passed");
    await untilDelivered(server, run.coordinatorAgentId, `"feature" (${lane.id}) passed`);
    expect(await blockedMessages()).toHaveLength(1);
  });

  it("keeps a wave-2 lane waiting, with no workspace, until the wave-1 lane is merged", async () => {
    const server = await start();
    const { projectId } = await project(server, "waves");
    const { run, coordinator } = await createRun(server, projectId, "waves");
    const first = await startLane(run, coordinator, "first");
    const second = await startLane(run, coordinator, "second", { wave: 2 });
    await until(() => laneJob(server, second.id).state === "waiting");
    expect(await laneOf(server, run.id, second.id)).toMatchObject({ state: "waiting" });

    await passLane(server, run.id, first.id);
    await until(() => laneJob(server, first.id).state === "done");

    const waiting = await laneOf(server, run.id, second.id);
    expect(waiting.state).toBe("waiting");
    expect(waiting.workspaceId).toBeUndefined();
    expect(laneJob(server, second.id).state).toBe("waiting");
  });

  it("refuses a missing brief with 404 and a dependsOn that is not a lane of the run with 400", async () => {
    const server = await start();
    const { projectId } = await project(server, "refuse");
    const { run, coordinator } = await createRun(server, projectId, "refuse");

    await expect(
      runs.startLane(coordinator, { name: "x", brief: "briefs/none.md", wave: 1 }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(startLane(run, coordinator, "y", { dependsOn: ["nope"] })).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      runs.startLane({ agentId: "a", workspaceId: "w" }, { name: "x", brief: "b.md", wave: 1 }),
    ).rejects.toMatchObject({ status: 403, code: "not_coordinator" });
  });
});

describe("the review round limit of a lane", () => {
  it("names the workspace, the lane, and the run in the approval", async () => {
    const server = await start({
      script: {
        worker: [{ summary: "Done" }],
        reviewer: [{ summary: "Still wrong", verdict: "revise", findings: [] }],
      },
    });
    writeFileSync(
      join(server.paths.root, "pipelines", "limit.toml"),
      `${IMPLEMENT.replace('id = "p"', 'id = "limit"')}\n[[stage]]\nname = "review"\nrole = "reviewer"\nrounds = 1\n`,
    );
    const { projectId } = await project(server, "roundlimit");
    const { run, coordinator } = await createRun(server, projectId, "roundlimit");
    const lane = await startLane(run, coordinator, "feature", { pipeline: "limit" });

    await until(async () =>
      (await openApprovals(server)).some((entry) => entry.kind === "pipeline-round-limit"),
    );

    const approval = (await openApprovals(server)).find(
      (entry) => entry.kind === "pipeline-round-limit",
    );
    expect(approval?.title).toBe(
      `Review round limit in workspace "feature", lane "feature" (${lane.id}) of run "roundlimit": stage "review" of pipeline limit`,
    );
  });
});

describe("the lane model approval (R4.8)", () => {
  it("files a lane-model approval for a tier above the worker default; approve starts the lane", async () => {
    const server = await start();
    const { projectId } = await project(server, "approve");
    const { run, coordinator } = await createRun(server, projectId, "approve");

    const weak = await startLane(run, coordinator, "weak", { model: "fake/weak" });
    const strong = await startLane(run, coordinator, "strong", { model: "fake/strong" });

    expect(weak.state).toBe("waiting");
    expect(strong.state).toBe("approval");
    const [approval] = await openApprovals(server);
    expect(approval).toMatchObject({
      kind: "lane-model",
      subject: { laneId: strong.id },
      agentId: run.coordinatorAgentId,
    });
    expect(approval?.reason).toContain("R4.8");
    expect(approval?.reason).toContain("fake/strong is tier heavy");
    expect(approval?.reason).toContain("fake/mid is tier medium");
    await until(async () => (await laneOf(server, run.id, weak.id)).state === "running");
    expect((await laneOf(server, run.id, strong.id)).workspaceId).toBeUndefined();

    await json(
      await server.request("POST", `/api/attention/approvals/${approval?.id}/approve`, {}),
    );

    await until(async () => (await laneOf(server, run.id, strong.id)).state === "running");
  });

  it("refuses a lane model Pi cannot run, and names the model Pi has with that id", async () => {
    const server = await start();
    const { projectId } = await project(server, "unknown");
    const { run, coordinator } = await createRun(server, projectId, "unknown");

    await expect(
      startLane(run, coordinator, "other", { model: "other/one" }),
    ).rejects.toMatchObject({
      status: 400,
      code: "unknown_model",
      message: expect.stringMatching(/other\/one[\s\S]*fake\/one/),
    });
    await expect(
      startLane(run, coordinator, "none", { model: "other/none" }),
    ).rejects.toMatchObject({
      status: 400,
      code: "unknown_model",
      message: expect.stringContaining("other/none"),
    });

    expect((await getRun(server, run.id)).lanes).toEqual([]);
    expect((await startLane(run, coordinator, "listed", { model: "fake/one" })).state).toBe(
      "waiting",
    );
  });

  it("makes a declined lane declined, and a lane of a later wave no longer waits for it", async () => {
    const server = await start();
    const { projectId } = await project(server, "decline");
    const { run, coordinator } = await createRun(server, projectId, "decline");
    const strong = await startLane(run, coordinator, "strong", { model: "fake/strong" });
    const next = await startLane(run, coordinator, "next", { wave: 2 });
    await until(() => laneJob(server, next.id).state === "waiting");
    const [approval] = await openApprovals(server);

    await json(
      await server.request("POST", `/api/attention/approvals/${approval?.id}/decline`, {}),
    );

    expect((await laneOf(server, run.id, strong.id)).state).toBe("declined");
    await until(async () => (await laneOf(server, run.id, next.id)).state === "running");
  });
});

/** Commits a file in a lane's workspace, as its worker would, and passes the lane. */
async function laneChanges(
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

const untilDelivered = (server: TestServer, agentId: string, text: string) =>
  until(async () => (await chat(server, agentId)).some((message) => message.includes(text)));
/** The agent's first message that holds `text`. A delivery reaches the chat after the commit that wrote it. */
const deliveredWith = async (server: TestServer, agentId: string, text: string) => {
  let found: string | undefined;
  await until(async () => {
    found = (await chat(server, agentId)).find((message) => message.includes(text));
    return found !== undefined;
  });
  return found as string;
};

describe("merging a lane (ADR 0150)", () => {
  const GREEN = { check: "pass", test: "pass" };

  it("merges a passed lane into the run line after its gates pass, then starts the next wave from it", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "merge", GREEN);
    const main = git(folder, "rev-parse", "main");
    const { run, coordinator } = await createRun(server, projectId, "merge");
    const first = await startLane(run, coordinator, "first");
    const second = await startLane(run, coordinator, "second", { wave: 2 });
    await laneChanges(server, run, first.id, "feature.txt", "lane change\n");
    const before = git(folder, "rev-parse", run.line);

    const merging = await runs.mergeLane(coordinator, { laneId: first.id });

    expect(merging.state).toBe("merging");
    await until(async () => (await laneOf(server, run.id, first.id)).state === "merged");
    expect(git(folder, "rev-parse", `${run.line}^1`)).toBe(before);
    expect(git(folder, "log", "-1", "--format=%s", run.line)).toBe(
      `Merge lane first (${first.id})`,
    );
    expect(git(folder, "show", `${run.line}:feature.txt`)).toBe("lane change");
    const delivery = await deliveredWith(server, run.coordinatorAgentId, "is merged into");
    expect(delivery).toContain("gates passed");
    expect(delivery).not.toContain("All lanes");
    await until(async () => (await laneOf(server, run.id, second.id)).state === "running");
    const next = await workspaceOf(
      server,
      (await laneOf(server, run.id, second.id)).workspaceId as string,
    );
    expect(readFileSync(join(next.path, "feature.txt"), "utf8")).toBe("lane change\n");
    expect(git(folder, "rev-parse", "main")).toBe(main);
  });

  it("puts a conflicting lane back to passed, names the files, and leaves the run line alone", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "conflict", GREEN);
    const main = git(folder, "rev-parse", "main");
    const { run, coordinator } = await createRun(server, projectId, "conflict");
    const lane = await startLane(run, coordinator, "clash");
    await laneChanges(server, run, lane.id, "a.txt", "lane\n");
    const runWorkspace = await workspaceOf(server, run.workspaceId);
    writeFileSync(join(runWorkspace.path, "a.txt"), "run\n");
    git(runWorkspace.path, "add", ".");
    git(runWorkspace.path, "commit", "-q", "-m", "run change");
    const before = git(folder, "rev-parse", run.line);

    await runs.mergeLane(coordinator, { laneId: lane.id });

    await untilDelivered(server, run.coordinatorAgentId, "conflicts with");
    const delivery = await deliveredWith(server, run.coordinatorAgentId, "conflicts with");
    expect(delivery).toContain("a.txt");
    expect(delivery).toContain("revise_lane");
    expect(delivery).toContain(`merge ${run.line} into its branch`);
    expect(await laneOf(server, run.id, lane.id)).toMatchObject({
      state: "passed",
      message: "merge conflict in a.txt",
    });
    expect(git(folder, "rev-parse", run.line)).toBe(before);
    expect(git(runWorkspace.path, "status", "--porcelain")).toBe("");
    expect(existsSync(join(git(runWorkspace.path, "rev-parse", "--git-dir"), "MERGE_HEAD"))).toBe(
      false,
    );
    expect(git(folder, "rev-parse", "main")).toBe(main);
  });

  it("puts a lane with no commits back to passed, tells the coordinator, and leaves the run line alone", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "empty", GREEN);
    const main = git(folder, "rev-parse", "main");
    const { run, coordinator } = await createRun(server, projectId, "empty");
    const lane = await startLane(run, coordinator, "idle");
    await passLane(server, run.id, lane.id);
    const laneWorkspace = await workspaceOf(
      server,
      (await laneOf(server, run.id, lane.id)).workspaceId as string,
    );
    writeFileSync(join(laneWorkspace.path, "left.txt"), "never committed\n");
    const before = git(folder, "rev-parse", run.line);

    await runs.mergeLane(coordinator, { laneId: lane.id });

    const delivery = await deliveredWith(server, run.coordinatorAgentId, "adds no commits");
    expect(delivery).toContain(`Lane "idle" (${lane.id}) adds no commits to ${run.line}`);
    expect(delivery).toContain("revise_lane");
    expect(await laneOf(server, run.id, lane.id)).toMatchObject({
      state: "passed",
      message: "empty lane: its branch adds no commits",
    });
    expect(git(folder, "rev-parse", run.line)).toBe(before);
    expect(() => git(folder, "show", `${run.line}:left.txt`)).toThrow();
    expect(git(folder, "rev-parse", "main")).toBe(main);
  });

  it("still ends merged when a restart finds the merge commit already made", async () => {
    const home = join(scratch, "home");
    const first = await start({ home });
    const { projectId, folder } = await project(first, "committed", {
      check: "hang-first",
      test: "pass",
    });
    const { run, coordinator } = await createRun(first, projectId, "committed");
    const lane = await startLane(run, coordinator, "work");
    await laneChanges(first, run, lane.id, "feature.txt", "lane change\n");
    await runs.mergeLane(coordinator, { laneId: lane.id });
    // The first gate hangs with the merge in the run worktree. The commit lands, and then the server stops.
    await until(() => existsSync(join(scratch, "counter.txt")));
    const runWorkspace = await workspaceOf(first, run.workspaceId);
    git(runWorkspace.path, "commit", "-q", "--no-edit");
    const entry = servers.pop();
    entry?.server.services.jobs.stop();
    // End the hung gate process, so none outlives the first server. A real restart marks the cut-off run
    // interrupted, so the test sets that by hand once the process is gone.
    const { runs: gateRuns } = await json<{ runs: { id: string; status: string }[] }>(
      await first.request("GET", `/api/actions/workspaces/${run.workspaceId}/runs`),
    );
    const hung = gateRuns[0] as { id: string };
    await json(await first.request("POST", `/api/actions/runs/${hung.id}/cancel`));
    await until(async () => {
      const { runs: ended } = await json<{ runs: { id: string; status: string }[] }>(
        await first.request("GET", `/api/actions/workspaces/${run.workspaceId}/runs`),
      );
      return ended.find((found) => found.id === hung.id)?.status === "cancelled";
    });
    first.store.run("UPDATE actions_runs SET status = 'interrupted' WHERE id = ?", hung.id);
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const restarted = await start({ home, firstId: 1_000 });

    await until(async () => (await laneOf(restarted, run.id, lane.id)).state === "merged");
    expect(git(folder, "show", `${run.line}:feature.txt`)).toBe("lane change");
    expect(
      (await chat(restarted, run.coordinatorAgentId)).some((message) =>
        message.includes("adds no commits"),
      ),
    ).toBe(false);
  });

  it("aborts the merge when a gate fails on the merged tree, and tells the coordinator the diff and the log", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "red", { check: "pass", test: "fail" });
    const main = git(folder, "rev-parse", "main");
    const { run, coordinator } = await createRun(server, projectId, "red");
    const lane = await startLane(run, coordinator, "bad");
    await laneChanges(server, run, lane.id, "feature.txt", "broken\n");
    const before = git(folder, "rev-parse", run.line);

    await runs.mergeLane(coordinator, { laneId: lane.id });

    await untilDelivered(server, run.coordinatorAgentId, "gate test failed");
    const diffPath = `runs/${run.id}/lanes/${lane.id}-gates.diff`;
    const delivery = await deliveredWith(server, run.coordinatorAgentId, "gate test failed");
    expect(delivery).toContain(diffPath);
    expect(delivery).toContain("gate output: boom");
    expect(delivery).toContain("revise_lane");
    expect(await laneOf(server, run.id, lane.id)).toMatchObject({
      state: "passed",
      message: "gate test failed",
    });
    const diff = await artifacts.read({ scope: "workspace", id: run.workspaceId }, diffPath);
    expect(diff.bytes.toString("utf8")).toContain("+broken");
    const runWorkspace = await workspaceOf(server, run.workspaceId);
    expect(git(folder, "rev-parse", run.line)).toBe(before);
    expect(git(runWorkspace.path, "status", "--porcelain")).toBe("");
    expect(existsSync(join(runWorkspace.path, "feature.txt"))).toBe(false);
    expect(git(folder, "rev-parse", "main")).toBe(main);
  });

  it("runs setup before the gates when the merge changes a dependency file", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "merge-setup", {
      setup: "pass",
      check: "pass",
      test: "pass",
    });
    const { run, coordinator } = await createRun(server, projectId, "merge-setup");
    const lane = await startLane(run, coordinator, "deps");
    await laneChanges(server, run, lane.id, "package-lock.json", '{"lockfileVersion": 3}\n');
    // The worktrees ran `setup` when they were made: count only the runs this merge adds.
    const before = counterLines().length;

    await runs.mergeLane(coordinator, { laneId: lane.id });

    await until(async () => (await laneOf(server, run.id, lane.id)).state === "merged");
    expect(counterLines().slice(before)).toEqual(["setup", "check", "test"]);
    expect(git(folder, "show", `${run.line}:package-lock.json`)).toBe('{"lockfileVersion": 3}');
  });

  it("runs no setup when the merge changes no dependency file", async () => {
    const server = await start();
    const { projectId } = await project(server, "merge-no-setup", {
      setup: "pass",
      check: "pass",
      test: "pass",
    });
    const { run, coordinator } = await createRun(server, projectId, "merge-no-setup");
    const lane = await startLane(run, coordinator, "plain");
    await laneChanges(server, run, lane.id, "feature.txt", "lane change\n");
    const before = counterLines().length;

    await runs.mergeLane(coordinator, { laneId: lane.id });

    await until(async () => (await laneOf(server, run.id, lane.id)).state === "merged");
    expect(counterLines().slice(before)).toEqual(["check", "test"]);
  });

  it("ends the merge like a red gate when setup fails on the merged tree", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "merge-setup-red", {
      setup: "fail",
      check: "pass",
      test: "pass",
    });
    const main = git(folder, "rev-parse", "main");
    const { run, coordinator } = await createRun(server, projectId, "merge-setup-red");
    const lane = await startLane(run, coordinator, "nested-deps");
    await laneChanges(server, run, lane.id, "packages/x/package.json", '{"name": "x"}\n');
    const before = git(folder, "rev-parse", run.line);
    const counterBefore = counterLines().length;

    await runs.mergeLane(coordinator, { laneId: lane.id });

    await untilDelivered(server, run.coordinatorAgentId, "gate setup failed");
    const delivery = await deliveredWith(server, run.coordinatorAgentId, "gate setup failed");
    expect(delivery).toContain("gate output: boom");
    expect(await laneOf(server, run.id, lane.id)).toMatchObject({
      state: "passed",
      message: "gate setup failed",
    });
    expect(counterLines().slice(counterBefore)).toEqual(["setup"]);
    expect(git(folder, "rev-parse", run.line)).toBe(before);
    const runWorkspace = await workspaceOf(server, run.workspaceId);
    expect(git(runWorkspace.path, "status", "--porcelain")).toBe("");
    expect(git(folder, "rev-parse", "main")).toBe(main);
  });

  it("runs no setup when the project has no setup action", async () => {
    const server = await start();
    const { projectId } = await project(server, "merge-setup-none", GREEN);
    const { run, coordinator } = await createRun(server, projectId, "merge-setup-none");
    const lane = await startLane(run, coordinator, "deps");
    await laneChanges(server, run, lane.id, "package.json", '{"name": "app"}\n');
    const before = counterLines().length;

    await runs.mergeLane(coordinator, { laneId: lane.id });

    // The point is the missing action: a merge that asked for `setup` on this project could not start one.
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "merged");
    expect(counterLines().slice(before)).toEqual(["check", "test"]);
  });

  it("runs setup when the merge renames a dependency file away", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "merge-setup-rename", {
      setup: "pass",
      check: "pass",
      test: "pass",
    });
    writeFileSync(join(folder, "package.json"), '{"name": "app"}\n');
    git(folder, "add", "package.json");
    git(folder, "commit", "-q", "-m", "add package.json");
    const { run, coordinator } = await createRun(server, projectId, "merge-setup-rename");
    const lane = await startLane(run, coordinator, "rename");
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const laneWorkspace = await workspaceOf(
      server,
      (await laneOf(server, run.id, lane.id)).workspaceId as string,
    );
    // Only the file's old name shows a dependency file here: the merge renames it to `deps.json`.
    git(laneWorkspace.path, "mv", "package.json", "deps.json");
    git(laneWorkspace.path, "commit", "-q", "-m", "rename package.json");
    await passLane(server, run.id, lane.id);
    const before = counterLines().length;

    await runs.mergeLane(coordinator, { laneId: lane.id });

    await until(async () => (await laneOf(server, run.id, lane.id)).state === "merged");
    expect(counterLines().slice(before)).toEqual(["setup", "check", "test"]);
    expect(git(folder, "show", `${run.line}:deps.json`)).toBe('{"name": "app"}');
    expect(() => git(folder, "show", `${run.line}:package.json`)).toThrow();
  });

  it("keeps setup's place in the gates when a restart cuts a gate off", async () => {
    const home = join(scratch, "home");
    const first = await start({ home });
    const { projectId, folder } = await project(first, "merge-setup-restart", {
      setup: "pass",
      check: "hang-first",
      test: "pass",
    });
    const { run, coordinator } = await createRun(first, projectId, "merge-setup-restart");
    const lane = await startLane(run, coordinator, "deps");
    await laneChanges(first, run, lane.id, "package-lock.json", '{"lockfileVersion": 3}\n');
    const before = counterLines().length;

    await runs.mergeLane(coordinator, { laneId: lane.id });

    // setup passed and the next gate hangs with the merge in the run worktree. Then the server stops.
    await until(() => counterLines().length >= before + 2);
    const entry = servers.pop();
    entry?.server.services.jobs.stop();
    // End the hung gate process, so none outlives the first server. A real restart marks the cut-off run
    // interrupted, so the test sets that by hand once the process is gone.
    const { runs: gateRuns } = await json<{
      runs: { id: string; action: string; status: string }[];
    }>(await first.request("GET", `/api/actions/workspaces/${run.workspaceId}/runs`));
    const hung = gateRuns.find((found) => found.action === "check") as { id: string };
    await json(await first.request("POST", `/api/actions/runs/${hung.id}/cancel`));
    await until(async () => {
      const { runs: ended } = await json<{ runs: { id: string; status: string }[] }>(
        await first.request("GET", `/api/actions/workspaces/${run.workspaceId}/runs`),
      );
      return ended.find((found) => found.id === hung.id)?.status === "cancelled";
    });
    first.store.run("UPDATE actions_runs SET status = 'interrupted' WHERE id = ?", hung.id);
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const restarted = await start({ home, firstId: 1_000 });

    // The resumed gate takes the interrupted run back, retries it, and goes on to the last gate: never setup again.
    await until(async () => (await laneOf(restarted, run.id, lane.id)).state === "merged");
    expect(counterLines().slice(before)).toEqual(["setup", "check", "check", "test"]);
    expect(git(folder, "show", `${run.line}:package-lock.json`)).toBe('{"lockfileVersion": 3}');
  });

  it("tells the coordinator to call open_run_pr when the last lane is merged", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "last", GREEN);
    const main = git(folder, "rev-parse", "main");
    const { run, coordinator } = await createRun(server, projectId, "last");
    const lane = await startLane(run, coordinator, "only");
    await laneChanges(server, run, lane.id, "feature.txt", "x\n");

    await runs.mergeLane(coordinator, { laneId: lane.id });

    await untilDelivered(server, run.coordinatorAgentId, "All lanes of the run are merged");
    const delivery = await deliveredWith(server, run.coordinatorAgentId, "All lanes");
    expect(delivery).toContain("open_run_pr");
    expect(git(folder, "rev-parse", "main")).toBe(main);
  });

  describe("working label while a lane merges", () => {
    const workingFor = async (server: TestServer, agentId: string) =>
      (
        await json<{ agent: { workingFor?: string } }>(
          await server.request("GET", `/api/agents/${agentId}`),
        )
      ).agent.workingFor;
    /** Ends the hung gate: the gate run is cancelled, so the merge ends as a failed gate. */
    const cancelGate = async (server: TestServer, run: Run) => {
      // The gate publishes its step before its action starts; the counter file shows the action runs.
      await until(() => existsSync(join(scratch, "counter.txt")));
      const { runs: gateRuns } = await json<{ runs: { id: string; action: string }[] }>(
        await server.request("GET", `/api/actions/workspaces/${run.workspaceId}/runs`),
      );
      const gate = gateRuns.find((entry) => entry.action === "check") as { id: string };
      await server.request("POST", `/api/actions/runs/${gate.id}/cancel`);
    };

    it("names the lane and the gate on the coordinator and the lane while the gate runs, and clears both when the gate fails", async () => {
      const server = await start();
      const { projectId } = await project(server, "merge-label", {
        check: "hang-first",
        test: "pass",
      });
      const { run, coordinator } = await createRun(server, projectId, "merge-label");
      const lane = await startLane(run, coordinator, "work");
      await laneChanges(server, run, lane.id, "feature.txt", "x\n");

      await runs.mergeLane(coordinator, { laneId: lane.id });

      await until(
        async () =>
          (await workingFor(server, run.coordinatorAgentId)) === 'Merging lane "work": gate check',
      );
      expect((await laneOf(server, run.id, lane.id)).mergeStep).toBe("gate check");

      await cancelGate(server, run);

      await until(async () => (await laneOf(server, run.id, lane.id)).state === "passed");
      expect(await workingFor(server, run.coordinatorAgentId)).toBeUndefined();
      expect((await laneOf(server, run.id, lane.id)).mergeStep).toBeUndefined();
    });

    it("labels the merge the job works on, not a lane queued behind it, and clears the label when the queued lane is merged", async () => {
      const server = await start();
      const { projectId } = await project(server, "merge-label-queue", {
        check: "hang-first",
        test: "pass",
      });
      const { run, coordinator } = await createRun(server, projectId, "merge-label-queue");
      const first = await startLane(run, coordinator, "first");
      const second = await startLane(run, coordinator, "second");
      await laneChanges(server, run, first.id, "one.txt", "1\n");
      await laneChanges(server, run, second.id, "two.txt", "2\n");

      await runs.mergeLane(coordinator, { laneId: first.id });
      await until(
        async () =>
          (await workingFor(server, run.coordinatorAgentId)) === 'Merging lane "first": gate check',
      );
      await runs.mergeLane(coordinator, { laneId: second.id });

      // The second lane is `merging` too, but it waits for the first one's job.
      expect((await laneOf(server, run.id, second.id)).state).toBe("merging");
      expect((await laneOf(server, run.id, second.id)).mergeStep).toBeUndefined();
      expect(await workingFor(server, run.coordinatorAgentId)).toBe(
        'Merging lane "first": gate check',
      );

      await cancelGate(server, run);

      await until(async () => (await laneOf(server, run.id, second.id)).state === "merged");
      expect((await laneOf(server, run.id, first.id)).state).toBe("passed");
      expect(await workingFor(server, run.coordinatorAgentId)).toBeUndefined();
      expect((await laneOf(server, run.id, second.id)).mergeStep).toBeUndefined();
    });

    it("clears the label and the step when the run is cancelled during the gate", async () => {
      const server = await start();
      const { projectId } = await project(server, "merge-label-cancel", {
        check: "hang-first",
        test: "pass",
      });
      const { run, coordinator } = await createRun(server, projectId, "merge-label-cancel");
      const lane = await startLane(run, coordinator, "work");
      await laneChanges(server, run, lane.id, "feature.txt", "x\n");
      await runs.mergeLane(coordinator, { laneId: lane.id });
      await until(
        async () =>
          (await workingFor(server, run.coordinatorAgentId)) === 'Merging lane "work": gate check',
      );

      await json(await server.request("POST", `/api/runs/${run.id}/cancel`));

      expect(await workingFor(server, run.coordinatorAgentId)).toBeUndefined();
      expect((await laneOf(server, run.id, lane.id)).mergeStep).toBeUndefined();
    });

    it("joins the merge label with the pipeline label of a lane that runs at the same time", async () => {
      const server = await start();
      const { projectId } = await project(server, "merge-label-both", {
        check: "hang-first",
        test: "pass",
      });
      const { run, coordinator } = await createRun(server, projectId, "merge-label-both");
      const first = await startLane(run, coordinator, "work");
      await laneChanges(server, run, first.id, "feature.txt", "x\n");
      await startLane(run, coordinator, "other");
      await until(
        async () => (await workingFor(server, run.coordinatorAgentId)) === "Pipeline: implement",
      );

      await runs.mergeLane(coordinator, { laneId: first.id });

      await until(
        async () =>
          (await workingFor(server, run.coordinatorAgentId)) ===
          'Pipeline: implement; Merging lane "work": gate check',
      );

      await cancelGate(server, run);

      await until(
        async () => (await workingFor(server, run.coordinatorAgentId)) === "Pipeline: implement",
      );
    });
  });

  it("refuses a lane that is not passed with 409 lane_not_mergeable, and a stranger lane with 404", async () => {
    const server = await start();
    const { projectId } = await project(server, "refuse-merge", GREEN);
    const { run, coordinator } = await createRun(server, projectId, "refuse-merge");
    const lane = await startLane(run, coordinator, "early");

    await expect(runs.mergeLane(coordinator, { laneId: lane.id })).rejects.toMatchObject({
      status: 409,
      code: "lane_not_mergeable",
    });
    await expect(runs.mergeLane(coordinator, { laneId: "nope" })).rejects.toMatchObject({
      status: 404,
      code: "lane_not_found",
    });
    await expect(
      runs.mergeLane({ agentId: "a", workspaceId: "w" }, { laneId: lane.id }),
    ).rejects.toMatchObject({ status: 403, code: "not_coordinator" });
  });
});

describe("decline_lane (ADR 0183)", () => {
  const GREEN = { check: "pass", test: "pass" };
  /** The `lint` gate fails, so a lane on the `lint` pipeline ends `failed`. */
  const RED_LINT = { ...GREEN, lint: "fail" };

  /** A lane on a pipeline with a red gate, reported by its worker, so it is `failed`. */
  async function failedLane(
    server: TestServer,
    run: Run,
    coordinator: BridgeCaller,
    name: string,
  ): Promise<Lane> {
    writeFileSync(join(server.paths.root, "pipelines", "lint.toml"), LINT_PIPELINE);
    const lane = await startLane(run, coordinator, name, { pipeline: "lint" });
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const running = await laneOf(server, run.id, lane.id);
    const worker = await laneWorker(server, running);
    await json(
      await asAgent(server, worker.agentId, running.workspaceId as string)("POST", "reports", {
        turn: worker.turnId,
        summary: "Done",
      }),
    );
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "failed");
    return running;
  }

  /** A run with one merged lane and one failed lane, so only a decline can finish it. */
  async function mergedAndFailed(name: string) {
    const server = await start();
    const { projectId } = await project(server, name, RED_LINT);
    const { run, coordinator } = await createRun(server, projectId, name);
    const kept = await startLane(run, coordinator, "kept");
    await laneChanges(server, run, kept.id, "feature.txt", "x\n");
    // The failed lane exists before the merge, so the merge does not ask for the run's PR.
    const dropped = await failedLane(server, run, coordinator, "dropped");
    await runs.mergeLane(coordinator, { laneId: kept.id });
    await until(async () => (await laneOf(server, run.id, kept.id)).state === "merged");
    return { server, run, coordinator, dropped };
  }

  it("opens the way to the run PR when a failed lane is declined, and names it on the approval", async () => {
    const { server, coordinator, dropped } = await mergedAndFailed("decline-pr");

    await expect(runs.requestPr(coordinator, { title: "Ship it", body: "" })).rejects.toThrow(
      expect.objectContaining({
        status: 409,
        code: "run_not_finished",
        message: expect.stringContaining(`"dropped" (${dropped.id}) is failed`),
      }),
    );

    const declined = runs.declineLane(coordinator, {
      laneId: dropped.id,
      reason: "redone in the kept lane",
    });

    expect(declined).toMatchObject({
      id: dropped.id,
      state: "declined",
      message: "redone in the kept lane",
    });
    const filed = await runs.requestPr(coordinator, { title: "Ship it", body: "" });
    const [approval] = await openApprovals(server);
    expect(approval?.id).toBe(filed.id);
    expect(approval?.reason).toContain('Declined lane "dropped": redone in the kept lane.');
  });

  it("refuses a lane that is not waiting, passed, or failed with 409, and a stranger lane with 404", async () => {
    const server = await start();
    const { projectId } = await project(server, "decline-refuse");
    const { run, coordinator } = await createRun(server, projectId, "decline-refuse");
    const lane = await startLane(run, coordinator, "busy");
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const other = await createRun(server, projectId, "other");
    const stranger = await startLane(other.run, other.coordinator, "elsewhere");

    expect(() => runs.declineLane(coordinator, { laneId: lane.id, reason: "no" })).toThrow(
      expect.objectContaining({
        status: 409,
        code: "lane_not_declinable",
        message: expect.stringContaining("is running"),
      }),
    );
    expect(() => runs.declineLane(coordinator, { laneId: stranger.id, reason: "no" })).toThrow(
      expect.objectContaining({
        status: 404,
        code: "lane_not_found",
        message: expect.stringContaining(stranger.id),
      }),
    );
    expect(() => runs.declineLane(coordinator, { laneId: "nope", reason: "no" })).toThrow(
      expect.objectContaining({ status: 404, code: "lane_not_found" }),
    );

    expect(await laneOf(server, run.id, lane.id)).toMatchObject({ state: "running" });
  });

  it("tells the coordinator to call open_run_pr when a decline leaves only merged and declined lanes", async () => {
    const { server, run, coordinator, dropped } = await mergedAndFailed("decline-last");
    const merged = await deliveredWith(server, run.coordinatorAgentId, "is merged into");
    expect(merged).not.toContain("Call open_run_pr");

    runs.declineLane(coordinator, { laneId: dropped.id, reason: "not needed" });

    const delivery = await deliveredWith(server, run.coordinatorAgentId, "Call open_run_pr");
    expect(delivery).toContain("All lanes of the run are merged or declined");
    expect(delivery).not.toContain("The user declined");
  });

  it("declines a lane for the user over HTTP with its reason, and tells the coordinator", async () => {
    const server = await start();
    const { projectId } = await project(server, "decline-route");
    const { run, coordinator } = await createRun(server, projectId, "decline-route");
    const first = await startLane(run, coordinator, "first");
    const later = await startLane(run, coordinator, "later", { wave: 2 });
    await until(() => laneJob(server, later.id).state === "waiting");

    const response = await server.request("POST", `/api/runs/${run.id}/lanes/${later.id}/decline`, {
      reason: "the user replaced it",
    });

    expect(response.status).toBe(200);
    const { lane } = await json<{ lane: Lane }>(response);
    expect(lane).toMatchObject({
      id: later.id,
      state: "declined",
      message: "the user replaced it",
    });
    const delivery = await deliveredWith(server, run.coordinatorAgentId, "The user declined");
    expect(delivery).toContain(`"${later.name}" (${later.id})`);
    expect(delivery).toContain("the user replaced it");

    const broken = await fetch(`${server.url}/api/runs/${run.id}/lanes/${first.id}/decline`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pi-spore-token": TEST_TOKEN },
      body: '{ reason: "unquoted"',
    });
    expect(broken.status).toBe(400);
    expect(((await broken.json()) as { error: { message: string } }).error.message).toContain(
      "not valid JSON",
    );
    expect(await laneOf(server, run.id, first.id)).toMatchObject({ state: "running" });

    // A cancelled run refuses a decline from anyone (ADR 0183).
    await json(await server.request("POST", `/api/runs/${run.id}/cancel`));
    const refused = await server.request("POST", `/api/runs/${run.id}/lanes/${first.id}/decline`, {
      reason: "too late",
    });

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "run_cancelled" } });
  });

  it("declines a lane over the bridge route, and refuses a read-only chat", async () => {
    const server = await start();
    const { projectId } = await project(server, "decline-bridge");
    const { run, coordinator } = await createRun(server, projectId, "decline-bridge");
    const lane = await startLane(run, coordinator, "extra");
    await laneChanges(server, run, lane.id, "feature.txt", "x\n");

    const declined = await json<{ lane: Lane }>(
      await asAgent(server, coordinator.agentId, run.workspaceId)("POST", "lanes/decline", {
        laneId: lane.id,
        reason: "not needed after all",
      }),
    );

    expect(declined.lane).toMatchObject({
      id: lane.id,
      state: "declined",
      message: "not needed after all",
    });

    const token = server.agentTokens.issue({
      agentId: coordinator.agentId,
      workspaceId: run.workspaceId,
      readOnly: true,
    });
    const refused = await server.request(
      "POST",
      "/api/bridge/lanes/decline",
      { laneId: lane.id, reason: "once more" },
      { "x-pi-spore-token": "", authorization: `Bearer ${token}` },
    );

    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "read_only_chat" } });
    expect(await laneOf(server, run.id, lane.id)).toMatchObject({ state: "declined" });
  });

  it("starts a wave-2 lane once the failed wave-1 lane it waited on is declined", async () => {
    const server = await start();
    const { projectId } = await project(server, "decline-wave", RED_LINT);
    const { run, coordinator } = await createRun(server, projectId, "decline-wave");
    const dropped = await failedLane(server, run, coordinator, "wave1");
    const next = await startLane(run, coordinator, "wave2", { wave: 2 });
    await until(() => laneJob(server, next.id).state === "waiting");

    runs.declineLane(coordinator, { laneId: dropped.id, reason: "redone by hand" });

    await until(async () => (await laneOf(server, run.id, next.id)).state === "running");
    // A coordinator's own decline with lanes still open sends it nothing.
    const said = await chat(server, run.coordinatorAgentId);
    expect(said.filter((message) => message.includes("Call open_run_pr"))).toEqual([]);
    expect(said.filter((message) => message.includes("The user declined"))).toEqual([]);
  });

  it("cancels a waiting lane's job, so a declined lane never gets a workspace", async () => {
    const server = await start();
    const { projectId } = await project(server, "decline-waiting", GREEN);
    const { run, coordinator } = await createRun(server, projectId, "decline-waiting");
    const first = await startLane(run, coordinator, "first");
    const later = await startLane(run, coordinator, "later", { wave: 2 });
    await until(() => laneJob(server, later.id).state === "waiting");

    const declined = runs.declineLane(coordinator, { laneId: later.id, reason: "not needed" });

    expect(declined.state).toBe("declined");
    expect(laneJob(server, later.id).state).toBe("cancelled");
    // The merged wave-1 lane wakes waiting lanes; a cancelled job stays down.
    await laneChanges(server, run, first.id, "feature.txt", "x\n");
    await runs.mergeLane(coordinator, { laneId: first.id });
    await until(async () => (await laneOf(server, run.id, first.id)).state === "merged");

    const settled = await laneOf(server, run.id, later.id);
    expect(settled.state).toBe("declined");
    expect(settled.workspaceId).toBeUndefined();
    expect(laneJob(server, later.id).state).toBe("cancelled");
  });

  it("refuses a user decline of a lane that a cancel never saw", async () => {
    const server = await start();
    const { projectId } = await project(server, "decline-after-cancel");
    const { run, coordinator } = await createRun(server, projectId, "decline-after-cancel");
    await startLane(run, coordinator, "first");
    const later = await startLane(run, coordinator, "later", { wave: 2 });
    await until(() => laneJob(server, later.id).state === "waiting");
    // `startLane` checks the run before it reads the brief, so a start still in flight when the user cancels
    // lands a lane that the cancel never saw: `waiting`, in a cancelled run (ADR 0183). The cancel knows only
    // the lanes it read, so the row is put back by hand rather than raced.
    await json(await server.request("POST", `/api/runs/${run.id}/cancel`));
    server.store.run(
      "UPDATE runs_lanes SET state = 'waiting', message = NULL WHERE id = ?",
      later.id,
    );

    const response = await server.request("POST", `/api/runs/${run.id}/lanes/${later.id}/decline`, {
      reason: "dropped",
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "run_cancelled" } });
    const kept = await laneOf(server, run.id, later.id);
    expect(kept.state).toBe("waiting");
    expect(kept.message).toBeUndefined();
    // A cancelled run's coordinator is told nothing: its pending deliveries went with the cancel.
    expect(
      server.store.all(
        "SELECT 1 FROM agents_deliveries WHERE agent_id = ? AND message LIKE ?",
        run.coordinatorAgentId,
        "%declined lane%",
      ),
    ).toEqual([]);
  });

  it("refuses a revise whose brief was read before the lane was declined, and keeps it declined", async () => {
    const server = await start();
    const { projectId } = await project(server, "decline-revise");
    const { run, coordinator } = await createRun(server, projectId, "decline-revise");
    const lane = await startLane(run, coordinator, "twice");
    await laneChanges(server, run, lane.id, "feature.txt", "x\n");
    await artifacts.write({ scope: "workspace", id: run.workspaceId }, "briefs/fix.md", "Fix it");

    // A revise reads the brief first, so a decline can land in that read (ADR 0183). The decline is the
    // later word on the lane, and the revise must lose.
    const revising = runs.reviseLane(coordinator, { laneId: lane.id, brief: "briefs/fix.md" });
    const declined = runs.declineLane(coordinator, {
      laneId: lane.id,
      reason: "dropped instead",
    });

    expect(declined.state).toBe("declined");
    await expect(revising).rejects.toMatchObject({
      status: 409,
      code: "lane_not_revisable",
      message: expect.stringContaining("is declined"),
    });
    expect(await laneOf(server, run.id, lane.id)).toMatchObject({
      brief: `briefs/${lane.name}.md`,
      state: "declined",
      message: "dropped instead",
    });
    // No new lane job: the revise never took the lane.
    expect(server.services.jobs.list({ kind: "runs.lane", key: lane.id })).toHaveLength(1);
  });

  it("wakes a retried build that yields to the lane it waits for", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "decline-retry-wake");
    const { run, coordinator } = await createRun(server, projectId, "decline-retry-wake");
    writeFileSync(join(folder, ".pi-spore", "config.toml"), "[actions\n");
    const later = await startLane(run, coordinator, "later", { wave: 2 });
    await until(() => {
      const job = laneJob(server, later.id);
      return job.state === "waiting" && job.error !== null;
    });
    writeFileSync(join(folder, ".pi-spore", "config.toml"), "");
    // A wave-1 lane appears after the build failed, so the retry now yields to it.
    const first = await startLane(run, coordinator, "first", { wave: 1 });
    await until(async () => (await laneOf(server, run.id, first.id)).state === "running");

    server.services.jobs.retry(laneJob(server, later.id).id);

    // The build yielded: the job is parked again, with its error cleared.
    await until(() => {
      const job = laneJob(server, later.id);
      return job.state === "waiting" && job.error === null;
    });

    // The wave-1 lane's work is then dropped, and that wake must reach the build that yielded (ADR 0183).
    await laneChanges(server, run, first.id, "feature.txt", "x\n");
    runs.declineLane(coordinator, { laneId: first.id, reason: "not needed" });

    await until(async () => (await laneOf(server, run.id, later.id)).state === "running");
    expect((await laneOf(server, run.id, later.id)).workspaceId).toBeDefined();
  });

  it("refuses a decline while the lane's workspace build is under way, and builds it once the cause is fixed", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "decline-building");
    const { run, coordinator } = await createRun(server, projectId, "decline-building");
    // A lane's `ready` step builds its workspace, which needs the project config. Break it, so the build
    // stops with the lane taken for building: the state a decline must not accept, since a decline that
    // landed during a build would leave a workspace on a lane that has none (ADR 0183).
    writeFileSync(join(folder, ".pi-spore", "config.toml"), "[actions\n");

    const lane = await startLane(run, coordinator, "builder");

    await until(() => {
      const job = laneJob(server, lane.id);
      return job.state === "waiting" && job.error !== null && job.step === "ready";
    });

    expect(() => runs.declineLane(coordinator, { laneId: lane.id, reason: "give up" })).toThrow(
      expect.objectContaining({
        status: 409,
        code: "lane_not_declinable",
        message: expect.stringContaining("is starting"),
      }),
    );
    const stuck = await laneOf(server, run.id, lane.id);
    expect(stuck.state).toBe("starting");
    expect(stuck.workspaceId).toBeUndefined();

    // The lane is not wedged: fix the cause, retry the job, and the build finishes.
    writeFileSync(join(folder, ".pi-spore", "config.toml"), "");
    server.services.jobs.retry(laneJob(server, lane.id).id);

    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    expect((await laneOf(server, run.id, lane.id)).workspaceId).toBeDefined();
  });
});

describe("a restart", () => {
  it("keeps a lane that waits for its wave waiting", async () => {
    const home = join(scratch, "home");
    const first = await start({ home });
    const { projectId } = await project(first, "restart");
    const { run, coordinator } = await createRun(first, projectId, "restart");
    await startLane(run, coordinator, "one");
    const second = await startLane(run, coordinator, "two", { wave: 2 });
    await until(() => laneJob(first, second.id).state === "waiting");
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const restarted = await start({ home, firstId: 1_000 });

    await until(() => laneJob(restarted, second.id).state === "waiting");
    const lane = await laneOf(restarted, run.id, second.id);
    expect(lane.state).toBe("waiting");
    expect(lane.workspaceId).toBeUndefined();
  });
});

/** A started lane whose worker stage agent is up, with a bridge client for it and for the coordinator. */
async function laneWithWorker(server: TestServer, run: Run, coordinator: BridgeCaller) {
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

describe("bridge routes for a run (R7.3)", () => {
  it("lets the coordinator start a lane, and refuses a lane agent with 403 not_coordinator", async () => {
    const server = await start();
    const { projectId } = await project(server, "route-start");
    const { run, coordinator } = await createRun(server, projectId, "route-start");
    await artifacts.write(
      { scope: "workspace", id: run.workspaceId },
      "briefs/one.md",
      "Build one",
    );
    const body = { name: "one", brief: "briefs/one.md", wave: 1, pipeline: "p" };

    const started = await json<{ lane: Lane }>(
      await asAgent(server, coordinator.agentId, run.workspaceId)("POST", "lanes", body),
      201,
    );

    expect(started.lane).toMatchObject({ name: "one", runId: run.id, state: "waiting" });
    const { asWorker } = await laneWithWorker(server, run, coordinator);
    const refused = await asWorker("POST", "lanes", body);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "not_coordinator" } });
  });

  it("refuses ask_hermes in a lane chat, so Hermes is no side channel between lanes (ADR 0202, R7.5)", async () => {
    const server = await start();
    const { projectId } = await project(server, "lane-hermes");
    const { run, coordinator } = await createRun(server, projectId, "lane-hermes");
    await artifacts.write(
      { scope: "workspace", id: run.workspaceId },
      "briefs/one.md",
      "Build one",
    );
    await json(
      await asAgent(server, coordinator.agentId, run.workspaceId)("POST", "lanes", {
        name: "one",
        brief: "briefs/one.md",
        wave: 1,
        pipeline: "p",
      }),
      201,
    );
    const { asWorker, asCoordinator } = await laneWithWorker(server, run, coordinator);
    const ask = { kind: "question", text: "ping?" };
    const refused = await asWorker("POST", "hermes/asks", ask);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "hermes_refused" } });
    // The coordinator is no lane chat: it passes, and only the missing hermes module stops it here.
    const coordinatorAsk = await asCoordinator("POST", "hermes/asks", ask);
    expect(await coordinatorAsk.json()).toMatchObject({ error: { code: "not_supported" } });
  });

  it("refuses propose_provider in a lane chat, so a provider proposal is no side channel (ADR 0205, R7.5)", async () => {
    const server = await start();
    const { projectId } = await project(server, "lane-provider");
    const { run, coordinator } = await createRun(server, projectId, "lane-provider");
    await artifacts.write(
      { scope: "workspace", id: run.workspaceId },
      "briefs/one.md",
      "Build one",
    );
    await json(
      await asAgent(server, coordinator.agentId, run.workspaceId)("POST", "lanes", {
        name: "one",
        brief: "briefs/one.md",
        wave: 1,
        pipeline: "p",
      }),
      201,
    );
    const { asWorker, asCoordinator } = await laneWithWorker(server, run, coordinator);
    const proposal = { manifest: "providers/strata.json", reason: "Use the home GPU" };
    const refused = await asWorker("POST", "providers/proposals", proposal);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "provider_refused" } });
    // The coordinator is no lane chat: it passes, and only the missing providers module stops it here.
    const coordinatorProposal = await asCoordinator("POST", "providers/proposals", proposal);
    expect(await coordinatorProposal.json()).toMatchObject({ error: { code: "not_supported" } });
  });
});

describe("questions up the chain (R7.5, ADR 0008)", () => {
  it("delivers a lane agent's question to the coordinator's chat with no call from the coordinator", async () => {
    const server = await start();
    const { projectId } = await project(server, "ask");
    const { run, coordinator } = await createRun(server, projectId, "ask");
    const { lane, asWorker } = await laneWithWorker(server, run, coordinator);

    const { question } = await json<{ question: { id: string; state: string } }>(
      await asWorker("POST", "coordinator/questions", { question: "Which hash?" }),
      201,
    );

    expect(question.state).toBe("open");
    await untilDelivered(server, run.coordinatorAgentId, question.id);
    const message = await deliveredWith(server, run.coordinatorAgentId, question.id);
    expect(message).toContain(`"asker" (${lane.id})`);
    expect(message).toContain("Which hash?");
    expect(message).toContain("answer_lane");
    expect(message).toContain("request_human_input");
  });

  it("keeps a question across a restart and delivers it when the coordinator can take it", async () => {
    const home = join(scratch, "home");
    const first = await start({ home });
    const { projectId } = await project(first, "ask-restart");
    const { run, coordinator } = await createRun(first, projectId, "ask-restart");
    const { asWorker } = await laneWithWorker(first, run, coordinator);
    await json(await first.request("POST", `/api/workspaces/${run.workspaceId}/park`));
    const { question } = await json<{ question: { id: string } }>(
      await asWorker("POST", "coordinator/questions", { question: "Still there?" }),
      201,
    );
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const restarted = await start({ home, firstId: 1_000 });
    await json(await restarted.request("POST", `/api/workspaces/${run.workspaceId}/resume`));

    await untilDelivered(restarted, run.coordinatorAgentId, question.id);
    expect(await deliveredWith(restarted, run.coordinatorAgentId, question.id)).toContain(
      "Still there?",
    );
  });

  it("delivers the coordinator's answer to the asking agent, and refuses a second answer with 409", async () => {
    // The worker's turn must end, so the answer arrives as a new prompt, not a follow-up queued behind an open run.
    const server = await start({ script: { worker: ["silent", "silent", "silent"] } });
    const { projectId } = await project(server, "answer");
    const { run, coordinator } = await createRun(server, projectId, "answer");
    const { worker, asWorker, asCoordinator } = await laneWithWorker(server, run, coordinator);
    const { question } = await json<{ question: { id: string } }>(
      await asWorker("POST", "coordinator/questions", { question: "Which hash?" }),
      201,
    );

    const refused = await asWorker("POST", "coordinator/answers", {
      questionId: question.id,
      answer: "sha256",
    });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "not_coordinator" } });
    const answered = await json<{ question: { state: string; answer: string } }>(
      await asCoordinator("POST", "coordinator/answers", {
        questionId: question.id,
        answer: "sha256",
      }),
    );

    expect(answered.question).toMatchObject({ state: "answered", answer: "sha256" });
    await untilDelivered(server, worker, "Answer: sha256");
    const message = await deliveredWith(server, worker, "Answer: sha256");
    expect(message).toContain(question.id);
    expect(message).toContain("Which hash?");
    const second = await asCoordinator("POST", "coordinator/answers", {
      questionId: question.id,
      answer: "md5",
    });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: { code: "question_answered" } });
    const unknown = await asCoordinator("POST", "coordinator/answers", {
      questionId: "nope",
      answer: "x",
    });
    expect(unknown.status).toBe(404);
  });

  it("refuses request_human_input from a lane agent with 409 ask_coordinator, and still takes the coordinator's", async () => {
    const server = await start();
    const { projectId } = await project(server, "human");
    const { run, coordinator } = await createRun(server, projectId, "human");
    const { asWorker, asCoordinator } = await laneWithWorker(server, run, coordinator);

    const refused = await asWorker("POST", "questions", { question: "Which hash?" });

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "ask_coordinator" } });
    await json(await asCoordinator("POST", "questions", { question: "Which hash?" }), 201);
  });

  it("holds the lane's pipeline while its stage question is open, then reminds as before (ADR 0179)", async () => {
    const server = await start({
      script: { worker: [{ askCoordinator: "Which hash?" }, "silent", { summary: "Done" }] },
    });
    const { projectId } = await project(server, "lane-wait");
    const { run, coordinator } = await createRun(server, projectId, "lane-wait");
    const started = await startLane(run, coordinator, "asker");
    await until(async () => (await laneOf(server, run.id, started.id)).state === "running");
    const lane = await laneOf(server, run.id, started.id);
    const worker = await laneWorker(server, lane);
    const pipelineRun = async () =>
      (
        await json<{ runs: PipelineRun[] }>(
          await server.request("GET", `/api/pipelines/workspaces/${lane.workspaceId}/runs`),
        )
      ).runs[0] as PipelineRun;
    const reminder = `user: You ended your turn without calling report. Finish the work, then call report with this turn.\n\nTurn: ${worker.turnId}`;

    let question: PipelineTurn["question"];
    await until(async () => {
      question = (await pipelineRun()).turns[0]?.question;
      return question !== undefined;
    });
    const [asked] = (await getRun(server, run.id)).questions;
    expect(question).toEqual({
      id: asked?.id,
      question: "Which hash?",
      askedAgentId: run.coordinatorAgentId,
      askedWorkspaceId: run.workspaceId,
      askedTitle: expect.any(String),
    });
    await untilDelivered(server, worker.agentId, "assistant: asked:");
    await json(
      await asAgent(server, coordinator.agentId, coordinator.workspaceId)(
        "POST",
        "coordinator/answers",
        { questionId: asked?.id, answer: "sha256" },
      ),
    );
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "passed");

    // The worker ended its turn on the question and got no reminder. After the answer, its silent turn got one.
    const messages = await chat(server, worker.agentId);
    expect(messages.filter((message) => message === reminder)).toHaveLength(1);
    const answered = messages.findIndex((message) => message.includes("Answer: sha256"));
    expect(answered).toBeGreaterThan(-1);
    expect(messages.indexOf(reminder)).toBeGreaterThan(answered);
  });

  it("refuses a caller outside a lane with 403 not_in_lane", async () => {
    const server = await start();
    const { projectId } = await project(server, "no-lane");
    const { run, coordinator } = await createRun(server, projectId, "no-lane");

    const refused = await asAgent(server, coordinator.agentId, run.workspaceId)(
      "POST",
      "coordinator/questions",
      { question: "Who am I?" },
    );

    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "not_in_lane" } });
  });
});

describe("run status", () => {
  it("shows a blocked lane on the run, live, and run_status gives each lane to the run's agents only", async () => {
    const server = await start();
    writeFileSync(
      join(server.paths.root, "pipelines", "gated.toml"),
      `${IMPLEMENT.replace('id = "p"', 'id = "gated"')}\n[[stage]]\nname = "gates"\ngates = ["check"]\n`,
    );
    const { projectId } = await project(server, "status");
    const { run, coordinator } = await createRun(server, projectId, "status");
    const done = await startLane(run, coordinator, "done");
    await passLane(server, run.id, done.id);
    const stuck = await startLane(run, coordinator, "stuck", { pipeline: "gated" });
    await until(async () => (await laneOf(server, run.id, stuck.id)).state === "running");
    const started = await laneOf(server, run.id, stuck.id);
    const worker = await laneWorker(server, started);
    await json(
      await asAgent(server, worker.agentId, started.workspaceId as string)("POST", "reports", {
        turn: worker.turnId,
        summary: "Done",
      }),
    );
    await until(async () => (await laneOf(server, run.id, stuck.id)).blocked !== undefined);

    const blocked = await laneOf(server, run.id, stuck.id);
    expect(blocked.blocked).toContain('no action "check"');
    const pipelineRun = (
      await json<{ run: PipelineRun }>(
        await server.request("GET", `/api/pipelines/runs/${blocked.pipelineRunId}`),
      )
    ).run;
    expect(pipelineRun.workspaceId).toBe(started.workspaceId);
    expect(pipelineRun.blocked).toBe(blocked.blocked);
    await until(() =>
      (server.events.eventsOf("runs:list") as RunEvent[]).some((event) =>
        event.runs[0]?.lanes.some((lane) => lane.blocked !== undefined),
      ),
    );

    const { status } = await json<{ status: RunStatus }>(
      await asAgent(server, run.coordinatorAgentId, run.workspaceId)("GET", `run-status/${run.id}`),
    );
    const doneLane = await laneOf(server, run.id, done.id);
    expect(status).toEqual({
      runId: run.id,
      name: "status",
      state: "running",
      lanes: [
        {
          id: done.id,
          name: "done",
          wave: 1,
          state: "passed",
          workspace: (await workspaceOf(server, doneLane.workspaceId as string)).name,
          stage: "implement",
          round: 1,
          diff: `runs/${run.id}/lanes/${done.id}.diff`,
        },
        {
          id: stuck.id,
          name: "stuck",
          wave: 1,
          state: "running",
          workspace: (await workspaceOf(server, started.workspaceId as string)).name,
          stage: "gates",
          blocked: blocked.blocked,
        },
      ],
    });

    const asLane = await asAgent(
      server,
      worker.agentId,
      started.workspaceId as string,
    )("GET", `run-status/${run.id}`);
    expect((await json<{ status: RunStatus }>(asLane)).status.runId).toBe(run.id);

    const other = await createRun(server, projectId, "other");
    const refused = await asAgent(
      server,
      other.run.coordinatorAgentId,
      other.run.workspaceId,
    )("GET", `run-status/${run.id}`);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "not_in_run" } });
  });
});

describe("the runs:list topic", () => {
  it("gives every run on subscribe, and a new snapshot when a lane changes state", async () => {
    const server = await start();
    const { projectId } = await project(server, "topic");
    const { run, coordinator } = await createRun(server, projectId, "topic");

    const [snapshot] = (await server.events.snapshot("runs:list")) as RunEvent[];
    expect(snapshot?.runs.map((entry) => entry.id)).toEqual([run.id]);

    const lane = await startLane(run, coordinator, "one");
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const states = () =>
      (server.events.eventsOf("runs:list") as RunEvent[]).map(
        (event) => event.runs[0]?.lanes[0]?.state,
      );
    expect(states()).toContain("waiting");
    expect(states().at(-1)).toBe("running");
  });
});

describe("the runs onChange listener", () => {
  it("runs after a run is created and after a lane changes state", async () => {
    const server = await start();
    const before = server.events.eventsOf("runs:list").length;
    const published = () => server.events.eventsOf("runs:list").length - before;
    let calls = 0;
    runs.onChange(() => {
      calls += 1;
    });
    const { projectId } = await project(server, "listen");
    const { run, coordinator } = await createRun(server, projectId, "listen");
    expect(calls).toBeGreaterThan(0);

    const created = calls;
    const lane = await startLane(run, coordinator, "one");
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    // Every publish of runs:list calls the listener.
    await until(() => calls === published());
    expect(calls).toBeGreaterThan(created);
  });
});

describe("cancelling a run (ADR 0150)", () => {
  const NOT_ENDED = ["running", "waiting", "interrupted"] as const;
  const cancel = (server: TestServer, runId: string) =>
    server.request("POST", `/api/runs/${runId}/cancel`);
  const agentStatus = async (server: TestServer, agentId: string) =>
    (
      await json<{ agent: { status: string } }>(
        await server.request("GET", `/api/agents/${agentId}`),
      )
    ).agent.status;
  const notEnded = (server: TestServer, kind: string) =>
    server.services.jobs.list({ kind, states: NOT_ENDED });

  it("cancels the run and its lanes, stops their pipeline runs and agents, and deletes nothing", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "cancel");
    const { run, coordinator } = await createRun(server, projectId, "cancel");
    await json(
      await server.request("POST", `/api/agents/${run.coordinatorAgentId}/prompt`, {
        message: "hello",
      }),
    );
    await until(() => launchOf(run.coordinatorAgentId) !== undefined);
    const running = await startLane(run, coordinator, "running");
    const waiting = await startLane(run, coordinator, "waiting", { wave: 2 });
    await until(async () => (await laneOf(server, run.id, running.id)).state === "running");
    const started = await laneOf(server, run.id, running.id);
    const worker = await laneWorker(server, started);
    await until(() => launchOf(worker.agentId) !== undefined);
    const lineBefore = git(folder, "rev-parse", run.line);

    const response = await cancel(server, run.id);

    const { run: cancelled } = await json<{ run: Run }>(response);
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.lanes.map((lane) => lane.state)).toEqual(["cancelled", "cancelled"]);
    expect(cancelled.lanes[0]?.message).toBe("Cancelled with the run");
    const { runs: pipelineRuns } = await json<{ runs: PipelineRun[] }>(
      await server.request("GET", `/api/pipelines/workspaces/${started.workspaceId}/runs`),
    );
    expect(pipelineRuns.map((entry) => entry.state)).toEqual(["stopped"]);
    expect(await agentStatus(server, worker.agentId)).toBe("stopped");
    expect(await agentStatus(server, run.coordinatorAgentId)).toBe("stopped");
    expect(notEnded(server, "runs.lane")).toEqual([]);
    expect(waiting.id).toBeDefined();
    const laneLine = (await workspaceOf(server, started.workspaceId as string)).line as string;
    expect(git(folder, "branch", "--list", laneLine)).toContain(laneLine);
    expect(git(folder, "rev-parse", run.line)).toBe(lineBefore);
  });

  it("aborts a merge in progress and leaves the run worktree clean", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "cancel-merge", {
      check: "hang-first",
      test: "pass",
    });
    const { run, coordinator } = await createRun(server, projectId, "cancel-merge");
    const lane = await startLane(run, coordinator, "work");
    await laneChanges(server, run, lane.id, "feature.txt", "lane change\n");
    const lineBefore = git(folder, "rev-parse", run.line);
    await runs.mergeLane(coordinator, { laneId: lane.id });
    await until(() => existsSync(join(scratch, "counter.txt")));

    await json(await cancel(server, run.id));

    expect((await laneOf(server, run.id, lane.id)).state).toBe("cancelled");
    const runWorkspace = await workspaceOf(server, run.workspaceId);
    expect(git(runWorkspace.path, "status", "--porcelain")).toBe("");
    expect(() => git(runWorkspace.path, "rev-parse", "-q", "--verify", "MERGE_HEAD")).toThrow();
    expect(git(folder, "rev-parse", run.line)).toBe(lineBefore);
    expect(server.services.jobs.list({ kind: "runs.merge" }).map((job) => job.state)).toEqual([
      "cancelled",
    ]);
    const { runs: gateRuns } = await json<{ runs: { action: string; status: string }[] }>(
      await server.request("GET", `/api/actions/workspaces/${run.workspaceId}/runs`),
    );
    expect(
      gateRuns.filter((entry) => entry.action === "check").map((entry) => entry.status),
    ).toEqual(["cancelled"]);
  });

  it("keeps a merged lane merged", async () => {
    const server = await start();
    const { projectId } = await project(server, "cancel-merged", { check: "pass", test: "pass" });
    const { run, coordinator } = await createRun(server, projectId, "cancel-merged");
    const first = await startLane(run, coordinator, "first");
    await laneChanges(server, run, first.id, "feature.txt", "x\n");
    await runs.mergeLane(coordinator, { laneId: first.id });
    await until(async () => (await laneOf(server, run.id, first.id)).state === "merged");
    const second = await startLane(run, coordinator, "second");

    await json(await cancel(server, run.id));

    expect((await laneOf(server, run.id, first.id)).state).toBe("merged");
    expect((await laneOf(server, run.id, second.id)).state).toBe("cancelled");
  });

  it("refuses the run tools with 409 run_cancelled afterwards, and a second cancel answers 200", async () => {
    const server = await start();
    const { projectId } = await project(server, "cancel-tools");
    const { run, coordinator } = await createRun(server, projectId, "cancel-tools");
    const lane = await startLane(run, coordinator, "one");
    await json(await cancel(server, run.id));
    const refused = { status: 409, code: "run_cancelled" };

    await expect(startLane(run, coordinator, "two")).rejects.toMatchObject(refused);
    await expect(
      runs.reviseLane(coordinator, { laneId: lane.id, brief: "briefs/one.md" }),
    ).rejects.toMatchObject(refused);
    await expect(runs.mergeLane(coordinator, { laneId: lane.id })).rejects.toMatchObject(refused);
    await expect(runs.requestPr(coordinator, { title: "Ship it", body: "" })).rejects.toMatchObject(
      refused,
    );
    expect(() => runs.answerLane(coordinator, { questionId: "q", answer: "a" })).toThrow(
      expect.objectContaining(refused),
    );
    const again = await json<{ run: Run }>(await cancel(server, run.id));
    expect(again.run.state).toBe("cancelled");
  });

  it("drops a delivery the coordinator has not taken", async () => {
    const server = await start();
    const { projectId } = await project(server, "cancel-delivery");
    const { run, coordinator } = await createRun(server, projectId, "cancel-delivery");
    const { asWorker } = await laneWithWorker(server, run, coordinator);
    // A parked workspace takes no delivery, so the question stays pending.
    await json(await server.request("POST", `/api/workspaces/${run.workspaceId}/park`));
    await json(await asWorker("POST", "coordinator/questions", { question: "Which hash?" }), 201);
    const pending = () =>
      server.store.all(
        "SELECT 1 FROM agents_deliveries WHERE agent_id = ? AND state = 'pending'",
        run.coordinatorAgentId,
      );
    expect(pending()).toHaveLength(1);

    await json(await cancel(server, run.id));

    expect(pending()).toEqual([]);
  });

  it("answers 404 run_not_found for an unknown run", async () => {
    const server = await start();

    const response = await cancel(server, "nope");

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "run_not_found" } });
  });
});

const newWorkerChat = async (server: TestServer, workspaceId: string) =>
  (
    await json<{ agent: { id: string } }>(
      await server.request("POST", "/api/agents/chats", { workspaceId, kind: "worker" }),
      201,
    )
  ).agent.id;
/** A chat that works cannot be replaced (409 worker_busy), so the tests stop the coordinator first. */
const stopped = async (server: TestServer, agentId: string) => {
  await json(await server.request("POST", `/api/agents/${agentId}/stop`));
};

describe("a new coordinator chat (ADR 0030)", () => {
  const isAsked = (message: string) =>
    message.startsWith("user: ") && message.includes("asks (question");
  const pendingOf = (server: TestServer, agentId: string) =>
    server.store
      .all<{ message: string }>(
        "SELECT message FROM agents_deliveries WHERE agent_id = ? AND state = 'pending' ORDER BY created_at, id",
        agentId,
      )
      .map((row) => row.message);

  it("becomes the coordinator, gets a handover of the whole run, and launches with the coordinator tools", async () => {
    const server = await start();
    const { projectId } = await project(server, "handover");
    const { run, coordinator } = await createRun(server, projectId, "handover");
    const { lane, asWorker } = await laneWithWorker(server, run, coordinator);
    const later = await startLane(run, coordinator, "later", { wave: 2 });
    const { question } = await json<{ question: { id: string } }>(
      await asWorker("POST", "coordinator/questions", { question: "Which hash?" }),
      201,
    );
    await untilDelivered(server, run.coordinatorAgentId, question.id);
    await stopped(server, run.coordinatorAgentId);

    const chatId = await newWorkerChat(server, run.workspaceId);

    expect((await getRun(server, run.id)).coordinatorAgentId).toBe(chatId);
    const handover = await deliveredWith(server, chatId, "coordinator of the run");
    expect(handover).toContain("new chat");
    expect(handover).toContain(run.line);
    expect(handover).toContain(run.base);
    expect(handover).toContain(`"asker" (${lane.id}), wave 1, running, brief briefs/asker.md`);
    expect(handover).toContain(`"later" (${later.id}), wave 2, waiting, brief briefs/later.md`);
    expect(handover).toContain(`${question.id}: lane "asker" asks: Which hash?`);
    expect(handover).toContain("answer_lane");
    await until(() => launchOf(chatId) !== undefined);
    expect(launchOf(chatId)?.env.PI_SPORE_RUN_ROLE).toBe("coordinator");
    expect(launchOf(chatId)?.env.PI_SPORE_RUN_ID).toBe(run.id);
    expect(launchOf(chatId)?.argv.join(" ")).toContain(COORDINATOR_TOOLS.join(","));
  });

  it("moves the working label of its running lanes to the new coordinator", async () => {
    const server = await start();
    const { projectId } = await project(server, "handover-label");
    const { run, coordinator } = await createRun(server, projectId, "handover-label");
    await laneWithWorker(server, run, coordinator);
    const workingFor = async (agentId: string) =>
      (
        await json<{ agent: { workingFor?: string } }>(
          await server.request("GET", `/api/agents/${agentId}`),
        )
      ).agent.workingFor;
    await until(async () => (await workingFor(run.coordinatorAgentId)) === "Pipeline: implement");
    await stopped(server, run.coordinatorAgentId);

    const chatId = await newWorkerChat(server, run.workspaceId);

    expect((await getRun(server, run.id)).coordinatorAgentId).toBe(chatId);
    expect(await workingFor(chatId)).toBe("Pipeline: implement");
    expect(await workingFor(run.coordinatorAgentId)).toBeUndefined();
  });

  it("keeps labelling other chats when the workspace of a lane's run was deleted", async () => {
    const server = await start();
    const { projectId } = await project(server, "deleted-run-workspace");
    const { run, coordinator } = await createRun(server, projectId, "deleted-run-workspace");
    await laneWithWorker(server, run, coordinator);
    // Retention deletes an archived run workspace while its lane's pipeline still runs.
    server.store.run("DELETE FROM workspaces_workspaces WHERE id = ?", run.workspaceId);
    const folder = join(scratch, "after-delete");
    mkdirSync(folder);
    const other = await json<{ project: { id: string } }>(
      await server.request("POST", "/api/projects", { path: folder }),
      201,
    );
    const { workspace } = await json<{ workspace: { id: string } }>(
      await server.request("POST", "/api/workspaces", {
        projectId: other.project.id,
        name: "after-delete",
        isolation: "in-place",
      }),
      201,
    );
    const { agent } = await json<{ agent: { id: string } }>(
      await server.request("POST", "/api/agents", { workspaceId: workspace.id }),
      201,
    );

    await json(
      await server.request("POST", `/api/pipelines/workspaces/${workspace.id}/runs`, {
        pipeline: "p",
        brief: "Build the thing",
      }),
      201,
    );

    await until(async () => {
      const view = await json<{ agent: { workingFor?: string } }>(
        await server.request("GET", `/api/agents/${agent.id}`),
      );
      return view.agent.workingFor === "Pipeline: implement";
    });
  });

  it("still shows a lane's running pipeline after the workspace of its run was deleted", async () => {
    const server = await start();
    const { projectId } = await project(server, "deleted-run-view");
    const { run, coordinator } = await createRun(server, projectId, "deleted-run-view");
    const { lane } = await laneWithWorker(server, run, coordinator);
    // Retention deletes an archived run workspace while its lane's pipeline still runs.
    server.store.run("DELETE FROM workspaces_workspaces WHERE id = ?", run.workspaceId);

    const { runs } = await json<{ runs: { state: string }[] }>(
      await server.request("GET", `/api/pipelines/workspaces/${lane.workspaceId}/runs`),
    );
    expect(runs.map((pipelineRun) => pipelineRun.state)).toEqual(["running"]);
    await json(await server.request("GET", "/api/runs"));
  });

  it("lists the diff of a passed lane", async () => {
    const server = await start();
    const { projectId } = await project(server, "handover-diff");
    const { run, coordinator } = await createRun(server, projectId, "handover-diff");
    const started = await startLane(run, coordinator, "done");
    await passLane(server, run.id, started.id);
    await untilDelivered(server, run.coordinatorAgentId, "passed its pipeline");
    await stopped(server, run.coordinatorAgentId);

    const chatId = await newWorkerChat(server, run.workspaceId);

    const handover = await deliveredWith(server, chatId, "coordinator of the run");
    expect(handover).toContain(
      `"done" (${started.id}), wave 1, passed, brief briefs/done.md, diff runs/${run.id}/lanes/${started.id}.diff`,
    );
  });

  // Pi cannot start, so the questions stay pending on the coordinator that never took them.
  it("moves the deliveries the old chat has not taken to the new chat, after the handover", async () => {
    const server = await start();
    const { projectId } = await project(server, "handover-queue");
    const { run, coordinator } = await createRun(server, projectId, "handover-queue");
    const { asWorker } = await laneWithWorker(server, run, coordinator);
    writeFileSync(PI_DOWN(), "");
    await asWorker("POST", "coordinator/questions", { question: "First?" });
    await asWorker("POST", "coordinator/questions", { question: "Second?" });
    await until(() => pendingOf(server, run.coordinatorAgentId).length === 2);

    const chatId = await newWorkerChat(server, run.workspaceId);

    expect(pendingOf(server, run.coordinatorAgentId)).toEqual([]);
    expect(pendingOf(server, chatId)).toHaveLength(3);
    rmSync(PI_DOWN());
    await json(await server.request("POST", `/api/workspaces/${run.workspaceId}/park`));
    await json(await server.request("POST", `/api/workspaces/${run.workspaceId}/resume`));
    // The handover also quotes the open questions, so the moved messages are told apart by their own wording.
    await until(async () => (await chat(server, chatId)).filter(isAsked).length === 2);
    const messages = await chat(server, chatId);
    const at = (text: string) => messages.findIndex((message) => message.includes(text));
    expect(at("coordinator of the run")).toBe(0);
    expect(messages.findIndex(isAsked)).toBeGreaterThan(0);
    expect(messages.filter(isAsked).map((message) => message.includes("First?"))).toEqual([
      true,
      false,
    ]);
  });

  it("gets the report of a lane that passes after the change, not the old chat", async () => {
    const server = await start();
    const { projectId } = await project(server, "handover-report");
    const { run, coordinator } = await createRun(server, projectId, "handover-report");
    const started = await startLane(run, coordinator, "work");
    await until(async () => (await laneOf(server, run.id, started.id)).state === "running");
    const chatId = await newWorkerChat(server, run.workspaceId);

    await passLane(server, run.id, started.id);

    const report = await deliveredWith(server, chatId, "passed its pipeline");
    expect(report).toContain(started.id);
    expect(await chat(server, run.coordinatorAgentId)).toEqual([]);
  });

  it("makes an older chat the coordinator when the user activates it", async () => {
    const server = await start();
    const { projectId } = await project(server, "handover-activate");
    const { run } = await createRun(server, projectId, "handover-activate");
    const second = await newWorkerChat(server, run.workspaceId);
    expect((await getRun(server, run.id)).coordinatorAgentId).toBe(second);
    await untilDelivered(server, second, "coordinator of the run");
    await stopped(server, second);

    await json(await server.request("POST", `/api/agents/${run.coordinatorAgentId}/activate`));

    expect((await getRun(server, run.id)).coordinatorAgentId).toBe(run.coordinatorAgentId);
  });

  it("keeps the coordinator of a cancelled run", async () => {
    const server = await start();
    const { projectId } = await project(server, "handover-cancelled");
    const { run } = await createRun(server, projectId, "handover-cancelled");
    await json(await server.request("POST", `/api/runs/${run.id}/cancel`));

    const chatId = await newWorkerChat(server, run.workspaceId);

    expect(chatId).not.toBe(run.coordinatorAgentId);
    expect((await getRun(server, run.id)).coordinatorAgentId).toBe(run.coordinatorAgentId);
    expect(pendingOf(server, chatId)).toEqual([]);
  });
});

describe("the run PR (ADR 0100, ADR 0130)", () => {
  const GREEN = { check: "pass", test: "pass" };
  const ghCalls = () =>
    (JSON.parse(readFileSync(ghState(), "utf8")) as { calls?: string[][] }).calls ?? [];
  const prCreates = () => ghCalls().filter((call) => call[0] === "pr" && call[1] === "create");
  const remoteHas = (origin: string, line: string) => git(origin, "branch", "--list", line) !== "";
  const decide = (server: TestServer, id: string, action: "approve" | "decline", body: object) =>
    server.request("POST", `/api/attention/approvals/${id}/${action}`, body);

  /** A run whose only lane is merged with green gates, in a project that has a bare `origin` for the push. */
  async function mergedRun(
    name: string,
    options: { withoutGithubPr?: boolean; gates?: Record<string, string> } = {},
  ) {
    const server = await start(options);
    const { projectId, folder } = await project(server, name, options.gates ?? GREEN);
    const origin = join(scratch, `${name}-origin.git`);
    git(scratch, "init", "-q", "--bare", origin);
    git(folder, "remote", "add", "origin", origin);
    git(folder, "push", "-q", "origin", "main");
    const { run, coordinator } = await createRun(server, projectId, name);
    const lane = await startLane(run, coordinator, "only");
    await laneChanges(server, run, lane.id, "feature.txt", "x\n");
    await runs.mergeLane(coordinator, { laneId: lane.id });
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "merged");
    return { server, run, coordinator, origin, lane, folder };
  }

  it("files one run-pr approval and opens nothing until the user approves", async () => {
    const { server, run, coordinator, origin } = await mergedRun("pr-file");

    const filed = await runs.requestPr(coordinator, {
      title: "Ship it",
      body: "All lanes merged.",
    });

    expect(await openApprovals(server)).toEqual([
      expect.objectContaining({
        id: filed.id,
        kind: "run-pr",
        agentId: run.coordinatorAgentId,
        subject: {
          runId: run.id,
          title: "Ship it",
          body: "All lanes merged.",
          base: "main",
          head: run.line,
        },
      }),
    ]);
    expect(ghCalls()).toEqual([]);
    expect(remoteHas(origin, run.line)).toBe(false);
  });

  // A run's gates run on the merged tree in its own workspace and only the merge is committed, so a file a gate's
  // tool changed there stays behind and later blocks archiving that workspace.
  it("refuses a run workspace with uncommitted files with 409 uncommitted_changes, and files nothing", async () => {
    const { server, run, coordinator } = await mergedRun("pr-dirty");
    const workspace = await workspaceOf(server, run.workspaceId);
    writeFileSync(join(workspace.path, "Packages.meta"), "new\n");

    await expect(runs.requestPr(coordinator, { title: "Ship it", body: "" })).rejects.toThrow(
      expect.objectContaining({
        status: 409,
        code: "uncommitted_changes",
        message: expect.stringContaining(
          `${workspace.path} has uncommitted files: Packages.meta. Ask the user to commit them`,
        ),
      }),
    );
    expect(await openApprovals(server)).toEqual([]);
  });

  it("opens the PR once on approve, with the edited title, and finishes the run", async () => {
    const { server, run, coordinator, origin } = await mergedRun("pr-approve");
    const filed = await runs.requestPr(coordinator, {
      title: "Ship it",
      body: "All lanes merged.",
    });

    await json(
      await decide(server, filed.id, "approve", {
        subject: { ...(filed.subject as RunPrSubject), title: "Edited" },
      }),
    );

    expect(prCreates()).toEqual([
      [
        "pr",
        "create",
        "--base=main",
        `--head=${run.line}`,
        "--title=Edited",
        "--body=All lanes merged.",
      ],
    ]);
    expect(remoteHas(origin, run.line)).toBe(true);
    expect((await getRun(server, run.id)).state).toBe("finished");
    const outcome = await deliveredWith(server, run.coordinatorAgentId, "Opened PR #1");
    expect(outcome).toContain(`from ${run.line} into main`);
    expect(outcome).toContain("never turns on auto-merge");
  });

  // The PR of a finished run can need more work, such as a conflict with its base. The chat the user starts for it
  // becomes the coordinator, so a lane's report reaches a chat that runs.
  it("hands a finished run to a new chat, which gets one report of a lane that failed its gate", async () => {
    const { server, run, coordinator } = await mergedRun("pr-more", {
      gates: { ...GREEN, lint: "fail" },
    });
    writeFileSync(join(server.paths.root, "pipelines", "lint.toml"), LINT_PIPELINE);
    const filed = await runs.requestPr(coordinator, { title: "Ship it", body: "" });
    await json(await decide(server, filed.id, "approve", {}));
    await deliveredWith(server, run.coordinatorAgentId, "Opened PR #1");
    await stopped(server, run.coordinatorAgentId);

    const chatId = await newWorkerChat(server, run.workspaceId);

    expect(await getRun(server, run.id)).toMatchObject({
      state: "finished",
      coordinatorAgentId: chatId,
    });
    expect(await deliveredWith(server, chatId, "coordinator of the run")).toContain(
      "Its PR is open.",
    );
    const lane = await startLane(
      run,
      { agentId: chatId, workspaceId: run.workspaceId },
      "conflicts",
      { pipeline: "lint" },
    );
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const worker = await laneWorker(server, await laneOf(server, run.id, lane.id));
    await json(
      await asAgent(server, worker.agentId, lane.workspaceId as string)("POST", "reports", {
        turn: worker.turnId,
        summary: "Done",
      }),
    );

    const report = await deliveredWith(server, chatId, "failed its pipeline");
    expect(report).toContain(`"conflicts" (${lane.id})`);
    expect(report).toContain("gate lint failed");
    expect(report).toContain("gate output: boom");
    expect(report).toContain("revise_lane");
    await until(() => laneJob(server, lane.id).state === "done");
    // The fake agent echoes each message, so only the user lines count.
    const reports = (await chat(server, chatId)).filter(
      (line) => line.startsWith("user: ") && line.includes("failed its pipeline"),
    );
    expect(reports).toHaveLength(1);
    expect(await laneOf(server, run.id, lane.id)).toMatchObject({ state: "failed" });
  });

  /** A run whose PR is open, with a new chat as its coordinator and a second lane that passed. */
  async function finishedRunWithLane(name: string) {
    const { server, run, coordinator, origin, folder } = await mergedRun(name);
    const filed = await runs.requestPr(coordinator, { title: "Ship it", body: "" });
    await json(await decide(server, filed.id, "approve", {}));
    await deliveredWith(server, run.coordinatorAgentId, "Opened PR #1");
    await stopped(server, run.coordinatorAgentId);
    const chatId = await newWorkerChat(server, run.workspaceId);
    const caller = { agentId: chatId, workspaceId: run.workspaceId };
    const lane = await startLane(run, caller, "more");
    await laneChanges(server, run, lane.id, "more.txt", "more\n");
    return { server, run, chatId, caller, origin, lane, folder };
  }

  // ADR 0165: the user approved this branch on GitHub when they approved the PR, so pi-spore pushes each green merge.
  it("pushes a lane merged into a finished run to its open PR, and does not ask for open_run_pr", async () => {
    const { server, run, chatId, caller, origin, lane, folder } =
      await finishedRunWithLane("pr-push");

    await runs.mergeLane(caller, { laneId: lane.id });

    const delivery = await deliveredWith(server, chatId, `"more" (${lane.id}) is merged`);
    expect(git(origin, "rev-parse", run.line)).toBe(git(folder, "rev-parse", run.line));
    expect(git(origin, "show", `${run.line}:more.txt`)).toBe("more");
    expect(delivery).toContain(`pushed ${run.line}`);
    expect(delivery).toContain("PR is open");
    expect(delivery).not.toContain("open_run_pr");
    expect(prCreates()).toHaveLength(1);
    expect(git(folder, "rev-parse", "main")).toBe(git(origin, "rev-parse", "main"));
  });

  it("keeps the lane merged and tells the coordinator when the push to the open PR fails", async () => {
    const { server, run, chatId, caller, origin, lane } = await finishedRunWithLane("pr-push-fail");
    const other = join(scratch, "pr-push-fail-other");
    git(scratch, "clone", "-q", "--branch", run.line, origin, other);
    git(other, "commit", "-q", "--allow-empty", "-m", "someone else");
    git(other, "push", "-q", "origin", run.line);
    const remoteHead = git(origin, "rev-parse", run.line);

    await runs.mergeLane(caller, { laneId: lane.id });

    const delivery = await deliveredWith(server, chatId, `"more" (${lane.id}) is merged`);
    expect(delivery).toContain(`could not push ${run.line}`);
    expect(delivery).toContain("push_failed");
    expect(delivery).not.toContain("open_run_pr");
    expect(await laneOf(server, run.id, lane.id)).toMatchObject({ state: "merged" });
    expect(git(origin, "rev-parse", run.line)).toBe(remoteHead);
  });

  it("answers 409 pr_not_supported on approve without the github-pr module, and the approval stays open", async () => {
    const { server, coordinator } = await mergedRun("pr-no-module", { withoutGithubPr: true });
    const filed = await runs.requestPr(coordinator, { title: "Ship it", body: "" });

    const response = await decide(server, filed.id, "approve", {});

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "pr_not_supported" } });
    expect((await openApprovals(server)).map((approval) => approval.id)).toEqual([filed.id]);
  });

  it("refuses a second request while one is open with 409 run_pr_asked", async () => {
    const { coordinator } = await mergedRun("pr-twice");
    const filed = await runs.requestPr(coordinator, { title: "Ship it", body: "" });

    await expect(runs.requestPr(coordinator, { title: "Again", body: "" })).rejects.toThrow(
      expect.objectContaining({ status: 409, code: "run_pr_asked" }),
    );
    await expect(runs.requestPr(coordinator, { title: "Again", body: "" })).rejects.toThrow(
      filed.id,
    );
  });

  // The workspace check awaits, so both requests reach the file step; the fresh read is what keeps one approval.
  it("files one approval when two requests come in together, and the other answers run_pr_asked", async () => {
    const { server, coordinator } = await mergedRun("pr-race");

    const outcomes = await Promise.allSettled([
      runs.requestPr(coordinator, { title: "Ship it", body: "" }),
      runs.requestPr(coordinator, { title: "Again", body: "" }),
    ]);
    const filed = outcomes.flatMap((entry) => (entry.status === "fulfilled" ? [entry.value] : []));
    const codes = outcomes.flatMap((entry) =>
      entry.status === "rejected" ? [(entry.reason as { code: string }).code] : [],
    );

    expect(filed).toHaveLength(1);
    expect(codes).toEqual(["run_pr_asked"]);
    expect((await openApprovals(server)).map((approval) => approval.id)).toEqual([filed[0]?.id]);
  });

  // A cancel leaves its merged lanes merged, so only the fresh read before filing stops a request that was still
  // reading the workspace when the user cancelled. The row write stands for the one `cancelRun` makes, so it lands
  // inside that read.
  it("refuses with 409 run_cancelled a request whose workspace check ran across a cancel", async () => {
    const { server, run, coordinator } = await mergedRun("pr-cancel-midcheck");
    const asked = runs.requestPr(coordinator, { title: "Ship it", body: "" });
    server.store.run("UPDATE runs_runs SET state = 'cancelled' WHERE id = ?", run.id);

    await expect(asked).rejects.toThrow(
      expect.objectContaining({ status: 409, code: "run_cancelled" }),
    );
    expect(await openApprovals(server)).toEqual([]);
  });

  it("refuses a run with a lane that is not merged or declined with 409 run_not_finished", async () => {
    const server = await start();
    const { projectId } = await project(server, "pr-early", GREEN);
    const { run, coordinator } = await createRun(server, projectId, "pr-early");

    await expect(runs.requestPr(coordinator, { title: "x", body: "" })).rejects.toThrow(
      expect.objectContaining({
        status: 409,
        code: "run_not_finished",
        message: expect.stringContaining("No lane is merged yet"),
      }),
    );
    const lane = await startLane(run, coordinator, "early");
    await laneChanges(server, run, lane.id, "feature.txt", "x\n");

    await expect(runs.requestPr(coordinator, { title: "x", body: "" })).rejects.toThrow(
      expect.objectContaining({
        status: 409,
        code: "run_not_finished",
        message: expect.stringContaining(`"early" (${lane.id}) is passed`),
      }),
    );
    expect(await openApprovals(server)).toEqual([]);
  });

  it("gives the coordinator the decline note, opens nothing, and lets it ask again", async () => {
    const { server, run, coordinator, origin } = await mergedRun("pr-decline");
    const filed = await runs.requestPr(coordinator, { title: "Ship it", body: "" });

    await json(await decide(server, filed.id, "decline", { note: "Reword the title" }));

    const note = await deliveredWith(server, run.coordinatorAgentId, "The user declined");
    expect(note).toContain("Reword the title");
    expect(ghCalls()).toEqual([]);
    expect(remoteHas(origin, run.line)).toBe(false);
    expect((await getRun(server, run.id)).state).toBe("running");
    expect((await runs.requestPr(coordinator, { title: "Better", body: "" })).id).not.toBe(
      filed.id,
    );
  });

  it("keeps the approval open when approve changes the head, with 422 approval_run_changed", async () => {
    const { server, coordinator } = await mergedRun("pr-head");
    const filed = await runs.requestPr(coordinator, { title: "Ship it", body: "" });

    const response = await decide(server, filed.id, "approve", {
      subject: { ...(filed.subject as RunPrSubject), head: "main" },
    });

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "approval_run_changed" } });
    expect((await openApprovals(server)).map((approval) => approval.id)).toEqual([filed.id]);
    expect(ghCalls()).toEqual([]);
  });
});

describe("cards from a run's coordinator (ADR 0154)", () => {
  it("adds a card to the run's project in backlog with a from-run label, and lists only that project", async () => {
    const server = await start();
    const { projectId } = await project(server, "cards");
    const other = await project(server, "elsewhere");
    const { run, coordinator } = await createRun(server, projectId, "Settings Page");
    const foreign = (
      await json<{ card: { id: string } }>(
        await server.request("POST", "/api/kanban/cards", {
          title: "Not yours",
          projectId: other.projectId,
        }),
        201,
      )
    ).card;
    const call = asAgent(server, coordinator.agentId, coordinator.workspaceId);

    const { card } = await json<{ card: { id: string; labels: string[]; column: string } }>(
      await call("POST", "cards", {
        title: "Flaky staged comments test",
        body: "Why, steps, check",
        labels: ["plan:settings"],
        column: "ready",
      }),
      201,
    );

    expect(card.labels).toEqual(["plan:settings", "from-run:settings-page"]);
    expect(card.column).toBe("backlog");
    const { cards } = await json<{ cards: { id: string }[] }>(await call("GET", "cards"));
    expect(cards.map((entry) => entry.id)).toEqual([card.id]);
    expect(cards.map((entry) => entry.id)).not.toContain(foreign.id);
    expect(
      (
        await json<{ card: { projectId: string } }>(
          await server.request("GET", `/api/kanban/cards/${card.id}`),
        )
      ).card.projectId,
    ).toBe(run.projectId);
  });

  it("answers 403 when the coordinator changes or starts a card", async () => {
    const server = await start();
    const { projectId } = await project(server, "no-change");
    const { coordinator } = await createRun(server, projectId, "nochange");
    const call = asAgent(server, coordinator.agentId, coordinator.workspaceId);
    const { card } = await json<{ card: { id: string } }>(
      await call("POST", "cards", { title: "Follow-up" }),
      201,
    );

    const change = await call("POST", `cards/${card.id}`, { title: "Renamed" });
    const begin = await call("POST", `cards/${card.id}/start`, {
      target: { kind: "new", isolation: "new" },
      reason: "Go",
    });

    for (const response of [change, begin]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "run_coordinator" } });
    }
    expect(await openApprovals(server)).toEqual([]);
  });
});

describe("lanes that name their card (ADR 0180)", () => {
  interface BoardCard {
    id: string;
    column: string;
    workspaceId?: string;
  }
  const addCard = async (server: TestServer, projectId: string, title: string, column = "ready") =>
    (
      await json<{ card: BoardCard }>(
        await server.request("POST", "/api/kanban/cards", { title, projectId, column }),
        201,
      )
    ).card;
  const getCard = async (server: TestServer, id: string) =>
    json<{ card: BoardCard; history: { from?: string; to: string; reason: string }[] }>(
      await server.request("GET", `/api/kanban/cards/${id}`),
    );

  it("moves the lane's card to In progress, linked to the run workspace, and shows it on the lane", async () => {
    const server = await start();
    const { projectId } = await project(server, "card-lane");
    const { run, coordinator } = await createRun(server, projectId, "card-lane");
    const card = await addCard(server, projectId, "Day and night");

    const lane = await startLane(run, coordinator, "day", { cardId: card.id });

    expect(lane.cardId).toBe(card.id);
    expect((await laneOf(server, run.id, lane.id)).cardId).toBe(card.id);
    const { card: after, history } = await getCard(server, card.id);
    expect(after).toMatchObject({ column: "in-progress", workspaceId: run.workspaceId });
    expect(history.at(-1)).toMatchObject({
      from: "ready",
      to: "in-progress",
      reason: "lane-started",
    });
  });

  it("starts the lane through the bridge route with a cardId", async () => {
    const server = await start();
    const { projectId } = await project(server, "card-route");
    const { run, coordinator } = await createRun(server, projectId, "card-route");
    const card = await addCard(server, projectId, "Route card");
    await artifacts.write({ scope: "workspace", id: run.workspaceId }, "briefs/r.md", "Build r");

    const started = await json<{ lane: Lane }>(
      await asAgent(server, coordinator.agentId, run.workspaceId)("POST", "lanes", {
        name: "r",
        brief: "briefs/r.md",
        wave: 1,
        pipeline: "p",
        cardId: card.id,
      }),
      201,
    );

    expect(started.lane.cardId).toBe(card.id);
    expect((await getCard(server, card.id)).card.column).toBe("in-progress");
  });

  it("moves the lane's card to Review on the run's PR and to Done when the run workspace is archived", async () => {
    const server = await start();
    const { projectId } = await project(server, "card-follow");
    const { run, coordinator } = await createRun(server, projectId, "card-follow");
    const card = await addCard(server, projectId, "Follow the run");
    await startLane(run, coordinator, "follow", { cardId: card.id });

    cards.workChanged(run.workspaceId, "review", "pr-opened");
    expect((await getCard(server, card.id)).card.column).toBe("review");

    await json(await server.request("POST", `/api/workspaces/${run.workspaceId}/archive`));
    expect((await getCard(server, card.id)).card.column).toBe("done");
  });

  it("refuses an unknown card, another project's card, a done card, and a card linked elsewhere, and adds no lane", async () => {
    const server = await start();
    const { projectId } = await project(server, "card-refuse");
    const other = await project(server, "card-other");
    const { run, coordinator } = await createRun(server, projectId, "card-refuse");
    const foreign = await addCard(server, other.projectId, "Not yours");
    const done = await addCard(server, projectId, "Shipped", "done");
    const taken = await addCard(server, projectId, "Taken elsewhere");
    await json(
      await server.request("POST", `/api/kanban/cards/${taken.id}/start`, {
        isolation: "in-place",
      }),
      201,
    );

    await expect(startLane(run, coordinator, "a", { cardId: "nope" })).rejects.toMatchObject({
      status: 404,
      code: "card_not_found",
    });
    await expect(startLane(run, coordinator, "b", { cardId: foreign.id })).rejects.toMatchObject({
      status: 404,
      code: "card_not_found",
    });
    await expect(startLane(run, coordinator, "c", { cardId: done.id })).rejects.toMatchObject({
      status: 409,
      code: "card_done",
    });
    await expect(startLane(run, coordinator, "d", { cardId: taken.id })).rejects.toMatchObject({
      status: 409,
      code: "card_has_workspace",
      message: expect.stringContaining("Taken elsewhere"),
    });

    expect((await getRun(server, run.id)).lanes).toEqual([]);
    expect((await getCard(server, foreign.id)).card.column).toBe("ready");
    expect((await getCard(server, done.id)).card.column).toBe("done");
    expect((await getCard(server, taken.id)).card.workspaceId).not.toBe(run.workspaceId);
  });

  it("refuses a card another lane of the run names with 409 card_in_lane", async () => {
    const server = await start();
    const { projectId } = await project(server, "card-twice");
    const { run, coordinator } = await createRun(server, projectId, "card-twice");
    const card = await addCard(server, projectId, "Only once");
    const first = await startLane(run, coordinator, "first", { cardId: card.id });

    await expect(startLane(run, coordinator, "second", { cardId: card.id })).rejects.toMatchObject({
      status: 409,
      code: "card_in_lane",
      message: expect.stringContaining("first"),
    });
    expect((await getRun(server, run.id)).lanes.map((lane) => lane.id)).toEqual([first.id]);
  });

  it("leaves the cards alone for a lane with no cardId", async () => {
    const server = await start();
    const { projectId } = await project(server, "card-none");
    const { run, coordinator } = await createRun(server, projectId, "card-none");
    const card = await addCard(server, projectId, "Untouched");

    const lane = await startLane(run, coordinator, "plain");

    expect(lane.cardId).toBeUndefined();
    expect(lane.state).toBe("waiting");
    expect((await getCard(server, card.id)).card).toMatchObject({ column: "ready" });
    expect((await getCard(server, card.id)).card.workspaceId).toBeUndefined();
  });
});

// ADR 0206: a lane carries a bug-fix flag, from the request or from a `bug` card, and gives it to every run it starts.
describe("a lane's bug fix flag (ADR 0206)", () => {
  const addCard = async (
    server: TestServer,
    projectId: string,
    title: string,
    labels: string[] = [],
  ) =>
    (
      await json<{ card: { id: string } }>(
        await server.request("POST", "/api/kanban/cards", { title, projectId, labels }),
        201,
      )
    ).card;

  /** The lane's first pipeline run, once `launch` started it. */
  const laneRun = async (server: TestServer, runId: string, laneId: string) => {
    let started: PipelineRun | undefined;
    await until(async () => {
      const lane = await laneOf(server, runId, laneId);
      if (!lane.workspaceId) return false;
      const { runs } = await json<{ runs: PipelineRun[] }>(
        await server.request("GET", `/api/pipelines/workspaces/${lane.workspaceId}/runs`),
      );
      started = runs[0];
      return started !== undefined;
    });
    return started as PipelineRun;
  };

  it("makes a lane whose card has the bug label a bug fix, and its run too", async () => {
    const server = await start();
    const { projectId } = await project(server, "bug-label");
    const { run, coordinator } = await createRun(server, projectId, "bug-label");
    const card = await addCard(server, projectId, "Day cycle stalls", ["bug", "playtest"]);

    const lane = await startLane(run, coordinator, "fix-day", { cardId: card.id });
    const started = await laneRun(server, run.id, lane.id);

    expect(lane.bugFix).toBe(true);
    expect((await laneOf(server, run.id, lane.id)).bugFix).toBe(true);
    expect(started.bugFix).toBe(true);
  });

  it("takes bugFix false on a bug card: neither the lane nor its run is a bug fix", async () => {
    const server = await start();
    const { projectId } = await project(server, "bug-off");
    const { run, coordinator } = await createRun(server, projectId, "bug-off");
    const card = await addCard(server, projectId, "Rename a fixed thing", ["bug"]);

    const lane = await startLane(run, coordinator, "rename", { cardId: card.id, bugFix: false });
    const started = await laneRun(server, run.id, lane.id);

    expect(lane.bugFix).toBeUndefined();
    expect((await laneOf(server, run.id, lane.id)).bugFix).toBeUndefined();
    expect("bugFix" in started).toBe(false);
  });

  it("takes bugFix true with no card: the lane and its run are bug fixes", async () => {
    const server = await start();
    const { projectId } = await project(server, "bug-said");
    const { run, coordinator } = await createRun(server, projectId, "bug-said");

    const lane = await startLane(run, coordinator, "user-reported", { bugFix: true });
    const started = await laneRun(server, run.id, lane.id);

    expect(lane.bugFix).toBe(true);
    expect((await laneOf(server, run.id, lane.id)).bugFix).toBe(true);
    expect(started.bugFix).toBe(true);
  });

  it("is not a bug fix for a card without the label, nor with no card", async () => {
    const server = await start();
    const { projectId } = await project(server, "bug-none");
    const { run, coordinator } = await createRun(server, projectId, "bug-none");
    const card = await addCard(server, projectId, "Cut dead code", ["cleanup"]);

    const withCard = await startLane(run, coordinator, "cleanup", { cardId: card.id });
    const withoutCard = await startLane(run, coordinator, "polish");

    for (const lane of [withCard, withoutCard]) {
      expect((await laneOf(server, run.id, lane.id)).bugFix).toBeUndefined();
      expect("bugFix" in (await laneRun(server, run.id, lane.id))).toBe(false);
    }
  });
});

describe("revising a lane (ADR 0158)", () => {
  const GREEN = { check: "pass", test: "pass" };
  const FINDING = { severity: "important", title: "Missing null check", file: "a.txt", line: 2 };
  const DONE = { summary: "Done" };
  const FIX = { summary: "Fixed" };
  const LAST_FIX = { ...FIX, responses: [{ finding: 1, status: "fixed" }] };
  /** The report of a bug fix's fix turn: one regression test with its proof, so the revise's gates check passes. */
  const FIX_PROVED = {
    summary: "Fixed",
    tests: [{ name: "day cycle", regression: true, proof: "proofs/day.md" }],
  };
  const LOOKS_FINE = { summary: "Looks fine", verdict: "approve", findings: [FINDING] };
  const APPROVE = { summary: "Good", verdict: "approve" };
  const REVISE = { summary: "Still wrong", verdict: "revise", findings: [FINDING] };
  /** Implement, then one review round, so the lane's first run leaves a review for the revise to show. */
  const REVIEWED = `id = "rv"\n\n[[stage]]\nname = "implement"\nrole = "worker"\n\n[[stage]]\nname = "review"\nrole = "reviewer"\nrounds = 1\npolish = false\n`;

  /** A lane whose first run passed, and a way to revise it that returns the revise's pipeline run. */
  async function passedLane(
    name: string,
    script: Record<string, unknown[]>,
    gates: Record<string, string> = GREEN,
    laneRequest: Partial<StartLaneRequest> = {},
  ) {
    const server = await start({ script });
    writeFileSync(join(server.paths.root, "pipelines", "rv.toml"), REVIEWED);
    const { projectId } = await project(server, name, gates);
    const { run, coordinator } = await createRun(server, projectId, name);
    const started = await startLane(run, coordinator, "feature", {
      pipeline: "rv",
      ...laneRequest,
    });
    const untilLane = (state: Lane["state"]) =>
      until(async () => (await laneOf(server, run.id, started.id)).state === state);
    await untilLane("passed");
    const lane = await laneOf(server, run.id, started.id);
    const pipelineRuns = async () =>
      (
        await json<{ runs: PipelineRun[] }>(
          await server.request("GET", `/api/pipelines/workspaces/${lane.workspaceId}/runs`),
        )
      ).runs;
    const [first] = (await pipelineRuns()) as [PipelineRun];
    const laneAgents = async () =>
      (
        await json<{ agents: { id: string; role: string }[] }>(
          await server.request("GET", `/api/agents?workspaceId=${lane.workspaceId}`),
        )
      ).agents;
    const ofRole = async (role: string) =>
      (await laneAgents()).filter((agent) => agent.role === role).map((agent) => agent.id);
    const writeFix = () =>
      artifacts.write(
        { scope: "workspace", id: run.workspaceId },
        "briefs/fix.md",
        "Fix the null check",
      );
    /** The revise's pipeline run, once its first stage step gives it a worker. The run row comes first. */
    const newRun = async () => {
      let revised: PipelineRun | undefined;
      await until(async () => {
        revised = (await pipelineRuns()).find((entry) => entry.id !== first.id);
        return revised?.workerAgentId !== undefined;
      });
      return revised as PipelineRun;
    };
    const revise = async (model?: string) => {
      await writeFix();
      await runs.reviseLane(coordinator, {
        laneId: lane.id,
        brief: "briefs/fix.md",
        ...(model === undefined ? {} : { model }),
      });
      return newRun();
    };
    const coordinatorSaid = async (text: string) =>
      // The fake Pi echoes each prompt, so only the user side counts.
      (await chat(server, run.coordinatorAgentId)).filter(
        (message) => message.startsWith("user:") && message.includes(text),
      );
    return {
      server,
      run,
      coordinator,
      lane,
      first,
      writeFix,
      newRun,
      revise,
      untilLane,
      ofRole,
      pipelineRuns,
      coordinatorSaid,
    };
  }

  it("gives the brief to the lane's own worker, with one new reviewer and no new worker", async () => {
    const { first, revise, untilLane, ofRole } = await passedLane("reuse", {
      worker: [DONE, FIX],
      reviewer: [LOOKS_FINE, APPROVE],
    });
    const reviewers = await ofRole("reviewer");

    const revised = await revise();
    await untilLane("passed");

    expect(revised.pipelineId).toBe("revise");
    expect(revised.workerAgentId).toBe(first.workerAgentId);
    expect(revised.turns[0]).toMatchObject({ kind: "task", agentId: first.workerAgentId });
    expect(await ofRole("worker")).toEqual([first.workerAgentId]);
    expect((await ofRole("reviewer")).length).toBe(reviewers.length + 1);
    expect(await ofRole("adversarial-reviewer")).toEqual([]);
  });

  // ADR 0206: a revise keeps the lane's flag, so the new run is a bug fix too.
  it("starts a bug-fix run for the revise of a bug-fix lane", async () => {
    const { server, run, lane, first, revise, untilLane } = await passedLane(
      "bugfix-revise",
      { worker: [DONE, FIX_PROVED], reviewer: [LOOKS_FINE, APPROVE] },
      GREEN,
      { bugFix: true },
    );
    await artifacts.write(
      { scope: "workspace", id: lane.workspaceId as string },
      "proofs/day.md",
      "FAIL: the day cycle stalls\n",
    );
    expect(first.bugFix).toBe(true);

    const revised = await revise();
    await untilLane("passed");

    expect(revised.pipelineId).toBe("revise");
    expect(revised.bugFix).toBe(true);
    expect((await laneOf(server, run.id, lane.id)).bugFix).toBe(true);
  });

  // ADR 0206: a revise starts with the earlier run's manifest, so a fix that only cleans up keeps the lane's
  // regression test and its proof, and the revise's gate still passes.
  it("keeps the first run's regression tests for a revise that reports none", async () => {
    const { lane, first, revise, untilLane, pipelineRuns } = await passedLane(
      "keeptests",
      { worker: [FIX_PROVED, FIX], reviewer: [LOOKS_FINE, APPROVE] },
      GREEN,
      { bugFix: true },
    );
    await artifacts.write(
      { scope: "workspace", id: lane.workspaceId as string },
      "proofs/day.md",
      "FAIL: the day cycle stalls\n",
    );
    expect(first.tests).toEqual([{ name: "day cycle", regression: true, proof: "proofs/day.md" }]);

    const revised = await revise();
    expect(revised.tests).toEqual(first.tests);

    await untilLane("passed");
    const done = (await pipelineRuns()).find((entry) => entry.id === revised.id) as PipelineRun;
    expect(done).toMatchObject({ state: "passed", tests: first.tests });
  });

  it("shows the reviewer the previous findings and the fix diff", async () => {
    const { server, revise, untilLane, pipelineRuns } = await passedLane("findings", {
      worker: [DONE, FIX],
      reviewer: [LOOKS_FINE, APPROVE],
    });

    const revised = await revise();
    await untilLane("passed");

    const done = (await pipelineRuns()).find((entry) => entry.id === revised.id) as PipelineRun;
    const prompt = (await chat(server, (done.turns[1] as { agentId: string }).agentId))[0];
    expect(prompt).toContain("1. [important] Missing null check (a.txt:2)");
    expect(prompt).toContain(`pipelines/${revised.id}/review-1-fix.diff`);
  });

  it("passes the lane after an approve and green gates, and tells the coordinator", async () => {
    const { revise, untilLane, coordinatorSaid } = await passedLane("approve", {
      worker: [DONE, FIX],
      reviewer: [LOOKS_FINE, APPROVE],
    });

    await revise();
    await untilLane("passed");

    await until(async () => (await coordinatorSaid("passed its pipeline")).length === 2);
    expect(await coordinatorSaid("worker chat is gone")).toEqual([]);
  });

  it("makes one last fix after a REVISE, with no second reviewer and no approval", async () => {
    const { server, first, revise, untilLane, ofRole } = await passedLane("lastfix", {
      worker: [DONE, FIX, LAST_FIX],
      reviewer: [LOOKS_FINE, REVISE],
    });
    const reviewers = await ofRole("reviewer");

    await revise();
    await untilLane("passed");

    expect((await ofRole("reviewer")).length).toBe(reviewers.length + 1);
    expect(await ofRole("worker")).toEqual([first.workerAgentId]);
    expect(await openApprovals(server)).toEqual([]);
  });

  it("fails the lane on a red gate and tells the coordinator", async () => {
    const { revise, untilLane, coordinatorSaid } = await passedLane(
      "redgate",
      // The red gate gets one fix (ADR 0178 rule 8); the final gate run is still red.
      { worker: [DONE, FIX, FIX], reviewer: [LOOKS_FINE, APPROVE] },
      { check: "pass", test: "fail" },
    );

    await revise();
    await untilLane("failed");

    await until(async () => (await coordinatorSaid("failed its pipeline")).length === 1);
  });

  it("runs the lane's own pipeline with a new worker when its worker chat is closed", async () => {
    const { server, run, lane, first, revise, untilLane } = await passedLane("closed", {
      worker: [DONE, DONE],
      reviewer: [LOOKS_FINE, APPROVE],
    });
    // A chat that is still working refuses the close with 409.
    await until(
      async () =>
        (await server.request("POST", `/api/agents/${first.workerAgentId}/close`)).status === 200,
    );

    const revised = await revise();
    await untilLane("passed");

    expect(revised.pipelineId).toBe("rv");
    expect(revised.workerAgentId).toBeDefined();
    expect(revised.workerAgentId).not.toBe(first.workerAgentId);
    const gone = await deliveredWith(server, run.coordinatorAgentId, "worker chat is gone");
    expect(gone).toContain(`Lane "feature" (${lane.id})`);
    expect(gone).toContain('"rv"');
  });

  // ADR 0206: the re-run on a new worker keeps the earlier tests too, not only the reuse revise.
  it("keeps the earlier regression tests for a new worker of a bug-fix lane", async () => {
    const { server, lane, first, revise, untilLane } = await passedLane(
      "closed-keeptests",
      { worker: [FIX_PROVED, FIX], reviewer: [LOOKS_FINE, APPROVE] },
      GREEN,
      { bugFix: true },
    );
    await artifacts.write(
      { scope: "workspace", id: lane.workspaceId as string },
      "proofs/day.md",
      "FAIL: the day cycle stalls\n",
    );
    await until(
      async () =>
        (await server.request("POST", `/api/agents/${first.workerAgentId}/close`)).status === 200,
    );

    const revised = await revise();
    await untilLane("passed");

    expect(revised.pipelineId).toBe("rv");
    expect(revised.workerAgentId).not.toBe(first.workerAgentId);
    expect(revised.tests).toEqual(first.tests);
  });

  describe("cutting a passed lane", () => {
    const CUT_ANSWERS = {
      summary: "Cut",
      responses: [
        { finding: 1, status: "fixed" },
        { finding: 2, status: "declined", reason: "the test guards the null check" },
      ],
    };

    it("gives the cuts to the lane's own worker with no review, runs the gates, and the lane merges after", async () => {
      const { server, run, coordinator, lane, first, newRun, untilLane, ofRole, coordinatorSaid } =
        await passedLane("cut", { worker: [DONE, CUT_ANSWERS], reviewer: [LOOKS_FINE] });
      const reviewers = await ofRole("reviewer");
      const gatesBefore = counterLines().length;

      const cutting = await runs.cutLane(coordinator, {
        laneId: lane.id,
        cuts: ["a.txt: drop the restating comment", "b.test.ts: remove the getter test"],
      });
      const cut = await newRun();
      await untilLane("passed");

      expect(cutting.state).toBe("running");
      expect(counterLines().slice(gatesBefore)).toEqual(["check", "test"]);
      expect(cut).toMatchObject({ pipelineId: "cut", workerAgentId: first.workerAgentId });
      expect(cut.turns[0]).toMatchObject({ kind: "task", agentId: first.workerAgentId });
      expect(await ofRole("worker")).toEqual([first.workerAgentId]);
      expect(await ofRole("reviewer")).toEqual(reviewers);
      expect((await laneOf(server, run.id, lane.id)).pipelineRunId).toBe(cut.id);
      await until(async () => (await coordinatorSaid("passed its pipeline")).length === 2);
      const message = (await coordinatorSaid("Cuts:")).join("\n");
      expect(message).toContain("- 1. a.txt: drop the restating comment. Done");
      expect(message).toContain(
        "- 2. b.test.ts: remove the getter test. Declined: the test guards the null check",
      );

      const workspace = await workspaceOf(server, lane.workspaceId as string);
      writeFileSync(join(workspace.path, "feature.txt"), "lane change\n");
      git(workspace.path, "add", ".");
      git(workspace.path, "commit", "-q", "-m", "change feature.txt");
      await runs.mergeLane(coordinator, { laneId: lane.id });
      await untilLane("merged");
    });

    it("fails the lane on a red gate after the cut, with no fix turn, so it cannot merge", async () => {
      const { coordinator, lane, newRun, untilLane, pipelineRuns } = await passedLane(
        "cut-red",
        {
          worker: [DONE, { summary: "Cut", responses: [{ finding: 1, status: "fixed" }] }],
          reviewer: [LOOKS_FINE],
        },
        { check: "pass", test: "fail" },
      );
      const gatesBefore = counterLines().length;

      await runs.cutLane(coordinator, { laneId: lane.id, cuts: ["a.txt: drop the comment"] });
      const started = await newRun();
      await untilLane("failed");
      const cut = (await pipelineRuns()).find((entry) => entry.id === started.id) as PipelineRun;

      expect(cut.state).toBe("failed");
      expect(counterLines().slice(gatesBefore)).toEqual(["check", "test"]);
      expect(cut.turns.map((turn) => turn.kind)).toEqual(["task"]);
      await expect(runs.mergeLane(coordinator, { laneId: lane.id })).rejects.toMatchObject({
        status: 409,
        code: "lane_not_mergeable",
      });
    });

    // The head read is held so that the revise is queued before the cut run exists; the cut then loses its
    // compare-and-set and is stopped, and that stop must not fail the revise.
    it("leaves a revise that won the race alone when its own cut run is stopped", async () => {
      const { run, coordinator, lane, writeFix, untilLane, coordinatorSaid } = await passedLane(
        "cut-race",
        { worker: [DONE, FIX, FIX], reviewer: [LOOKS_FINE, APPROVE] },
      );
      await until(async () => (await coordinatorSaid("passed its pipeline")).length === 1);
      await writeFix();
      const changes = projects.vcsFor(await projects.get(run.projectId)).changes;
      const head = changes?.head;
      if (!changes || !head) throw new Error("the project's VCS reads no head");
      const held: (() => void)[] = [];
      const hold = async (...args: Parameters<typeof head>) => {
        await new Promise<void>((release) => held.push(release));
        return head(...args);
      };
      const spy = vi
        .spyOn(changes, "head")
        .mockImplementationOnce(hold)
        .mockImplementationOnce(hold);

      const cutting = runs.cutLane(coordinator, {
        laneId: lane.id,
        cuts: ["a.txt: drop the comment"],
      });
      const refused = expect(cutting).rejects.toMatchObject({
        status: 409,
        code: "lane_not_passed",
      });
      await until(async () => held.length === 1);
      await runs.reviseLane(coordinator, { laneId: lane.id, brief: "briefs/fix.md" });
      await until(async () => held.length === 2);
      held[0]?.();
      await refused;
      held[1]?.();
      await untilLane("passed");

      expect(spy).toHaveBeenCalled();
    });

    it("refuses a lane that is not passed and leaves it as it was", async () => {
      const server = await start();
      const { projectId } = await project(server, "cut-running", GREEN);
      const { run, coordinator } = await createRun(server, projectId, "cut-running");
      const lane = await startLane(run, coordinator, "busy");
      await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");

      await expect(
        runs.cutLane(coordinator, { laneId: lane.id, cuts: ["a.txt: drop the comment"] }),
      ).rejects.toMatchObject({ status: 409, code: "lane_not_passed" });

      expect((await laneOf(server, run.id, lane.id)).state).toBe("running");
    });
  });

  describe("on a new model (ADR 0182)", () => {
    /** The value after --model in an agent's first launch. */
    const launchedModel = async (agentId: string) => {
      await until(() => launchOf(agentId) !== undefined);
      const argv = launchOf(agentId)?.argv ?? [];
      return argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : undefined;
    };

    it("runs the lane's own pipeline with a new worker on that model, in the same workspace", async () => {
      const { server, run, lane, first, revise, untilLane, coordinatorSaid } = await passedLane(
        "move",
        { worker: [DONE, DONE], reviewer: [LOOKS_FINE, APPROVE] },
      );

      const revised = await revise("fake/weak");
      await untilLane("passed");

      expect(revised.pipelineId).toBe("rv");
      expect(revised.workerAgentId).not.toBe(first.workerAgentId);
      expect(await launchedModel(revised.workerAgentId as string)).toBe("weak");
      expect(await laneOf(server, run.id, lane.id)).toMatchObject({
        workspaceId: lane.workspaceId,
        model: "fake/weak",
      });
      const moved = await deliveredWith(server, run.coordinatorAgentId, "fake/weak");
      expect(moved).toContain(`Lane "feature" (${lane.id})`);
      expect(moved).toContain('"rv"');
      expect(await coordinatorSaid("worker chat is gone")).toEqual([]);
    });

    it("refuses a model Pi cannot run with 400, names it, and leaves the lane alone", async () => {
      const { server, run, coordinator, lane, writeFix, pipelineRuns } = await passedLane(
        "unknown",
        { worker: [DONE], reviewer: [LOOKS_FINE] },
      );
      await writeFix();

      const refused = await asAgent(server, coordinator.agentId, run.workspaceId)(
        "POST",
        "lanes/revise",
        { laneId: lane.id, brief: "briefs/fix.md", model: "other/none" },
      );

      expect(refused.status).toBe(400);
      const { error } = (await refused.json()) as { error: { code: string; message: string } };
      expect(error.code).toBe("unknown_model");
      expect(error.message).toContain("other/none");
      expect((await laneOf(server, run.id, lane.id)).state).toBe("passed");
      expect((await pipelineRuns()).length).toBe(1);
    });

    it("files a lane-model approval for a model above the worker tier and waits; approve runs it", async () => {
      const { server, run, coordinator, lane, writeFix, newRun, untilLane, pipelineRuns } =
        await passedLane("tier", { worker: [DONE, DONE], reviewer: [LOOKS_FINE, APPROVE] });
      await writeFix();

      const sent = await runs.reviseLane(coordinator, {
        laneId: lane.id,
        brief: "briefs/fix.md",
        model: "fake/strong",
      });

      expect(sent.state).toBe("approval");
      const [approval] = await openApprovals(server);
      expect(approval).toMatchObject({ kind: "lane-model", subject: { laneId: lane.id } });
      expect(approval?.reason).toContain("fake/strong is tier heavy");
      expect((await pipelineRuns()).length).toBe(1);

      await json(
        await server.request("POST", `/api/attention/approvals/${approval?.id}/approve`, {}),
      );

      const revised = await newRun();
      await untilLane("passed");
      expect(revised.pipelineId).toBe("rv");
      expect(await launchedModel(revised.workerAgentId as string)).toBe("strong");
      expect(await laneOf(server, run.id, lane.id)).toMatchObject({
        workspaceId: lane.workspaceId,
        model: "fake/strong",
      });
    });

    it("fails the lane on a declined model, keeps its model, and tells the coordinator", async () => {
      const { server, run, coordinator, lane, writeFix, pipelineRuns } = await passedLane(
        "declined",
        { worker: [DONE], reviewer: [LOOKS_FINE] },
      );
      await writeFix();
      await runs.reviseLane(coordinator, {
        laneId: lane.id,
        brief: "briefs/fix.md",
        model: "fake/strong",
      });
      const [approval] = await openApprovals(server);

      await json(
        await server.request("POST", `/api/attention/approvals/${approval?.id}/decline`, {}),
      );

      const after = await laneOf(server, run.id, lane.id);
      expect(after.state).toBe("failed");
      expect(after.model).toBeUndefined();
      expect(after.message).toContain("fake/strong");
      const told = await deliveredWith(server, run.coordinatorAgentId, "failed its pipeline");
      expect(told).toContain("fake/strong");
      expect((await pipelineRuns()).length).toBe(1);
    });
  });
});
