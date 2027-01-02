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
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { actionsModule } from "@pi-spore/mod-actions/server";
import {
  type Agents,
  AgentsKey,
  type AgentsModuleOptions,
  createAgentsModule,
} from "@pi-spore/mod-agents/server";
import { artifactsModule } from "@pi-spore/mod-artifacts/server";
import { attentionModule } from "@pi-spore/mod-attention/server";
import { createGithubPrModule } from "@pi-spore/mod-github-pr/server";
import { kanbanModule } from "@pi-spore/mod-kanban/server";
import { memoryModule } from "@pi-spore/mod-memory/server";
import {
  createPipelinesModule,
  type Pipelines,
  PipelinesKey,
} from "@pi-spore/mod-pipelines/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { runsModule } from "@pi-spore/mod-runs/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import type { ServerModule } from "@pi-spore/module-api";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import type {
  ActionRun,
  Agent,
  Approval,
  Card,
  PipelineRun,
  Run,
  Workspace,
} from "@pi-spore/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { config, DONE, scriptEnv, TIERS, untilEnded, writeTiers } from "./pipelines-testing.js";
import { bridgeModule } from "./server.js";
import { chat, json, until } from "./testing.js";

const FAKE_PI = fileURLToPath(new URL("../../agents/test-fixtures/fake-pi.mjs", import.meta.url));
const FAKE_GH = fileURLToPath(
  new URL("../../github-pr/test-fixtures/fake-gh.mjs", import.meta.url),
);
const SPORE_BRIDGE_EXT = fileURLToPath(
  new URL("../../../pi-extensions/spore-bridge/src/index.ts", import.meta.url),
);

interface LaunchRecord {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  pid: number;
}

interface QuestionRecord {
  argv: string[];
  env: string[];
  privateHome: boolean;
  cwd: string;
  text: string;
}

let scratch: string;
let servers: { server: TestServer; agents: ReturnType<typeof createAgentsModule> }[];
let agentsApi: Agents;
let pipelinesApi: Pipelines;

const probe: ServerModule = {
  id: "parity-probe",
  requires: ["agents", "pipelines"],
  core: false,
  setup(host) {
    agentsApi = host.use(AgentsKey);
    pipelinesApi = host.use(PipelinesKey);
  },
};

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-parity-")));
  servers = [];
});

afterEach(async () => {
  while (servers.length) {
    const entry = servers.pop();
    if (!entry) continue;
    entry.server.services.jobs.stop();
    await entry.agents.manager().stopAll();
    entry.server.close();
  }
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

const ghStatePath = () => join(scratch, "gh.json");
const launchLogPath = () => join(scratch, "launches.jsonl");
const questionLogPath = () => join(scratch, "questions.jsonl");

const ghCalls = () =>
  (JSON.parse(readFileSync(ghStatePath(), "utf8")) as { calls?: string[][] }).calls ?? [];

const readLaunches = (): LaunchRecord[] =>
  existsSync(launchLogPath())
    ? readFileSync(launchLogPath(), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as LaunchRecord)
    : [];

const flagValues = (argv: readonly string[], flag: string): string[] =>
  argv.flatMap((value, index) => (argv[index - 1] === flag ? [value] : []));

const bearerHeaders = (token: string, extra: Record<string, string> = {}) => ({
  "x-pi-spore-token": "",
  authorization: `Bearer ${token}`,
  ...extra,
});

function envOf(launch: LaunchRecord, key: string): string {
  const value = launch.env[key];
  if (!value) throw new Error(`Missing ${key} in launch record`);
  return value;
}

function makePackage(root: string, name: string): string {
  const dir = join(root, "packages", name);
  mkdirSync(join(dir, "skills", `${name}-skill`), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name, pi: { extensions: ["./ext.ts"], skills: ["./skills"] } }),
  );
  writeFileSync(join(dir, "ext.ts"), "export default function () {}\n");
  writeFileSync(
    join(dir, "skills", `${name}-skill`, "SKILL.md"),
    `---\nname: ${name}-skill\ndescription: Test skill.\n---\nBody\n`,
  );
  return dir;
}

function initGitRepo(name: string, configToml?: string): { repo: string; origin: string } {
  const repo = join(scratch, name);
  const origin = join(scratch, `${name}-origin.git`);
  git(scratch, "init", "-q", "--bare", origin);
  git(scratch, "init", "-q", "-b", "main", repo);
  if (configToml !== undefined) {
    mkdirSync(join(repo, ".pi-spore"), { recursive: true });
    writeFileSync(join(repo, ".pi-spore", "config.toml"), configToml);
  }
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  return { repo, origin };
}

async function startServer(
  options: {
    agentDir?: string;
    excludeExtensions?: readonly string[];
    useRealResources?: boolean;
    piArgs?: readonly string[];
    roleDefaults?: AgentsModuleOptions["roleDefaults"];
    script?: Record<string, unknown[]>;
  } = {},
) {
  if (!existsSync(ghStatePath())) writeFileSync(ghStatePath(), JSON.stringify({ prs: [] }));
  const agents = createAgentsModule({
    pi: { command: process.execPath, args: [FAKE_PI, ...(options.piArgs ?? [])] },
    ...(options.agentDir ? { agentDir: options.agentDir } : {}),
    ...(options.excludeExtensions ? { excludeExtensions: options.excludeExtensions } : {}),
    ...(options.useRealResources ? {} : { resourceArgs: async () => ["--no-extensions"] }),
    ...(options.roleDefaults ? { roleDefaults: options.roleDefaults } : {}),
    baseEnv: {
      PATH: process.env.PATH,
      FAKE_PI_MODELS: "fake/mid,claude-bridge/claude-opus-5-5",
      ...(options.script ? scriptEnv(options.script, scratch) : {}),
      FAKE_PI_RECORD: launchLogPath(),
    },
    idleStopMs: 60_000,
    startTimeoutMs: 5_000,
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
      kanbanModule,
      artifactsModule,
      createGithubPrModule({
        gh: { command: process.execPath, args: [FAKE_GH, ghStatePath()] },
      }),
      createPipelinesModule(async () => undefined),
      runsModule,
      memoryModule,
      bridgeModule,
      probe,
    ],
    { listen: true },
  );
  servers.push({ server, agents });
  return server;
}

async function promptAndWait(server: TestServer, agentId: string, message: string): Promise<void> {
  await json(await server.request("POST", `/api/agents/${agentId}/prompt`, { message }));
  await until(async () =>
    (await chat(server, agentId)).some((line) => line.startsWith(`assistant: echo: ${message}`)),
  );
}

describe("Project Agent Pi parity and role boundaries", () => {
  it("launches the Project Agent with full Pi parity, user exclusions, cross-repo access, and read-only API boundaries", {
    timeout: 15_000,
  }, async () => {
    const agentDir = join(scratch, "agent-dir");
    mkdirSync(join(agentDir, "extensions"), { recursive: true });
    const userExt = join(agentDir, "extensions", "mine.ts");
    writeFileSync(userExt, "export default function () {}\n");
    const toolsPkg = makePackage(scratch, "tools");
    const excludedPkg = makePackage(scratch, "lens");
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ packages: [toolsPkg, excludedPkg], extensions: ["-builtin:mcp"] }),
    );

    const { repo: repoB } = initGitRepo("repo-b");
    writeFileSync(join(repoB, "input.txt"), "from-repo-b\n");
    writeFileSync(join(repoB, "notes.txt"), "before\n");

    const script = [
      "const fs = require('node:fs');",
      `const data = fs.readFileSync(${JSON.stringify(join(repoB, "input.txt"))}, 'utf8');`,
      `fs.writeFileSync(${JSON.stringify(join(repoB, "output.txt"))}, data);`,
      `fs.appendFileSync(${JSON.stringify(join(repoB, "notes.txt"))}, 'edited\\n');`,
    ].join(" ");
    const configToml = `[actions.sync_b]\nrun = ${JSON.stringify([process.execPath, "-e", script])}\n`;
    const { repo: repoA } = initGitRepo("repo-a", configToml);

    const server = await startServer({
      agentDir,
      excludeExtensions: [excludedPkg],
      useRealResources: true,
    });

    const { project: projectA } = await json<{ project: { id: string } }>(
      await server.request("POST", "/api/projects", { path: repoA }),
      201,
    );
    await json(await server.request("POST", "/api/projects", { path: repoB }), 201);

    const { workspace: workWs } = await json<{ workspace: Workspace }>(
      await server.request("POST", "/api/workspaces", {
        projectId: projectA.id,
        name: "feature-a",
        isolation: "new",
      }),
      201,
    );
    const { card } = await json<{ card: Card }>(
      await server.request("POST", "/api/kanban/cards", {
        projectId: projectA.id,
        title: "Cross-repo task",
      }),
      201,
    );
    const { workspace: plannerWs } = await json<{ workspace: Workspace }>(
      await server.request("POST", "/api/workspaces/planner", { projectId: projectA.id }),
    );
    const { agent: planner } = await json<{ agent: Agent }>(
      await server.request("POST", "/api/agents", { workspaceId: plannerWs.id }),
      201,
    );

    await promptAndWait(server, planner.id, "parity check");

    const launch = readLaunches().find((entry) => entry.env.PI_SPORE_AGENT_ID === planner.id);
    expect(launch).toBeDefined();
    const plannerLaunch = launch as LaunchRecord;
    expect(plannerLaunch.cwd).toBe(repoA);
    expect(plannerLaunch.env.PI_SPORE_CHAT_KIND).toBe("planner");
    expect(plannerLaunch.argv).not.toContain("--tools");
    expect(flagValues(plannerLaunch.argv, "--exclude-tools")).toEqual(["subagents_enable"]);
    const loadedExtensions = flagValues(plannerLaunch.argv, "-e");
    const loadedSkills = flagValues(plannerLaunch.argv, "--skill");
    expect(loadedExtensions).toEqual(expect.arrayContaining([userExt, join(toolsPkg, "ext.ts")]));
    expect(loadedExtensions.some((path) => path.includes("spore-bridge"))).toBe(true);
    expect(loadedExtensions).not.toContain("builtin:mcp");
    expect(loadedExtensions.some((path) => path.startsWith(excludedPkg))).toBe(false);
    expect(loadedSkills.some((path) => path.startsWith(join(toolsPkg, "skills")))).toBe(true);
    expect(loadedSkills.some((path) => path.startsWith(excludedPkg))).toBe(false);

    const plannerToken = envOf(plannerLaunch, "PI_SPORE_TOKEN");

    // Cross-repo read, edit, write, and command execution via the Project Agent's real token.
    const { run } = await json<{ run: ActionRun }>(
      await server.request(
        "POST",
        "/api/bridge/runs",
        { action: "sync_b" },
        bearerHeaders(plannerToken),
      ),
      201,
    );
    const finished = await json<{ run: ActionRun }>(
      await server.request(
        "GET",
        `/api/bridge/runs/${run.id}?wait=5000`,
        undefined,
        bearerHeaders(plannerToken),
      ),
    );
    expect(finished.run.status).toBe("succeeded");
    expect(readFileSync(join(repoB, "output.txt"), "utf8")).toBe("from-repo-b\n");
    expect(readFileSync(join(repoB, "notes.txt"), "utf8")).toBe("before\nedited\n");
    await json(
      await server.request(
        "POST",
        "/api/bridge/artifacts",
        { scope: "project", path: "notes/cross-repo.md", content: "Synced repo B" },
        bearerHeaders(plannerToken),
      ),
    );

    // File a real approval so we can verify the Project Agent token cannot approve it.
    const { approval } = await json<{ approval: Approval }>(
      await server.request(
        "POST",
        `/api/bridge/cards/${card.id}/start`,
        { target: { kind: "new", isolation: "new" }, reason: "Needs user decision" },
        bearerHeaders(plannerToken),
      ),
      201,
    );

    for (const path of [
      "/api/projects",
      "/api/workspaces",
      "/api/jobs",
      "/api/attention/inbox",
      `/api/pipelines/workspaces/${workWs.id}/runs`,
    ]) {
      const response = await server.request("GET", path, undefined, bearerHeaders(plannerToken));
      expect(response.status).toBe(200);
    }

    for (const [method, path, body] of [
      ["POST", `/api/attention/approvals/${approval.id}/approve`, {}],
      ["POST", `/api/github-pr/workspaces/${workWs.id}/merge`, {}],
      ["POST", `/api/kanban/cards/${card.id}/start`, { isolation: "new" }],
      ["DELETE", `/api/projects/${projectA.id}`, undefined],
    ] as const) {
      const response = await server.request(method, path, body, bearerHeaders(plannerToken));
      expect(response.status).toBe(401);
    }
  });

  it("keeps side chats, stage reviewers, run coordinators, and ordinary orchestrators strictly scoped", {
    timeout: 15_000,
  }, async () => {
    const { repo } = initGitRepo(
      "scoped",
      config({ check: "pass", test: "pass" }, join(scratch, "c")),
    );
    const server = await startServer({
      roleDefaults: async (role) =>
        role.endsWith("reviewer") ? { provider: "fake", modelId: "strong" } : {},
      script: { worker: [DONE], reviewer: ["hang"] },
    });
    writeTiers(server.paths.root, { ...TIERS, "fake/fake-1": "medium" });

    const { project } = await json<{ project: { id: string } }>(
      await server.request("POST", "/api/projects", { path: repo }),
      201,
    );
    const { workspace: workWs } = await json<{ workspace: Workspace }>(
      await server.request("POST", "/api/workspaces", {
        projectId: project.id,
        name: "work",
        isolation: "new",
      }),
      201,
    );
    const { card } = await json<{ card: Card }>(
      await server.request("POST", "/api/kanban/cards", {
        projectId: project.id,
        title: "Scoped check",
      }),
      201,
    );

    // Ordinary orchestrator: workspace tools, bridge writes allowed, non-bridge GET rejected.
    const { agent: orchestrator } = await json<{ agent: Agent }>(
      await server.request("POST", "/api/agents", { workspaceId: workWs.id }),
      201,
    );
    await promptAndWait(server, orchestrator.id, "orchestrator check");
    const orchLaunch = readLaunches().find(
      (entry) => entry.env.PI_SPORE_AGENT_ID === orchestrator.id,
    ) as LaunchRecord;
    const orchToken = envOf(orchLaunch, "PI_SPORE_TOKEN");
    expect(orchLaunch.env.PI_SPORE_CHAT_KIND).toBe("worker");
    expect(orchLaunch.argv).not.toContain("--tools");
    expect(flagValues(orchLaunch.argv, "--exclude-tools")).toEqual(["subagents_enable"]);
    expect(
      (await server.request("GET", "/api/projects", undefined, bearerHeaders(orchToken))).status,
    ).toBe(401);
    await json(
      await server.request(
        "POST",
        "/api/bridge/artifacts",
        { scope: "workspace", path: "briefs/slice.md", content: "Build it." },
        bearerHeaders(orchToken),
      ),
    );

    // Side chat: allowlisted read-only tools, MCP excluded, bridge mutations 403, API GET 401.
    const { agent: side } = await json<{ agent: Agent }>(
      await server.request("POST", "/api/agents/chats", {
        workspaceId: workWs.id,
        kind: "side",
      }),
      201,
    );
    await promptAndWait(server, side.id, "side check");
    const sideLaunch = readLaunches().find(
      (entry) => entry.env.PI_SPORE_AGENT_ID === side.id,
    ) as LaunchRecord;
    const sideToken = envOf(sideLaunch, "PI_SPORE_TOKEN");
    expect(sideLaunch.env.PI_SPORE_CHAT_KIND).toBe("side");
    expect(flagValues(sideLaunch.argv, "--tools")).toEqual([
      "read,grep,find,ls,request_human_input,artifacts_list,artifacts_read",
    ]);
    expect(flagValues(sideLaunch.argv, "--exclude-tools")).toContain("mcp__*");
    expect(
      (
        await server.request(
          "POST",
          "/api/bridge/artifacts",
          { scope: "workspace", path: "denied.md", content: "no" },
          bearerHeaders(sideToken),
        )
      ).status,
    ).toBe(403);
    expect(
      (await server.request("GET", "/api/projects", undefined, bearerHeaders(sideToken))).status,
    ).toBe(401);

    // Stage reviewer: held live so we verify both its launch flags and live token boundaries.
    const { run: pipelineRun } = await json<{ run: PipelineRun }>(
      await server.request(
        "POST",
        "/api/bridge/pipelines",
        { brief: "briefs/slice.md", pipeline: "light" },
        bearerHeaders(orchToken),
      ),
      201,
    );
    await until(() =>
      readLaunches().some(
        (entry) =>
          entry.env.PI_SPORE_CHAT_KIND === "stage" && entry.env.PI_SPORE_STAGE_ROLE === "reviewer",
      ),
    );
    const reviewerLaunch = readLaunches().find(
      (entry) =>
        entry.env.PI_SPORE_CHAT_KIND === "stage" && entry.env.PI_SPORE_STAGE_ROLE === "reviewer",
    ) as LaunchRecord;
    const reviewerToken = envOf(reviewerLaunch, "PI_SPORE_TOKEN");
    expect(flagValues(reviewerLaunch.argv, "--tools")).toEqual([
      "read,grep,find,ls,artifacts_list,artifacts_read,report,ask_coordinator,ask_orchestrator",
    ]);
    expect(flagValues(reviewerLaunch.argv, "--exclude-tools")).toContain("mcp__*");
    expect(
      (await server.request("GET", "/api/projects", undefined, bearerHeaders(reviewerToken)))
        .status,
    ).toBe(401);
    expect(
      (
        await server.request(
          "POST",
          "/api/bridge/artifacts",
          { scope: "workspace", path: "reviewer-write.md", content: "no" },
          bearerHeaders(reviewerToken),
        )
      ).status,
    ).toBe(403);
    const reviewerTurn = pipelinesApi
      .get(pipelineRun.id)
      .turns.find((turn) => turn.agentId === reviewerLaunch.env.PI_SPORE_AGENT_ID);
    expect(reviewerTurn).toBeDefined();
    await json(
      await server.request(
        "POST",
        "/api/bridge/reports",
        { turn: reviewerTurn?.id, summary: "Looks good", verdict: "approve" },
        bearerHeaders(reviewerToken),
      ),
    );
    expect((await untilEnded(server, pipelineRun.id)).state).toBe("passed");

    // Run coordinator: allowlisted coordinator tools, MCP excluded, API GET 401, card start 403.
    const { run: multiRun } = await json<{ run: Run }>(
      await server.request("POST", "/api/runs", { projectId: project.id, name: "batch" }),
      201,
    );
    await promptAndWait(server, multiRun.coordinatorAgentId, "coordinator check");
    const coordLaunch = readLaunches().find(
      (entry) => entry.env.PI_SPORE_AGENT_ID === multiRun.coordinatorAgentId,
    ) as LaunchRecord;
    const coordToken = envOf(coordLaunch, "PI_SPORE_TOKEN");
    const coordTools = flagValues(coordLaunch.argv, "--tools")[0] ?? "";
    expect(coordTools.split(",")).toContain("start_lane");
    expect(coordTools.split(",")).not.toContain("bash");
    expect(flagValues(coordLaunch.argv, "--exclude-tools")).toContain("mcp__*");
    expect(
      (await server.request("GET", "/api/projects", undefined, bearerHeaders(coordToken))).status,
    ).toBe(401);
    expect(
      (
        await server.request(
          "POST",
          `/api/bridge/cards/${card.id}/start`,
          { target: { kind: "new", isolation: "new" }, reason: "Not allowed" },
          bearerHeaders(coordToken),
        )
      ).status,
    ).toBe(403);
  });

  it("isolates external assistant project questions with zero tools, private home, and no server token", async () => {
    const agentDir = join(scratch, "isolated-agent-dir");
    mkdirSync(agentDir, { recursive: true });
    await startServer({
      agentDir,
      piArgs: ["--record-question", questionLogPath()],
      roleDefaults: async () => ({ provider: "fake", modelId: "mid" }),
    });

    const answer = await agentsApi.answerProjectQuestion(
      async () => {},
      async (ask) => ask("Which branch is active?"),
    );
    expect(JSON.parse(answer)).toEqual({ status: "answered", text: "Use the release branch." });

    const lines = readFileSync(questionLogPath(), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as QuestionRecord);
    expect(lines).toHaveLength(1);
    const recorded = lines[0] as QuestionRecord;
    expect(recorded.privateHome).toBe(true);
    expect(recorded.argv).toEqual(
      expect.arrayContaining([
        "--offline",
        "--no-approve",
        "--no-session",
        "--no-tools",
        "--exclude-tools",
        "*",
        "--no-mcp",
        "--no-extensions",
        "--no-context-files",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
      ]),
    );
    expect(recorded.env).not.toContain("PI_SPORE_TOKEN");
    expect(recorded.env).not.toContain("PI_SPORE_URL");
  });

  it("preserves card-start approval, planner pipeline refusal, ordinary workspace inquiries, and PR approval", {
    timeout: 15_000,
  }, async () => {
    const { repo, origin } = initGitRepo("workbench");
    const server = await startServer();

    const { project } = await json<{ project: { id: string } }>(
      await server.request("POST", "/api/projects", { path: repo }),
      201,
    );
    const { workspace: plannerWs } = await json<{ workspace: Workspace }>(
      await server.request("POST", "/api/workspaces/planner", { projectId: project.id }),
    );
    const { agent: planner } = await json<{ agent: Agent }>(
      await server.request("POST", "/api/agents", { workspaceId: plannerWs.id }),
      201,
    );
    await promptAndWait(server, planner.id, "ready");
    const plannerLaunch = readLaunches().find(
      (entry) => entry.env.PI_SPORE_AGENT_ID === planner.id,
    ) as LaunchRecord;
    const plannerToken = envOf(plannerLaunch, "PI_SPORE_TOKEN");
    const plannerEvidence = envOf(plannerLaunch, "PI_SPORE_EVIDENCE_KEY");

    // Pipelines remain refused on the planner workspace via both bridge and user API.
    await json(
      await server.request(
        "POST",
        "/api/bridge/artifacts",
        { scope: "workspace", path: "briefs/plan.md", content: "Plan slice" },
        bearerHeaders(plannerToken),
      ),
    );
    expect(
      await json(
        await server.request(
          "POST",
          "/api/bridge/pipelines",
          { brief: "briefs/plan.md" },
          bearerHeaders(plannerToken),
        ),
        403,
      ),
    ).toMatchObject({ error: { code: "planner_workspace" } });
    expect(
      await json(
        await server.request("POST", `/api/pipelines/workspaces/${plannerWs.id}/runs`, {
          pipeline: "light",
          brief: "Plan slice",
        }),
        409,
      ),
    ).toMatchObject({ error: { code: "planner_workspace" } });

    // Card start requires Home approval before creating an isolated workspace.
    const { card } = await json<{ card: Card }>(
      await server.request("POST", "/api/kanban/cards", {
        projectId: project.id,
        title: "Add widget",
        body: "Implement the widget.",
      }),
      201,
    );
    const { approval: startApproval } = await json<{ approval: Approval }>(
      await server.request(
        "POST",
        `/api/bridge/cards/${card.id}/start`,
        { target: { kind: "new", isolation: "new" }, reason: "Ready to build" },
        bearerHeaders(plannerToken),
      ),
      201,
    );
    expect(startApproval).toMatchObject({ kind: "card-start", state: "open" });
    const beforeWorkspaces = await json<{ workspaces: Workspace[] }>(
      await server.request("GET", `/api/workspaces?projectId=${project.id}`),
    );
    expect(beforeWorkspaces.workspaces.filter((ws) => !ws.planner)).toHaveLength(0);

    await json(
      await server.request("POST", `/api/attention/approvals/${startApproval.id}/approve`, {}),
    );
    const afterWorkspaces = await json<{ workspaces: Workspace[] }>(
      await server.request("GET", `/api/workspaces?projectId=${project.id}`),
    );
    const workWs = afterWorkspaces.workspaces.find((ws) => !ws.planner);
    expect(workWs).toBeDefined();
    const isolatedWs = workWs as Workspace;

    const { agents: wsAgents } = await json<{ agents: Agent[] }>(
      await server.request("GET", `/api/agents?workspaceId=${isolatedWs.id}`),
    );
    const worker = wsAgents.find((agent) => agent.kind === "worker" && agent.active) as Agent;
    expect(worker).toBeDefined();
    await until(async () =>
      (await chat(server, worker.id)).some((line) => line.startsWith("assistant:")),
    );
    const workerLaunch = readLaunches().find(
      (entry) => entry.env.PI_SPORE_AGENT_ID === worker.id,
    ) as LaunchRecord;
    const workerToken = envOf(workerLaunch, "PI_SPORE_TOKEN");
    const workerEvidence = envOf(workerLaunch, "PI_SPORE_EVIDENCE_KEY");

    // Ordinary planner <-> workspace orchestrator inquiry and reply without supervision.
    const inquiry = await json<{ requestId: string; state: string }>(
      await server.request(
        "POST",
        "/api/bridge/workspace-inquiries",
        {
          workspaceId: isolatedWs.id,
          kind: "clarification",
          question: "Are the unit tests green?",
        },
        bearerHeaders(plannerToken, {
          "x-spore-evidence": plannerEvidence,
          "idempotency-key": "inq-1",
        }),
      ),
      201,
    );
    expect(inquiry.state).toBe("pending");
    await until(async () =>
      (await chat(server, worker.id)).some((line) =>
        line.includes(`Project Agent inquiry ${inquiry.requestId}`),
      ),
    );

    const replied = await json<{ requestId: string; state: string }>(
      await server.request(
        "POST",
        "/api/bridge/assigned-replies",
        {
          requestId: inquiry.requestId,
          answer: "All tests pass.",
          source: "npm test",
        },
        bearerHeaders(workerToken, {
          "x-spore-evidence": workerEvidence,
          "idempotency-key": "rep-1",
        }),
      ),
    );
    expect(replied).toEqual({ requestId: inquiry.requestId, state: "answered" });
    await until(async () =>
      (await chat(server, planner.id)).some(
        (line) =>
          line.includes(`Workspace reply ${inquiry.requestId}`) && line.includes("All tests pass."),
      ),
    );

    // Workspace PR publication still waits for explicit Home approval.
    writeFileSync(join(isolatedWs.path, "widget.txt"), "widget\n");
    git(isolatedWs.path, "add", "widget.txt");
    git(isolatedWs.path, "commit", "-qm", "Add widget");

    const { approval: prApproval } = await json<{ approval: Approval }>(
      await server.request(
        "POST",
        "/api/bridge/workspace/pr",
        { title: "Add widget", body: "Widget implementation." },
        bearerHeaders(workerToken),
      ),
      201,
    );
    expect(prApproval).toMatchObject({ kind: "workspace-pr", state: "open" });
    expect(ghCalls().filter((call) => call[0] === "pr" && call[1] === "create")).toHaveLength(0);
    expect(git(origin, "branch", "--list", isolatedWs.line as string)).toBe("");

    await json(
      await server.request("POST", `/api/attention/approvals/${prApproval.id}/approve`, {}),
    );
    expect(ghCalls().filter((call) => call[0] === "pr" && call[1] === "create")).toHaveLength(1);
    expect(git(origin, "branch", "--list", isolatedWs.line as string)).not.toBe("");
  });

  it("resumes a pre-upgrade Project Agent session cleanly while fresh sessions get full built-in tools", {
    timeout: 15_000,
  }, async () => {
    const { repo } = initGitRepo("session-migration");
    const agentDir = join(scratch, "migration-agent-dir");
    const sessionDir = join(scratch, "migration-sessions");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    const globalAgentsPath = join(agentDir, "AGENTS.md");
    const globalAgentsContent = "# Global Rules\n\nGLOBAL_AGENTS_MARKER_FOR_MIGRATION\n";
    writeFileSync(globalAgentsPath, globalAgentsContent);

    const oldTools = [
      "read",
      "grep",
      "find",
      "ls",
      "request_human_input",
      "propose_supervision",
      "start_helper",
    ].map((name) => ({
      name,
      description: `Legacy tool ${name}`,
      parameters: { type: "object", properties: {} },
    }));

    const sessionFile = join(sessionDir, "legacy-planner.jsonl");
    const entries = [
      {
        type: "session",
        version: 3,
        id: "legacy-planner-session",
        timestamp: "2026-12-01T00:00:00.000Z",
        cwd: repo,
      },
      {
        type: "message",
        id: "entry-sys-1",
        parentId: null,
        timestamp: "2026-12-01T00:00:01.000Z",
        message: {
          role: "system",
          content: "Legacy planner prompt",
          toolsAdded: oldTools,
          timestamp: 1_796_083_201_000,
        },
      },
      {
        type: "message",
        id: "entry-user-1",
        parentId: "entry-sys-1",
        timestamp: "2026-12-01T00:00:02.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "Keep this earlier question verbatim." }],
          timestamp: 1_796_083_202_000,
        },
      },
      {
        type: "message",
        id: "entry-asst-1",
        parentId: "entry-user-1",
        timestamp: "2026-12-01T00:00:03.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Retained earlier assistant reply." }],
          api: "openai-completions",
          provider: "fake",
          model: "fake-1",
          usage: {
            input: 10,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 15,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: 1_796_083_203_000,
        },
      },
    ];
    writeFileSync(sessionFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

    const savedEnv = {
      PI_SPORE_URL: process.env.PI_SPORE_URL,
      PI_SPORE_TOKEN: process.env.PI_SPORE_TOKEN,
      PI_SPORE_SERVER_PID: process.env.PI_SPORE_SERVER_PID,
      PI_SPORE_AGENT_ID: process.env.PI_SPORE_AGENT_ID,
      PI_SPORE_WORKSPACE_ID: process.env.PI_SPORE_WORKSPACE_ID,
      PI_SPORE_CHAT_KIND: process.env.PI_SPORE_CHAT_KIND,
      PI_SPORE_RUN_ROLE: process.env.PI_SPORE_RUN_ROLE,
      PI_SPORE_STAGE_ROLE: process.env.PI_SPORE_STAGE_ROLE,
      PI_SPORE_HELPER: process.env.PI_SPORE_HELPER,
      PI_SPORE_EVIDENCE_KEY: process.env.PI_SPORE_EVIDENCE_KEY,
      PI_SPORE_HOME: process.env.PI_SPORE_HOME,
    };
    const restoreEnv = () => {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    };

    try {
      process.env.PI_SPORE_URL = "http://127.0.0.1:1";
      process.env.PI_SPORE_TOKEN = "test-planner-token";
      process.env.PI_SPORE_SERVER_PID = String(process.pid);
      process.env.PI_SPORE_AGENT_ID = "planner-agent-1";
      process.env.PI_SPORE_WORKSPACE_ID = "planner-ws-1";
      process.env.PI_SPORE_CHAT_KIND = "planner";
      delete process.env.PI_SPORE_RUN_ROLE;
      delete process.env.PI_SPORE_STAGE_ROLE;
      delete process.env.PI_SPORE_HELPER;
      delete process.env.PI_SPORE_EVIDENCE_KEY;
      delete process.env.PI_SPORE_HOME;

      const settingsManager = SettingsManager.inMemory();
      const resourceLoader = new DefaultResourceLoader({
        cwd: repo,
        agentDir,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        additionalExtensionPaths: [SPORE_BRIDGE_EXT],
      });
      await resourceLoader.reload();

      const resumed = await createAgentSession({
        cwd: repo,
        agentDir,
        settingsManager,
        resourceLoader,
        sessionManager: SessionManager.open(sessionFile, sessionDir, repo),
        excludeTools: ["subagents_enable"],
      });

      const resumedHistory = resumed.session.messages
        .filter((message) => message.role === "user" || message.role === "assistant")
        .map((message) => ({
          role: message.role,
          content: message.content,
        }));
      expect(resumedHistory).toEqual([
        { role: "user", content: [{ type: "text", text: "Keep this earlier question verbatim." }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "Retained earlier assistant reply." }],
        },
      ]);

      const resumedTools = resumed.session.getActiveToolNames();
      expect(resumedTools).not.toContain("propose_supervision");
      expect(resumedTools).not.toContain("start_helper");
      expect(resumedTools).toEqual(
        expect.arrayContaining(["check", "run_action", "artifacts_write", "kanban_start_card"]),
      );
      // Pi keeps omitted built-in tools inactive when restoring a transcript loadout.
      expect(resumedTools).not.toContain("bash");
      expect(resumedTools).not.toContain("edit");
      expect(resumedTools).not.toContain("write");

      const promptResult = await resumed.session.extensionRunner.emitBeforeAgentStart(
        { messageType: "user", prompt: "Follow-up question" },
        {
          cwd: repo,
          contextFiles: [{ path: globalAgentsPath, content: globalAgentsContent }],
          sections: {},
        },
      );
      expect(promptResult.systemPromptOptions.contextFiles).toEqual(
        expect.arrayContaining([{ path: globalAgentsPath, content: globalAgentsContent }]),
      );
      expect(promptResult.systemPromptOptions.sections.pi_spore_rules).toContain(
        "You are the Project Agent",
      );
      expect(promptResult.systemPromptOptions.sections.pi_spore_rules).not.toContain(
        "global AGENTS.md is left out",
      );
      resumed.session.dispose();

      const fresh = await createAgentSession({
        cwd: repo,
        agentDir,
        settingsManager,
        resourceLoader,
        sessionManager: SessionManager.inMemory(repo),
        excludeTools: ["subagents_enable"],
      });
      const freshTools = fresh.session.getActiveToolNames();
      expect(freshTools).toEqual(
        expect.arrayContaining([
          "read",
          "bash",
          "edit",
          "write",
          "check",
          "run_action",
          "artifacts_write",
          "kanban_start_card",
        ]),
      );
      expect(freshTools).not.toContain("propose_supervision");
      expect(freshTools).not.toContain("start_helper");
      fresh.session.dispose();
    } finally {
      restoreEnv();
    }
  });
});
