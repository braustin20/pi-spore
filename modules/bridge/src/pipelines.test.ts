import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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
import { isDeepStrictEqual } from "node:util";
import { ActionsKey, actionsModule } from "@pi-spore/mod-actions/server";
import {
  type AgentEvent,
  type AgentsModuleOptions,
  createAgentsModule,
} from "@pi-spore/mod-agents/server";
import { artifactsModule } from "@pi-spore/mod-artifacts/server";
import { attentionModule } from "@pi-spore/mod-attention/server";
import { createGithubPrModule } from "@pi-spore/mod-github-pr/server";
import { kanbanModule } from "@pi-spore/mod-kanban/server";
import {
  type Pipelines,
  PipelinesKey,
  pipelinesModule,
  type StartRunRequest,
} from "@pi-spore/mod-pipelines/server";
import { ProjectsKey, projectsModule } from "@pi-spore/mod-projects/server";
import { runsModule } from "@pi-spore/mod-runs/server";
import { createUsageModule } from "@pi-spore/mod-usage/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { createGitProvider, vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import type { JobView, ServerModule } from "@pi-spore/module-api";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import type {
  ActionRun,
  Approval,
  BridgeArtifactFile,
  Inbox,
  PipelineEvent,
  PipelineList,
  PipelineRun,
  PipelineTurn,
} from "@pi-spore/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bridgeModule } from "./server.js";
import { asAgent, chat, json, until } from "./testing.js";

const FAKE_PI = fileURLToPath(new URL("../../agents/test-fixtures/fake-pi.mjs", import.meta.url));
const FAKE_GH = fileURLToPath(
  new URL("../../github-pr/test-fixtures/fake-gh.mjs", import.meta.url),
);
const GATE_ACTION = fileURLToPath(new URL("../test-fixtures/gate-action.mjs", import.meta.url));

let scratch: string;
let servers: { server: TestServer; agents: ReturnType<typeof createAgentsModule> }[];

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-pipelines-")));
  servers = [];
});
afterEach(async () => {
  for (const { server, agents } of servers) {
    // A job could start an agent after stopAll; it would exit after the store closed.
    server.services.jobs.stop();
    await agents.manager().stopAll();
    server.close();
  }
  rmSync(scratch, { recursive: true, force: true });
});

/** The fake Pi's script (see fake-pi.mjs), and a file that records how each agent process was launched. */
function scriptEnv(script: Record<string, unknown[]>) {
  const file = join(scratch, "script.json");
  writeFileSync(file, JSON.stringify(script));
  return { FAKE_PI_SCRIPT: file, FAKE_PI_RECORD: join(scratch, "record.jsonl") };
}

/** A server with every module a pipeline run needs, the fake Pi, and a real HTTP port for it to call. */
async function start(
  options: {
    home?: string;
    firstId?: number;
    startAt?: number;
    env?: Record<string, string>;
    extraModules?: readonly ServerModule[];
    roleDefaults?: AgentsModuleOptions["roleDefaults"];
  } = {},
) {
  const agents = createAgentsModule({
    pi: { command: process.execPath, args: [FAKE_PI] },
    resourceArgs: async () => ["--no-extensions"],
    roleDefaults: options.roleDefaults ?? (async () => ({})),
    baseEnv: { PATH: process.env.PATH, ...options.env },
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
      kanbanModule,
      artifactsModule,
      createGithubPrModule({
        gh: { command: process.execPath, args: [FAKE_GH, join(scratch, "gh.json")] },
      }),
      pipelinesModule,
      runsModule,
      bridgeModule,
      ...(options.extraModules ?? []),
    ],
    {
      listen: true,
      ...(options.home ? { home: options.home } : {}),
      ...(options.firstId ? { firstId: options.firstId } : {}),
      ...(options.startAt ? { startAt: options.startAt } : {}),
    },
  );
  servers.push({ server, agents });
  return server;
}

/** A folder project with one in-place workspace and its worker chat, the chat that asks for pipeline runs. */
async function workspace(
  server: TestServer,
  name: string,
  options: { git?: boolean; config?: string } = {},
) {
  const folder = join(scratch, name);
  mkdirSync(join(folder, ".pi-spore"), { recursive: true });
  writeFileSync(join(folder, ".pi-spore", "config.toml"), options.config ?? "");
  if (options.git) {
    writeFileSync(join(folder, "a.txt"), "one\n");
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["add", "."],
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base"],
      ["checkout", "-q", "-b", "feature"],
    ]) {
      execFileSync("git", args, { cwd: folder });
    }
  }
  const { project } = await json<{ project: { id: string } }>(
    await server.request("POST", "/api/projects", { path: folder }),
    201,
  );
  const { workspace } = await json<{ workspace: { id: string } }>(
    await server.request("POST", "/api/workspaces", {
      projectId: project.id,
      name,
      isolation: "in-place",
    }),
    201,
  );
  const { agent } = await json<{ agent: { id: string } }>(
    await server.request("POST", "/api/agents", { workspaceId: workspace.id }),
    201,
  );
  return { workspaceId: workspace.id, agentId: agent.id, folder };
}

/**
 * What a worker leaves in a git workspace: a commit that adds a file, then one that edits a tracked file and adds a
 * new one. A run with uncommitted files blocks, so the worker commits everything (card 01M7G34F).
 */
function workerChange(folder: string) {
  const commit = (...paths: string[]) => {
    execFileSync("git", ["add", ...paths], { cwd: folder });
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "work"],
      { cwd: folder },
    );
  };
  writeFileSync(join(folder, "committed.txt"), "committed line\n");
  commit("committed.txt");
  writeFileSync(join(folder, "a.txt"), "one\nedited line\n");
  writeFileSync(join(folder, "new.txt"), "new line\n");
  commit("a.txt", "new.txt");
}

/** The agent's messages as seen live. */
const said = (server: TestServer, agentId: string) =>
  (server.events.eventsOf(`agent:${agentId}`) as AgentEvent[]).flatMap((event) => {
    const pi =
      event.type === "pi"
        ? (event.event as { type: string; message?: { role: string; content: unknown } })
        : undefined;
    if (pi?.type !== "message_end" || !pi.message) return [];
    const { role, content } = pi.message;
    return [
      `${role}: ${typeof content === "string" ? content : (content as { text?: string }[]).map((block) => block.text).join("")}`,
    ];
  });

/** A user pipeline file in the server's home. */
function userPipeline(home: string, id: string, text: string): string {
  mkdirSync(join(home, "pipelines"), { recursive: true });
  const path = join(home, "pipelines", `${id}.toml`);
  writeFileSync(path, text);
  return path;
}

const IMPLEMENT = `id = "p"

[[stage]]
name = "implement"
role = "worker"
tier = "route"
`;

/** A review stage after the implement stage; `lines` are more keys of the stage. */
const withReview = (...lines: string[]) =>
  `${IMPLEMENT}\n[[stage]]\nname = "review"\nrole = "reviewer"\n${lines.join("\n")}\n`;

const withAdversarial = (...lines: string[]) =>
  `${IMPLEMENT}\n[[stage]]\nname = "adversarial"\nrole = "adversarial-reviewer"\n${lines.join("\n")}\n`;

const startRun = (server: TestServer, workspaceId: string, pipeline = "p") =>
  server.request("POST", `/api/pipelines/workspaces/${workspaceId}/runs`, {
    pipeline,
    brief: "Build the thing",
  });

/** A bug-fix run (ADR 0206): only its regression tests need fail-first proofs. */
const startBugFix = (server: TestServer, workspaceId: string, pipeline = "p") =>
  server.request("POST", `/api/pipelines/workspaces/${workspaceId}/runs`, {
    pipeline,
    brief: "Build the thing",
    bugFix: true,
  });

const getRun = async (server: TestServer, id: string) =>
  (await json<{ run: PipelineRun }>(await server.request("GET", `/api/pipelines/runs/${id}`))).run;

/** Starts a run and waits until its worker stage agent has answered its first prompt. */
async function startAndWork(server: TestServer, workspaceId: string) {
  const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
  await until(async () => (await getRun(server, run.id)).workerAgentId !== undefined);
  const { workerAgentId } = await getRun(server, run.id);
  await until(() => said(server, workerAgentId as string).some((m) => m.startsWith("assistant:")));
  return { runId: run.id, workerId: workerAgentId as string };
}

/** Stops the stage job, so a report is stored and the run stays where it is. */
function holdJobs(server: TestServer) {
  for (const job of server.services.jobs.list({ kind: "pipelines.stage" }))
    server.services.jobs.cancel(job.id);
}

const DONE = { summary: "Done", tests: [{ name: "adds", proof: "proofs/adds.md" }] };
/** The report of a bug-fix run's worker: one regression test with its proof. */
const REGRESSION = {
  summary: "Done",
  tests: [{ name: "adds", regression: true, proof: "proofs/adds.md" }],
};

/**
 * A provider refusal the stage blocks on at once: a usage limit gets no nudge, because a retry would fail the same
 * way (ADR 0201).
 */
const LIMIT = "The ChatGPT user has reached their Subscription Sharing usage limit";

describe("a pipeline run", () => {
  it("stores the file's hash and stages, and a later edit does not change the run", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId } = await workspace(server, "stored");
    const path = userPipeline(server.paths.root, "p", IMPLEMENT);

    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    userPipeline(server.paths.root, "p", `${IMPLEMENT}\n# edited\n`);

    expect(run).toMatchObject({
      pipelineId: "p",
      source: "user",
      path,
      hash: createHash("sha256").update(IMPLEMENT).digest("hex"),
      stages: [{ name: "implement", role: "worker", tier: "route" }],
      state: "running",
      brief: "Build the thing",
    });
    expect(await getRun(server, run.id)).toMatchObject({ hash: run.hash, stages: run.stages });
    const listed = await json<PipelineList>(
      await server.request("GET", `/api/pipelines/workspaces/${workspaceId}`),
    );
    expect(listed.pipelines.find((entry) => entry.id === "p")?.hash).not.toBe(run.hash);
  });

  it("runs the implement stage on a worker stage agent on spore/auto until it reports, then passes", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId, agentId } = await workspace(server, "implement");
    userPipeline(server.paths.root, "p", IMPLEMENT);

    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const done = await getRun(server, run.id);
    const turn = done.turns[0] as PipelineTurn;
    expect(done).toMatchObject({
      askingAgentId: agentId,
      tests: [{ name: "adds", proof: "proofs/adds.md" }],
      turns: [{ stage: "implement", kind: "task", role: "worker", agentId: done.workerAgentId }],
    });
    expect(turn.report).toEqual({ ...DONE, turn: turn.id });
    const worker = await json<{ agent: { role: string; kind: string } }>(
      await server.request("GET", `/api/agents/${done.workerAgentId}`),
    );
    expect(worker.agent).toMatchObject({ role: "worker", kind: "stage" });
    const launched = readFileSync(join(scratch, "record.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string> })
      .find((entry) => entry.env.PI_SPORE_AGENT_ID === done.workerAgentId);
    const { argv } = launched as { argv: string[] };
    expect(argv.slice(argv.indexOf("--provider"), argv.indexOf("--provider") + 4)).toEqual([
      "--provider",
      "spore",
      "--model",
      "auto",
    ]);
    const brief = await json<BridgeArtifactFile>(
      await asAgent(
        server,
        agentId,
        workspaceId,
      )("GET", `artifacts/file?scope=workspace&path=pipelines/${run.id}/brief.md`),
    );
    expect(brief.content).toBe("Build the thing");
    const prompt = (await chat(server, done.workerAgentId as string))[0];
    expect(prompt).toContain(`\nTurn: ${turn.id}\n`);
  });

  it("puts the brief's text and its artifact path in the worker's first message", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId } = await workspace(server, "inline");
    userPipeline(server.paths.root, "p", IMPLEMENT);

    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const prompt = (await chat(server, (await getRun(server, run.id)).workerAgentId as string))[0];
    expect(prompt).toContain(`pipelines/${run.id}/brief.md`);
    expect(prompt).toContain("## Brief\n\nBuild the thing");
  });

  // ADR 0199, ADR 0206: a bug fix's regression test needs a proof, made before the fix or with it reverted.
  it("names both ways to prove a regression test can fail in a bug-fix run's task prompt", async () => {
    const server = await start({ env: scriptEnv({ worker: [REGRESSION] }) });
    const { workspaceId } = await workspace(server, "proof-task");
    userPipeline(server.paths.root, "p", IMPLEMENT);

    const { run } = await json<{ run: PipelineRun }>(await startBugFix(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const prompt = (await chat(server, (await getRun(server, run.id)).workerAgentId as string))[0];
    expect(prompt).toContain("This run fixes an observed bug.");
    expect(prompt).toContain("regression: true");
    expect(prompt).toContain("run it before the fix");
    expect(prompt).toContain("with the fix reverted on purpose and then restored");
    expect(prompt).toContain("as a workspace artifact");
    expect(prompt).not.toContain("Write each new test first");
  });

  // ADR 0206: a run that fixes no observed bug asks for no proof.
  it("asks for no proof in the task prompt of a run that is not a bug fix", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId } = await workspace(server, "noproof-task");
    userPipeline(server.paths.root, "p", IMPLEMENT);

    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const prompt = (await chat(server, (await getRun(server, run.id)).workerAgentId as string))[0];
    expect(prompt).toContain("one entry for each test you added, with its name.");
    expect(prompt).toContain("This run is not a bug fix: a test needs no fail-first proof.");
    expect(prompt).not.toContain("prove it can fail");
    expect(prompt).not.toContain("regression: true");
  });

  it("keeps the route the worker ran on, taking only the record of its own agent", async () => {
    const home = join(scratch, "fake-home");
    const routing = { route: "local", model: "strata/qwen", reasons: ["bounded", "free quota"] };
    // A newer record for another agent must not be taken.
    const other = { route: "cloud", model: "other/model", reasons: ["x"], agentId: "someone-else" };
    // The fake Pi is not told the home, so the test gives it the server's.
    const server = await start({
      home,
      env: {
        ...scriptEnv({ worker: [{ ...DONE, routing: [routing, other] }] }),
        FAKE_PI_HOME: home,
      },
    });
    const { workspaceId } = await workspace(server, "routed");
    userPipeline(server.paths.root, "p", IMPLEMENT);

    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    expect((await getRun(server, run.id)).turns[0]?.routing).toEqual(routing);
  });

  it("answers 409 pipeline_running for a second start while a run is running", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId } = await workspace(server, "twice");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    await json(await startRun(server, workspaceId), 201);

    const second = await startRun(server, workspaceId);

    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: { code: "pipeline_running" } });
  });

  // ADR 0206: a run started with bugFix false, or without it, is not a bug fix; a bugFix that is not a boolean is refused.
  it("takes bugFix false as a run that is not a bug fix, and refuses a bugFix that is not a boolean", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId } = await workspace(server, "bugfixfalse");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const startWith = (bugFix: unknown) =>
      server.request("POST", `/api/pipelines/workspaces/${workspaceId}/runs`, {
        pipeline: "p",
        brief: "Build the thing",
        bugFix,
      });

    const refused = await startWith("yes");
    const { run } = await json<{ run: PipelineRun }>(await startWith(false), 201);

    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { code: "invalid_request" } });
    expect("bugFix" in run).toBe(false);
  });

  it("carries an optional slice name on the run, and refuses a name of 0 or 81 characters", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId } = await workspace(server, "named");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const startNamed = (name: string) =>
      server.request("POST", `/api/pipelines/workspaces/${workspaceId}/runs`, {
        pipeline: "p",
        brief: "Build the thing",
        name,
      });

    expect((await startNamed("")).status).toBe(400);
    expect((await startNamed("x".repeat(81))).status).toBe(400);
    const { run } = await json<{ run: PipelineRun }>(await startNamed("push_line tool"), 201);

    expect(run.name).toBe("push_line tool");
    expect((await getRun(server, run.id)).name).toBe("push_line tool");
  });

  it("leaves the name out of a run started without one", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId } = await workspace(server, "unnamed");
    userPipeline(server.paths.root, "p", IMPLEMENT);

    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    expect(run).not.toHaveProperty("name");
    expect(await getRun(server, run.id)).not.toHaveProperty("name");
  });

  it("stops a run on cancel and then takes a new run", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang", "hang"] }) });
    const { workspaceId } = await workspace(server, "cancel");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    const stopped = await json<{ run: PipelineRun }>(
      await server.request("POST", `/api/pipelines/runs/${run.id}/cancel`),
    );

    expect(stopped.run.state).toBe("stopped");
    await json(await startRun(server, workspaceId), 201);
  });
});

describe("report rules", () => {
  /** A run that waits on its worker, and the callers for it. */
  async function waiting(name: string) {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId, agentId } = await workspace(server, name);
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { runId, workerId } = await startAndWork(server, workspaceId);
    const turn = (await getRun(server, runId)).turns[0] as PipelineTurn;
    return {
      server,
      workspaceId,
      runId,
      turn,
      worker: asAgent(server, workerId, workspaceId),
      other: asAgent(server, agentId, workspaceId),
    };
  }

  it("refuses another agent's report with 403", async () => {
    const { other, turn } = await waiting("forbidden");

    const response = await other("POST", "reports", { turn: turn.id, summary: "Mine" });

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "not_your_turn" } });
  });

  it("answers 404 for an unknown turn", async () => {
    const { worker } = await waiting("unknown");

    const response = await worker("POST", "reports", { turn: "nope", summary: "x" });

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "turn_not_found" } });
  });

  it("refuses a worker report with a verdict, or with responses on a task turn, with 400", async () => {
    const { worker, turn } = await waiting("verdict");

    const response = await worker("POST", "reports", {
      turn: turn.id,
      summary: "Fine",
      verdict: "approve",
    });
    const responses = await worker("POST", "reports", {
      turn: turn.id,
      summary: "F",
      responses: [],
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "bad_report" } });
    expect(await responses.json()).toMatchObject({ error: { code: "bad_report" } });
  });

  // ADR 0206: a regression test without a proof is refused by name; a proof on any other test is taken.
  it("refuses a regression test with no proof with 400, and takes a proof on another test", async () => {
    const { server, worker, runId, turn } = await waiting("regression");
    holdJobs(server);

    const unproven = await worker("POST", "reports", {
      turn: turn.id,
      summary: "Fixed",
      tests: [{ name: "plain" }, { name: "repro", regression: true }],
    });
    const proven = await worker("POST", "reports", {
      turn: turn.id,
      summary: "Done",
      tests: [{ name: "plain", proof: "proofs/plain.md" }],
    });

    expect(unproven.status).toBe(400);
    expect(await unproven.json()).toMatchObject({
      error: { code: "bad_report", message: "A regression test needs a proof: repro" },
    });
    expect(proven.status).toBe(200);
    expect((await getRun(server, runId)).tests).toEqual([
      { name: "plain", proof: "proofs/plain.md" },
    ]);
  });

  // ADR 0206: a later report must not turn a regression test into a plain one, or drop its proof.
  it("keeps a regression test and its proof when a later report lists it again without them", async () => {
    const { server, worker, runId, turn } = await waiting("keepregression");
    holdJobs(server);
    await json(
      await worker("POST", "reports", {
        turn: turn.id,
        summary: "One",
        tests: [{ name: "b", regression: true, proof: "proofs/b.md" }, { name: "c" }],
      }),
    );
    server.store.run(
      `INSERT INTO pipelines_turns (id, run_id, stage_index, stage, round, kind, role, agent_id, created_at)
       VALUES ('fix-turn', ?, 0, 'implement', 1, 'fix', 'worker', ?, ?)`,
      runId,
      turn.agentId,
      server.services.now(),
    );

    await json(
      await worker("POST", "reports", {
        turn: "fix-turn",
        summary: "Two",
        tests: [
          { name: "b" },
          { name: "b", regression: false },
          { name: "c", proof: "proofs/c.md" },
        ],
      }),
    );

    expect((await getRun(server, runId)).tests).toEqual([
      { name: "b", regression: true, proof: "proofs/b.md" },
      { name: "c", proof: "proofs/c.md" },
    ]);
  });

  it("returns the stored turn for a repeat", async () => {
    const { server, worker, turn } = await waiting("repeat");
    holdJobs(server);

    const first = await json<{ turn: PipelineTurn }>(
      await worker("POST", "reports", { turn: turn.id, summary: "First" }),
    );
    const again = await json<{ turn: PipelineTurn }>(
      await worker("POST", "reports", { turn: turn.id, summary: "Second" }),
    );

    expect(first.turn.report?.summary).toBe("First");
    expect(again.turn).toEqual(first.turn);
  });

  it("answers 409 turn_closed for a report on an older turn", async () => {
    const { server, worker, runId, turn } = await waiting("closed");
    holdJobs(server);
    server.store.run(
      `INSERT INTO pipelines_turns (id, run_id, stage_index, stage, round, kind, role, agent_id, created_at)
       VALUES ('later', ?, 0, 'implement', 1, 'fix', 'worker', ?, ?)`,
      runId,
      turn.agentId,
      server.services.now(),
    );

    const response = await worker("POST", "reports", { turn: turn.id, summary: "Late" });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "turn_closed" } });
  });

  it("answers 409 run_ended for a report after the run was stopped", async () => {
    const { server, worker, runId, turn } = await waiting("ended");
    await json(await server.request("POST", `/api/pipelines/runs/${runId}/cancel`));

    const response = await worker("POST", "reports", { turn: turn.id, summary: "Too late" });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "run_ended" } });
  });

  it("keeps every test in the manifest when a later report lists others", async () => {
    const { server, worker, runId, turn } = await waiting("manifest");
    holdJobs(server);
    await json(
      await worker("POST", "reports", {
        turn: turn.id,
        summary: "One",
        tests: [
          { name: "a", proof: "proofs/a1.md" },
          { name: "b", proof: "proofs/b.md" },
        ],
      }),
    );
    server.store.run(
      `INSERT INTO pipelines_turns (id, run_id, stage_index, stage, round, kind, role, agent_id, created_at)
       VALUES ('fix-turn', ?, 0, 'implement', 1, 'fix', 'worker', ?, ?)`,
      runId,
      turn.agentId,
      server.services.now(),
    );

    await json(
      await worker("POST", "reports", {
        turn: "fix-turn",
        summary: "Two",
        tests: [{ name: "a", proof: "proofs/a2.md" }],
      }),
    );

    expect((await getRun(server, runId)).tests).toEqual([
      { name: "a", proof: "proofs/a2.md" },
      { name: "b", proof: "proofs/b.md" },
    ]);
  });
});

describe("a restart in the middle of a stage (R6.6)", () => {
  it("tells the worker once, and the run passes when it reports", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({ worker: ["hang", { summary: "Done after restart" }] });
    const first = await start({ home, env });
    const { workspaceId } = await workspace(first, "restart");
    userPipeline(home, "p", IMPLEMENT);
    const { runId, workerId } = await startAndWork(first, workspaceId);
    const turn = (await getRun(first, runId)).turns[0] as PipelineTurn;
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000 });
    await until(async () => (await getRun(second, runId)).state === "passed");

    const restarted = `user: pi-spore restarted while you worked. Continue, then call report with this turn.\n\nTurn: ${turn.id}`;
    expect((await chat(second, workerId)).filter((message) => message === restarted)).toHaveLength(
      1,
    );
    expect((await getRun(second, runId)).turns[0]?.report?.summary).toBe("Done after restart");
  });
});

const FIX = { summary: "Fixed the findings" };
/** The last fix of one finding answers it. */
const LAST_FIX = { ...FIX, responses: [{ finding: 1, status: "fixed" }] };
const FINDING = { severity: "important", title: "Missing null check", file: "a.txt", line: 2 };
const TIERS = {
  "spore/auto": "local",
  "fake/strong": "heavy",
  "fake/weak": "local",
  "fake/mid": "medium",
};

const writeTiers = (home: string, tiers: Record<string, string>) =>
  writeFileSync(join(home, "settings.json"), JSON.stringify({ tiers }));

/** A stage agent as the server shows it, and how its process was launched. */
async function stageAgent(server: TestServer, agentId: string) {
  const { agent } = await json<{ agent: { role: string; title: string; kind: string } }>(
    await server.request("GET", `/api/agents/${agentId}`),
  );
  const launched = readFileSync(join(scratch, "record.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string> })
    .find((entry) => entry.env.PI_SPORE_AGENT_ID === agentId);
  const { argv } = launched as { argv: string[] };
  return { agent, tools: argv[argv.indexOf("--tools") + 1] };
}

/** The `provider/id` an agent's process was launched with. */
const modelOf = (agentId: string) => {
  const { argv } = readFileSync(join(scratch, "record.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string> })
    .find((entry) => entry.env.PI_SPORE_AGENT_ID === agentId) as { argv: string[] };
  return `${argv[argv.indexOf("--provider") + 1]}/${argv[argv.indexOf("--model") + 1]}`;
};

/** Starts a run on a fresh workspace and waits for the run to end in `state`. */
async function runUntil(
  server: TestServer,
  name: string,
  pipeline: string,
  state: PipelineRun["state"],
  bugFix = false,
) {
  const { workspaceId } = await workspace(server, name);
  userPipeline(server.paths.root, "p", pipeline);
  const { run } = await json<{ run: PipelineRun }>(
    await (bugFix ? startBugFix : startRun)(server, workspaceId),
    201,
  );
  await until(async () => (await getRun(server, run.id)).state === state);
  return { workspaceId, run: await getRun(server, run.id) };
}

const kinds = (run: PipelineRun) => run.turns.map((turn) => `${turn.kind}${turn.round}`);

describe("a review stage", () => {
  it("sends a REVISE to the same worker, then a fresh reviewer runs round 2, and APPROVE passes", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, FIX],
        reviewer: [
          { summary: "Not yet", verdict: "revise", findings: [FINDING] },
          { summary: "Good", verdict: "approve" },
        ],
      }),
    });

    const { run } = await runUntil(server, "revise", withReview("rounds = 2"), "passed");

    expect(kinds(run)).toEqual(["task1", "review1", "fix1", "review2"]);
    const [task, first, fix, second] = run.turns as [
      PipelineTurn,
      PipelineTurn,
      PipelineTurn,
      PipelineTurn,
    ];
    expect(fix.agentId).toBe(task.agentId);
    expect(second.agentId).not.toBe(first.agentId);
    const prompt = (await chat(server, task.agentId)).find((message) =>
      message.includes(`Turn: ${fix.id}`),
    );
    expect(prompt).toContain("[important] Missing null check (a.txt:2)");
    expect(prompt).toContain("Reviewer summary: Not yet");
    const [one, two] = await Promise.all([
      stageAgent(server, first.agentId),
      stageAgent(server, second.agentId),
    ]);
    expect(one.agent).toMatchObject({ role: "reviewer", kind: "stage", title: "Review 1" });
    expect(two.agent).toMatchObject({ role: "reviewer", kind: "stage", title: "Review 2" });
    expect(one.tools).not.toMatch(/bash|edit|write/);
  });

  it("titles the stage chats with the slice name when the run has one", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ summary: "Good", verdict: "approve" }] }),
    });
    const { workspaceId } = await workspace(server, "named-titles");
    userPipeline(server.paths.root, "p", withReview());
    const { run: started } = await json<{ run: PipelineRun }>(
      await server.request("POST", `/api/pipelines/workspaces/${workspaceId}/runs`, {
        pipeline: "p",
        brief: "Build the thing",
        name: "push_line tool",
      }),
      201,
    );
    await until(async () => (await getRun(server, started.id)).state === "passed");

    const run = await getRun(server, started.id);
    const [task, review] = run.turns as [PipelineTurn, PipelineTurn];
    expect((await stageAgent(server, task.agentId)).agent.title).toBe("push_line tool - implement");
    expect((await stageAgent(server, review.agentId)).agent.title).toBe(
      "push_line tool - Review 1",
    );
  });

  it("tells the round 2 reviewer what round 1 found and when to answer revise", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, FIX],
        reviewer: [
          { summary: "Not yet", verdict: "revise", findings: [FINDING] },
          { summary: "Good", verdict: "approve" },
        ],
      }),
    });
    const { run } = await runUntil(server, "converge", withReview("rounds = 2"), "passed");

    const [first, second] = [run.turns[1], run.turns[3]] as [PipelineTurn, PipelineTurn];
    const round1 = (await chat(server, first.agentId))[0] as string;
    const round2 = (await chat(server, second.agentId))[0] as string;
    expect(round1).not.toContain("Answer revise only");
    expect(round2).toContain("Round 1 reviewer summary: Not yet");
    expect(round2).toContain("Round 1 findings:\n1. [important] Missing null check (a.txt:2)");
    expect(round2).toContain("The worker's fix report: Fixed the findings");
    expect(round2).toContain("First check that each earlier finding is fixed.");
    expect(round2.split("\n").some((line) => line.startsWith("Answer revise only"))).toBe(true);
    expect(round2).toContain("A new finding that round 1 could have raised is important at most");
  });

  it("asks the reviewer to check each proof, and names the brief, the diff, and the tests", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ summary: "Good", verdict: "approve" }] }),
    });
    const { workspaceId, agentId, folder } = await workspace(server, "prompt", { git: true });
    workerChange(folder);
    writeFileSync(join(folder, "x.test.ts"), "test one\ntest two\n");
    execFileSync("git", ["add", "x.test.ts"], { cwd: folder });
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "test"],
      { cwd: folder },
    );
    userPipeline(server.paths.root, "p", withReview());
    const { run: started } = await json<{ run: PipelineRun }>(
      await startRun(server, workspaceId),
      201,
    );
    await until(async () => (await getRun(server, started.id)).state === "passed");

    const run = await getRun(server, started.id);
    const reviewer = run.turns[1] as PipelineTurn;
    const prompt = (await chat(server, reviewer.agentId))[0];
    expect(prompt).toContain(`\nTurn: ${reviewer.id}\n`);
    expect(prompt).toContain(`pipelines/${run.id}/brief.md`);
    expect(prompt).toContain(`pipelines/${run.id}/review-1.diff`);
    expect(prompt).toContain("- adds: proof proofs/adds.md");
    expect(prompt).toContain("every test the change adds is in this list");
    expect(prompt).toContain("adds 2 lines in test files and 3 lines in other files");
    const diff = await json<BridgeArtifactFile>(
      await asAgent(
        server,
        agentId,
        workspaceId,
      )("GET", `artifacts/file?scope=workspace&path=pipelines/${run.id}/review-1.diff`),
    );
    const [committed, uncommitted] = diff.content.split("## Uncommitted and untracked");
    expect(committed).toContain("## Committed since main");
    expect(committed).toContain("+committed line");
    expect(committed).toContain("+edited line");
    expect(committed).toContain("+new line");
    expect(uncommitted).toContain("(no changes)");
  });

  // ADR 0199: a proof is a run that shows the test can fail, and the brief's tests are the reviewer's check.
  it("asks the reviewer to check the brief's tests, and no longer says the proof came before the code", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ summary: "Good", verdict: "approve" }] }),
    });

    const { run } = await runUntil(server, "proof-review", withReview(), "passed");

    const prompt = (await chat(server, (run.turns[1] as PipelineTurn).agentId))[0];
    expect(prompt).toContain("Check that each test the brief suggests is there");
    expect(prompt).toContain("every test the change adds is in this list");
    expect(prompt).not.toContain("failed before the code");
    expect(prompt).not.toContain("no test covers");
  });

  // ADR 0206: the reviewer checks proofs only on a bug-fix run, and only those of regression tests.
  it("names the run's kind in the reviewer prompt, and asks for proofs only on a bug-fix run", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [
          { summary: "Done", tests: [...REGRESSION.tests, { name: "plain" }] },
          { summary: "Done", tests: [{ name: "plain" }] },
        ],
        reviewer: [
          { summary: "Good", verdict: "approve" },
          { summary: "Good", verdict: "approve" },
        ],
      }),
    });

    const { run: bug } = await runUntil(server, "bug-review", withReview(), "passed", true);
    const { run: plain } = await runUntil(server, "plain-review", withReview(), "passed");

    const bugPrompt = (await chat(server, (bug.turns[1] as PipelineTurn).agentId))[0];
    expect(bugPrompt).toContain("This run fixes an observed bug.");
    expect(bugPrompt).toContain("- adds (regression): proof proofs/adds.md\n- plain\n");
    expect(bugPrompt).toContain(
      "Open the proof of each regression test and check that it shows the test failing for the right reason.",
    );
    expect(bugPrompt).toContain(
      "A bug fix with no regression test, or a regression test without a proof, is a blocking finding.",
    );
    expect(bugPrompt).toContain("every test the change adds is in this list");
    const plainPrompt = (await chat(server, (plain.turns[1] as PipelineTurn).agentId))[0];
    expect(plainPrompt).toContain("This run is not a bug fix; its tests need no fail-first proof.");
    expect(plainPrompt).toContain("- plain\n");
    expect(plainPrompt).not.toContain("Open the proof");
    expect(plainPrompt).not.toContain("regression");
    expect(plainPrompt).toContain("every test the change adds is in this list");
  });

  // ADR 0199 follow-up: the brief's tests are the reviewer's check, so round 1 needs the worker's report too.
  it("gives the round 1 reviewer the worker's task report", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ summary: "Good", verdict: "approve" }] }),
    });

    const { run } = await runUntil(server, "task-report-review", withReview(), "passed");

    const prompt = (await chat(server, (run.turns[1] as PipelineTurn).agentId))[0];
    expect(prompt).toContain("The worker's report: Done");
  });

  it("gives the round 2 reviewer the fix report once, not the task report line", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, FIX],
        reviewer: [REVISE, { summary: "Good", verdict: "approve" }],
      }),
    });

    const { run } = await runUntil(server, "task-report-fix", withReview("rounds = 2"), "passed");

    const second = run.turns[3] as PipelineTurn;
    const prompt = (await chat(server, second.agentId))[0];
    expect(prompt).toContain("The worker's fix report: Fixed the findings");
    expect(prompt).not.toContain("The worker's report: Done");
  });

  it("names both ways to prove a regression test can fail in a bug-fix run's fix prompt", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [REGRESSION, FIX],
        reviewer: [REVISE, { summary: "Good", verdict: "approve" }],
      }),
    });

    const { run } = await runUntil(server, "proof-fix", withReview("rounds = 2"), "passed", true);

    const fix = run.turns[2] as PipelineTurn;
    const prompt = (await chat(server, fix.agentId)).find((message) =>
      message.includes(`Turn: ${fix.id}`),
    );
    expect(prompt).toContain("prove each new regression test can fail");
    expect(prompt).toContain("a failing run before the fix");
    expect(prompt).toContain("with the fix reverted on purpose and then restored");
    expect(prompt).not.toContain("Write each new test first");
  });

  it("asks for no proof in the fix prompt of a run that is not a bug fix", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, FIX],
        reviewer: [REVISE, { summary: "Good", verdict: "approve" }],
      }),
    });

    const { run } = await runUntil(server, "noproof-fix", withReview("rounds = 2"), "passed");

    const fix = run.turns[2] as PipelineTurn;
    const prompt = (await chat(server, fix.agentId)).find((message) =>
      message.includes(`Turn: ${fix.id}`),
    );
    expect(prompt).toContain("Fix what the findings ask for.");
    expect(prompt).not.toMatch(/prove/i);
    expect(prompt).not.toContain("regression");
  });

  it("says there is no diff for a project without change support", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ summary: "Good", verdict: "approve" }] }),
    });
    const { workspaceId, agentId } = await workspace(server, "nodiff");
    userPipeline(server.paths.root, "p", withReview());
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const diff = await json<BridgeArtifactFile>(
      await asAgent(
        server,
        agentId,
        workspaceId,
      )("GET", `artifacts/file?scope=workspace&path=pipelines/${run.id}/review-1.diff`),
    );

    expect(diff.content).toContain("No diff");
    expect(diff.content).toContain("Read the files");
  });
});

describe("each turn's model", () => {
  it("shows a running turn's model as the model its agent's newest answer ran on", async () => {
    // A worker report with a verdict is refused, so the turn stays open and the run keeps running.
    const server = await start({
      env: scriptEnv({ worker: [{ ...DONE, model: "strata/qwen", verdict: "approve" }, "hang"] }),
    });
    const { workspaceId } = await workspace(server, "live-model");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { runId, workerId } = await startAndWork(server, workspaceId);

    const running = await getRun(server, runId);

    expect(running.state).toBe("running");
    expect(running.turns[0]).toMatchObject({ agentId: workerId, model: "strata/qwen" });
    expect(running.turns[0]?.report).toBeUndefined();
    // The agent still runs on the stage's model: the turn shows the physical model of its answer.
    expect(modelOf(workerId)).toBe("spore/auto");
  });

  it("sends the Pipeline tab a runs event with the model when the stage agent answers", async () => {
    // The worker hangs on its task, is aborted, then answers a prompt on strata/qwen. With the stage job held, no job
    // change sends an event: only the answer does.
    const server = await start({
      env: scriptEnv({
        worker: ["hang", { ...DONE, model: "strata/qwen", verdict: "approve" }],
      }),
    });
    const { workspaceId } = await workspace(server, "live-event");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { runId, workerId } = await startAndWork(server, workspaceId);
    const turnId = (await getRun(server, runId)).turns[0]?.id;
    holdJobs(server);
    await json(await server.request("POST", `/api/agents/${workerId}/abort`));
    await until(
      async () =>
        (
          await json<{ agent: { status: string } }>(
            await server.request("GET", `/api/agents/${workerId}`),
          )
        ).agent.status === "idle",
    );
    await json(
      await server.request("POST", `/api/agents/${workerId}/prompt`, {
        message: `Turn: ${turnId}`,
      }),
    );
    await until(
      () => said(server, workerId).filter((line) => line.startsWith("assistant:")).length >= 4,
    );

    const events = server.events.eventsOf(`pipelines:${workspaceId}`) as PipelineEvent[];
    expect(
      events.some(
        (event) => event.type === "runs" && event.runs[0]?.turns[0]?.model === "strata/qwen",
      ),
    ).toBe(true);
  });

  it("keeps the model each turn reported on when the reused worker fixes on another model", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [
          { ...DONE, model: "strata/qwen" },
          { ...FIX, model: "fake/strong" },
        ],
        reviewer: [
          { summary: "Not yet", verdict: "revise", findings: [FINDING] },
          { summary: "Good", verdict: "approve" },
        ],
      }),
    });

    const { run } = await runUntil(server, "kept-model", withReview("rounds = 2"), "passed");

    const [task, , fix] = run.turns as [PipelineTurn, PipelineTurn, PipelineTurn];
    expect(fix.agentId).toBe(task.agentId);
    expect(task.model).toBe("strata/qwen");
    expect(fix.model).toBe("fake/strong");
  });

  it("shows the stage's model on a review turn whose agent has not reported", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE], reviewer: ["hang"] }) });
    const { workspaceId } = await workspace(server, "stage-model");
    userPipeline(server.paths.root, "p", withReview('model = "fake/strong"'));
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).turns.length > 1);

    const running = await getRun(server, run.id);
    const review = running.turns[1] as PipelineTurn;

    expect(running.state).toBe("running");
    expect(review.model).toBe("fake/strong");
    expect(review.report).toBeUndefined();
  });
});

const REVISE = { summary: "Still wrong", verdict: "revise", findings: [FINDING] };

describe("the round limit", () => {
  const limited = () => scriptEnv({ worker: [DONE, FIX], reviewer: [REVISE, REVISE] });

  const openApprovals = async (server: TestServer) =>
    (
      await json<{ approvals: Approval[] }>(
        await server.request("GET", "/api/attention/approvals?state=open"),
      )
    ).approvals;

  it("waits on a pipeline-round-limit approval after two REVISEs, and accept passes the run", async () => {
    const server = await start({ env: limited() });
    const { run } = await runUntil(server, "limit", withReview("rounds = 2"), "waiting_user");

    expect(kinds(run)).toEqual(["task1", "review1", "fix1", "review2"]);
    const [approval] = await openApprovals(server);
    expect(approval).toMatchObject({
      kind: "pipeline-round-limit",
      subject: { runId: run.id, stage: "review", action: "fix" },
      agentId: run.askingAgentId,
    });
    await json(
      await server.request("POST", `/api/attention/approvals/${approval?.id}/approve`, {
        subject: { ...(approval?.subject as object), action: "accept" },
      }),
    );
    await until(async () => (await getRun(server, run.id)).state === "passed");
    expect(kinds(await getRun(server, run.id))).toEqual(["task1", "review1", "fix1", "review2"]);
    await until(async () =>
      (await chat(server, run.askingAgentId as string)).some((message) =>
        message.includes(
          "The user chose accept: the run goes on after stage review without a fix for its findings.",
        ),
      ),
    );
  });

  it("names the workspace and lists the findings and the three choices", async () => {
    const server = await start({ env: limited() });
    const { run } = await runUntil(server, "named", withReview("rounds = 2"), "waiting_user");

    const [approval] = await openApprovals(server);

    const title = 'Review round limit in workspace "named": stage "review" of pipeline p';
    expect(approval?.title).toBe(title);
    expect(approval?.reason).toContain("Reviewer: Still wrong");
    expect(approval?.reason).toContain("Findings:\n1. [important] Missing null check (a.txt:2)");
    expect(approval?.reason).toContain(
      "\nFix: the worker makes one last fix for these findings, with no review after it, and the run goes on.\nAccept: the run goes on without a fix.\nDecline: the run stops.",
    );
    await json(
      await server.request("POST", `/api/attention/approvals/${approval?.id}/approve`, {}),
    );
    await until(async () =>
      (await chat(server, run.askingAgentId as string)).some((message) =>
        message.includes(`Request: ${title}`),
      ),
    );
  });

  it("fix starts one last worker fix with the findings, and the run passes with no review after it", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, FIX, LAST_FIX], reviewer: [REVISE, REVISE] }),
    });
    const { run } = await runUntil(server, "fixlast", withReview("rounds = 2"), "waiting_user");
    const [approval] = await openApprovals(server);

    await json(
      await server.request("POST", `/api/attention/approvals/${approval?.id}/approve`, {}),
    );

    await until(async () => (await getRun(server, run.id)).state === "passed");
    const done = await getRun(server, run.id);
    expect(kinds(done)).toEqual(["task1", "review1", "fix1", "review2", "fix2"]);
    const lastFix = done.turns.at(-1) as PipelineTurn;
    const prompt = (await chat(server, lastFix.agentId)).find((message) =>
      message.includes(`Turn: ${lastFix.id}`),
    );
    expect(prompt).toContain("[important] Missing null check (a.txt:2)");
    expect(prompt).toContain("This is the last fix: no review follows it.");
    expect(done.message).toBeUndefined();
    await until(async () =>
      (await chat(server, run.askingAgentId as string)).some((message) =>
        message.includes(
          "The user chose fix: the worker makes one last fix for stage review, with no review after it; then the run goes on.",
        ),
      ),
    );
  });

  it("stops the run when the user declines", async () => {
    const server = await start({ env: limited() });
    const { run } = await runUntil(server, "decline", withReview("rounds = 2"), "waiting_user");
    const [approval] = await openApprovals(server);

    await json(
      await server.request("POST", `/api/attention/approvals/${approval?.id}/decline`, {}),
    );

    expect(await getRun(server, run.id)).toMatchObject({
      state: "stopped",
      message: "Declined at the review round limit",
    });
  });

  it("keeps waiting after a restart, and a job retry does not move it on", async () => {
    const home = join(scratch, "home");
    const env = limited();
    const first = await start({ home, env });
    const { run } = await runUntil(first, "restartlimit", withReview("rounds = 2"), "waiting_user");
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000 });
    const stageJob = () =>
      second.services.jobs.list({
        kind: "pipelines.stage",
        states: ["running", "waiting"],
      })[0] as JobView;
    await until(() => stageJob().state === "waiting");
    expect(stageJob().step).toBe("decide");
    const retried = await json<JobView>(
      await second.request("POST", `/api/jobs/${stageJob().id}/retry`),
    );
    await until(() => stageJob().state === "waiting");

    expect(retried.state).toBe("running");
    expect(await getRun(second, run.id)).toMatchObject({ state: "waiting_user" });
    expect(kinds(await getRun(second, run.id))).toEqual(["task1", "review1", "fix1", "review2"]);
    expect(await openApprovals(second)).toHaveLength(1);
  });
});

describe("min_strength_over (R4.4)", () => {
  const WEAK_REVIEW = withReview('model = "fake/weak"', 'min_strength_over = "implement"');
  const SAME_MODEL_REVIEW = withReview('model = "spore/auto"', 'min_strength_over = "implement"');

  it("starts no reviewer of a local worker's own tier, and a settings fix plus a retry starts it", async () => {
    // A local worker still needs a strictly higher tier (R4.4, ADR 0152).
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ summary: "Good", verdict: "approve" }] }),
    });
    writeTiers(server.paths.root, TIERS);
    const { workspaceId } = await workspace(server, "weak");
    userPipeline(server.paths.root, "p", WEAK_REVIEW);
    const { run: started } = await json<{ run: PipelineRun }>(
      await startRun(server, workspaceId),
      201,
    );

    await until(async () => (await getRun(server, started.id)).blocked !== undefined);

    const blocked = await getRun(server, started.id);
    expect(blocked.state).toBe("running");
    expect(blocked.blocked).toContain("fake/weak (tier local)");
    expect(blocked.blocked).toContain("spore/auto (tier local)");
    expect(blocked.turns).toHaveLength(1);
    const records = readFileSync(join(scratch, "record.jsonl"), "utf8");
    expect(records).not.toContain('"PI_SPORE_STAGE_ROLE":"reviewer"');
    writeTiers(server.paths.root, { ...TIERS, "fake/weak": "heavy" });
    await json(await server.request("POST", `/api/pipelines/runs/${started.id}/retry`));
    await until(async () => (await getRun(server, started.id)).state === "passed");
    expect((await getRun(server, started.id)).blocked).toBeUndefined();
  });

  it("starts a reviewer on the worker's own cloud model", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ summary: "Good", verdict: "approve" }] }),
    });
    writeTiers(server.paths.root, { "spore/auto": "medium" });

    const { run } = await runUntil(server, "same-model", SAME_MODEL_REVIEW, "passed");

    expect(kinds(run)).toEqual(["task1", "review1"]);
  });

  it("starts a reviewer on another model of the worker's cloud tier", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ summary: "Good", verdict: "approve" }] }),
    });
    writeTiers(server.paths.root, { "spore/auto": "medium", "fake/mid": "medium" });

    const { run } = await runUntil(
      server,
      "same-tier",
      withReview('model = "fake/mid"', 'min_strength_over = "implement"'),
      "passed",
    );

    expect(kinds(run)).toEqual(["task1", "review1"]);
  });

  it("starts no reviewer on a lower cloud tier", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ summary: "Good", verdict: "approve" }] }),
    });
    writeTiers(server.paths.root, { "spore/auto": "medium", "fake/weak": "light" });
    const { workspaceId } = await workspace(server, "lower-tier");
    userPipeline(server.paths.root, "p", WEAK_REVIEW);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    await until(async () => (await getRun(server, run.id)).blocked !== undefined);

    expect((await getRun(server, run.id)).blocked).toContain(
      "fake/weak (tier light) is not above spore/auto (tier medium)",
    );
  });

  it("accepts a reviewer that really ran on the worker's cloud tier", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE],
        reviewer: [{ summary: "Good", verdict: "approve", model: "fake/mid" }],
      }),
    });
    writeTiers(server.paths.root, { ...TIERS, "spore/auto": "medium" });

    const { run } = await runUntil(
      server,
      "equal-used",
      withReview('model = "fake/strong"', 'min_strength_over = "implement"'),
      "passed",
    );

    expect(kinds(run)).toEqual(["task1", "review1"]);
  });

  it("answers 409 to a retry of a run with no waiting job", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { run } = await runUntil(server, "noretry", IMPLEMENT, "passed");

    const response = await server.request("POST", `/api/pipelines/runs/${run.id}/retry`);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "run_not_waiting" } });
  });

  it("names the missing tier setting when the reviewer model has no tier", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE], reviewer: [] }) });
    writeTiers(server.paths.root, { "spore/auto": "local" });
    const { workspaceId } = await workspace(server, "notier");
    userPipeline(
      server.paths.root,
      "p",
      withReview('model = "fake/unlisted"', 'min_strength_over = "implement"'),
    );
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    await until(async () => (await getRun(server, run.id)).blocked !== undefined);

    expect((await getRun(server, run.id)).blocked).toContain("fake/unlisted has no tier");
  });

  it("fails the run when the reviewer ran on a weaker model than it started on", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE],
        reviewer: [{ summary: "Good", verdict: "approve", model: "fake/weak" }],
      }),
    });
    writeTiers(server.paths.root, { ...TIERS, "spore/auto": "light" });
    const { run } = await runUntil(
      server,
      "weaker",
      withReview('model = "fake/strong"', 'min_strength_over = "implement"'),
      "failed",
    );

    expect(run.message).toContain("R4.4");
    expect(run.message).toContain("fake/weak (tier local) is not above spore/auto (tier light)");
  });
});

describe("a stage agent whose turn failed", () => {
  /** A model server failure of the moment: Pi is alive, and its next request works (ADR 0201). */
  const ENGINE = "the engine stopped unexpectedly (exit code 1); the next request restarts it";
  const APPROVE = { summary: "Good", verdict: "approve" };

  const launches = () =>
    readFileSync(join(scratch, "record.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string> });

  /** The provider the fake Pi writes on the agent's assistant messages: its `--provider`, else "fake". */
  const providerOf = (agentId: string) => {
    const argv = launches().find((entry) => entry.env.PI_SPORE_AGENT_ID === agentId)?.argv ?? [];
    return argv.includes("--provider") ? argv[argv.indexOf("--provider") + 1] : "fake";
  };

  const agentOf = async (server: TestServer, agentId: string) =>
    (
      await json<{ agent: { title: string; deliveryError?: string } }>(
        await server.request("GET", `/api/agents/${agentId}`),
      )
    ).agent;

  /** Starts a run of `pipeline` and waits until a stage blocks it. */
  async function blockedRun(server: TestServer, name: string, pipeline: string) {
    const { workspaceId } = await workspace(server, name);
    userPipeline(server.paths.root, "p", pipeline);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);
    return { workspaceId, run: await getRun(server, run.id) };
  }

  const retry = async (server: TestServer, runId: string) =>
    json(await server.request("POST", `/api/pipelines/runs/${runId}/retry`));
  const freshAgent = async (server: TestServer, runId: string) =>
    json(await server.request("POST", `/api/pipelines/runs/${runId}/fresh`));

  it("blocks the stage on a reviewer turn the provider refused", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ error: LIMIT }] }),
    });

    const { run } = await blockedRun(server, "refused", withReview());

    const review = run.turns[1] as PipelineTurn;
    expect(run.state).toBe("running");
    expect(run.blocked).toBe(
      `stage review: the model server ${providerOf(review.agentId)} failed for the reviewer agent "Review 1": ${LIMIT}. Retry tells the same agent to continue. Fresh agent starts a fresh reviewer agent for this turn.`,
    );
    expect(review).toMatchObject({ kind: "review", round: 1 });
    expect(review.report).toBeUndefined();
    expect(review.error).toBeUndefined();
  });

  it("starts a fresh reviewer on the role default of the retry for the same round, and passes", async () => {
    let reviewerModel = "before";
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ error: LIMIT }, APPROVE] }),
      roleDefaults: async (role) =>
        role === "reviewer" ? { provider: "fake", modelId: reviewerModel } : {},
    });
    const { workspaceId, run } = await blockedRun(server, "fresh-reviewer", withReview());
    const failed = run.turns[1] as PipelineTurn;

    reviewerModel = "after";
    await freshAgent(server, run.id);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const passed = await getRun(server, run.id);
    expect(passed.blocked).toBeUndefined();
    expect(kinds(passed)).toEqual(["task1", "review1", "review1"]);
    const fresh = passed.turns[2] as PipelineTurn;
    expect(fresh.agentId).not.toBe(failed.agentId);
    expect(fresh.report?.verdict).toBe("approve");
    expect(passed.turns[1]?.error).toBe(run.blocked);
    expect((await agentOf(server, failed.agentId)).title).toBe("Review 1 (failed)");
    const { agents } = await json<{ agents: { id: string }[] }>(
      await server.request("GET", `/api/agents?workspaceId=${workspaceId}`),
    );
    expect(agents.map((agent) => agent.id)).toContain(failed.agentId);
    const argv = launches().find((entry) => entry.env.PI_SPORE_AGENT_ID === fresh.agentId)
      ?.argv as string[];
    expect(argv[argv.indexOf("--model") + 1]).toBe("after");
  });

  it("retries a blocked run whose stage job a stray wake is running again", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ error: LIMIT }, APPROVE] }),
    });
    const { workspaceId, run } = await blockedRun(server, "stray-wake", withReview());

    // The job runs `await` again and still has its error, so the run shows `blocked` and Retry must work.
    server.services.jobs.wake("pipelines.stage", workspaceId);
    await freshAgent(server, run.id);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    expect(kinds(await getRun(server, run.id))).toEqual(["task1", "review1", "review1"]);
  });

  it("starts a fresh worker for a crashed task turn, and the run passes", async () => {
    const server = await start({ env: scriptEnv({ worker: ["crash", DONE] }) });
    const { run } = await blockedRun(server, "crashed", IMPLEMENT);
    const failed = run.turns[0] as PipelineTurn;
    expect(run.blocked).toContain("boom");
    expect(run.workerAgentId).toBe(failed.agentId);

    await freshAgent(server, run.id);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const passed = await getRun(server, run.id);
    expect(kinds(passed)).toEqual(["task1", "task1"]);
    expect(passed.turns[1]?.agentId).not.toBe(failed.agentId);
    expect(passed.workerAgentId).toBe(passed.turns[1]?.agentId);
    expect((await agentOf(server, failed.agentId)).title).toBe("implement (failed)");
  });

  it("blocks the stage when Pi refuses the task, and Fresh agent gives it to a fresh worker", async () => {
    const NO_KEY =
      "No API key found for anthropic. Use /login to log into a provider via OAuth or API key.";
    const refuse = join(scratch, "refuse");
    writeFileSync(refuse, NO_KEY);
    const server = await start({
      env: { ...scriptEnv({ worker: [DONE] }), FAKE_PI_REFUSE_FILE: refuse },
    });
    const { run } = await blockedRun(server, "no-key", IMPLEMENT);
    const failed = run.turns[0] as PipelineTurn;
    expect(run.blocked).toBe(
      `stage implement: the worker agent "implement" failed: ${NO_KEY}. Retry tells the same agent to continue. Fresh agent starts a fresh worker agent for this turn.`,
    );

    rmSync(refuse);
    await freshAgent(server, run.id);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const passed = await getRun(server, run.id);
    expect(kinds(passed)).toEqual(["task1", "task1"]);
    expect(passed.turns[1]?.agentId).not.toBe(failed.agentId);
    expect((await agentOf(server, failed.agentId)).title).toBe("implement (failed)");
    // Retry drops the old agent's refused task, so it never gets it later, such as when the workspace is resumed.
    expect((await agentOf(server, failed.agentId)).deliveryError).toBeUndefined();
  });

  it("gives a refused fix turn to a fresh worker, and the next review round runs", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, { error: LIMIT }, FIX],
        reviewer: [{ summary: "Not yet", verdict: "revise", findings: [FINDING] }, APPROVE],
      }),
    });
    const { run } = await blockedRun(server, "refused-fix", withReview("rounds = 2"));
    expect(kinds(run)).toEqual(["task1", "review1", "fix1"]);

    await freshAgent(server, run.id);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const passed = await getRun(server, run.id);
    expect(kinds(passed)).toEqual(["task1", "review1", "fix1", "fix1", "review2"]);
    const [task, , failedFix, fix] = passed.turns as PipelineTurn[];
    expect(failedFix?.error).toContain(LIMIT);
    expect(fix?.agentId).not.toBe(task?.agentId);
    expect(passed.workerAgentId).toBe(fix?.agentId);
    expect(fix?.report?.summary).toBe(FIX.summary);
  });

  const NPM_TEST = { error: LIMIT, calls: [{ name: "bash", arguments: { command: "npm test" } }] };
  const firstMessage = async (server: TestServer, agentId: string) =>
    (await chat(server, agentId)).find((message) => message.startsWith("user: ")) as string;
  const sessionOf = (server: TestServer, agentId: string) =>
    server.store.get<{ session_file: string }>(
      "SELECT session_file FROM agents_agents WHERE id = ?",
      agentId,
    )?.session_file as string;

  it("gives the fresh worker of a task turn a handoff note, and counts the attempt", async () => {
    const server = await start({ env: scriptEnv({ worker: [NPM_TEST, DONE] }) });
    const { workspaceId, folder } = await workspace(server, "handoff", { git: true });
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);
    const failed = (await getRun(server, run.id)).turns[0] as PipelineTurn;

    // Committed, so the uncommitted check (card 01M7G34F) lets the fresh worker's report through.
    writeFileSync(join(folder, "half-done.txt"), "the failed agent's work\n");
    execFileSync("git", ["add", "half-done.txt"], { cwd: folder });
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "half"],
      { cwd: folder },
    );
    await freshAgent(server, run.id);
    const passed = await passedRun(server, run.id);

    const fresh = passed.turns[1] as PipelineTurn;
    expect(fresh.agentId).not.toBe(failed.agentId);
    expect(fresh.attempts).toBe(2);
    const note = await firstMessage(server, fresh.agentId);
    expect(note).toContain("This is attempt 2 of this turn.");
    expect(note).toContain('The last agent "implement');
    expect(note).toContain(`Its session file: ${sessionOf(server, failed.agentId)}`);
    expect(note).toContain('- bash {"command":"npm test"}');
    expect(note).toContain("Committed since main:\n- added half-done.txt (+1 -0)");
    expect(note).toContain("Uncommitted:\n(none)");
    expect(note).toContain("## Brief");
    expect(note).not.toContain("Retry tells the same agent");
  });

  it("gives the fresh worker of a fix turn a handoff note before the findings", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, NPM_TEST, FIX],
        reviewer: [{ summary: "Not yet", verdict: "revise", findings: [FINDING] }, APPROVE],
      }),
    });
    const { run } = await blockedRun(server, "handoff-fix", withReview("rounds = 2"));

    await freshAgent(server, run.id);
    const passed = await passedRun(server, run.id);

    const fix = passed.turns[3] as PipelineTurn;
    expect(fix).toMatchObject({ kind: "fix", attempts: 2 });
    const note = await firstMessage(server, fix.agentId);
    expect(note).toContain("This is attempt 2 of this turn.");
    expect(note).toContain('- bash {"command":"npm test"}');
    expect(note).toContain("(no version control shows the changes)");
    expect(note).toContain('The reviewer of stage "review" asked for changes.');
    expect(note).toContain("1. [important] Missing null check (a.txt:2)");
  });

  it("hands the latest failed fix worker's work to the next fresh worker", async () => {
    const CHECK = {
      error: LIMIT,
      calls: [{ name: "bash", arguments: { command: "npm run check" } }],
    };
    const server = await start({
      env: scriptEnv({
        worker: [DONE, NPM_TEST, CHECK, FIX],
        reviewer: [{ summary: "Not yet", verdict: "revise", findings: [FINDING] }, APPROVE],
      }),
    });
    const { run } = await blockedRun(server, "handoff-fix-twice", withReview("rounds = 2"));
    await freshAgent(server, run.id);
    await until(async () => {
      const again = await getRun(server, run.id);
      return again.turns.length === 4 && again.blocked !== undefined;
    });
    const second = (await getRun(server, run.id)).turns[3] as PipelineTurn;

    await freshAgent(server, run.id);
    const passed = await passedRun(server, run.id);

    expect(kinds(passed)).toEqual(["task1", "review1", "fix1", "fix1", "fix1", "review2"]);
    const fix = passed.turns[4] as PipelineTurn;
    expect(fix).toMatchObject({ kind: "fix", attempts: 3 });
    const note = await firstMessage(server, fix.agentId);
    expect(note).toContain("This is attempt 3 of this turn.");
    expect(note).toContain(`Its session file: ${sessionOf(server, second.agentId)}`);
    expect(note).toContain('- bash {"command":"npm run check"}');
    expect(note).not.toContain('"npm test"');
    expect((await agentOf(server, second.agentId)).title).toBe("review (failed)");
    const first = passed.turns[2] as PipelineTurn;
    expect((await agentOf(server, first.agentId)).title).toBe("implement (failed)");
  });

  const continueOf = (turnId: string, failure: string, attempt: number) =>
    [
      `user: Your last turn failed: ${failure}. This is attempt ${attempt} of this turn.`,
      "Check where you stopped (git status, your last tool results), then finish the turn and call report with this turn as before.",
      "",
      `Turn: ${turnId}`,
    ].join("\n");
  const continues = async (server: TestServer, agentId: string) =>
    (await chat(server, agentId)).filter((message) =>
      message.startsWith("user: Your last turn failed: "),
    );
  const nudgeOf = (turnId: string, failure: string) =>
    [
      `user: Your model call failed: ${failure}.`,
      "Check where you stopped (git status, your last tool results), then finish the turn and call report with this turn.",
      "",
      `Turn: ${turnId}`,
    ].join("\n");
  const nudges = async (server: TestServer, agentId: string) =>
    (await chat(server, agentId)).filter((message) =>
      message.startsWith("user: Your model call failed: "),
    );
  const passedRun = async (server: TestServer, runId: string) => {
    await until(async () => (await getRun(server, runId)).state === "passed");
    return getRun(server, runId);
  };

  it("names the model server, and Retry tells the same worker to continue the turn", async () => {
    const server = await start({ env: scriptEnv({ worker: [{ error: LIMIT }, DONE] }) });
    const { run } = await blockedRun(server, "continue", IMPLEMENT);
    const turn = run.turns[0] as PipelineTurn;
    expect(run.blocked).toBe(
      `stage implement: the model server ${providerOf(turn.agentId)} failed for the worker agent "implement": ${LIMIT}. Retry tells the same agent to continue. Fresh agent starts a fresh worker agent for this turn.`,
    );

    await retry(server, run.id);
    const passed = await passedRun(server, run.id);

    expect(kinds(passed)).toEqual(["task1"]);
    const [continued] = passed.turns as PipelineTurn[];
    expect(continued).toMatchObject({ id: turn.id, agentId: turn.agentId, attempts: 2 });
    expect(continued?.error).toBeUndefined();
    expect(continued?.report?.summary).toBe("Done");
    expect(await continues(server, turn.agentId)).toEqual([continueOf(turn.id, LIMIT, 2)]);
    expect((await agentOf(server, turn.agentId)).title).toBe("implement");
    // A usage limit blocks at once: a nudge would fail the same way (ADR 0201).
    expect(await nudges(server, turn.agentId)).toEqual([]);
  });

  it("nudges the worker once on a model server error, and the run passes with no Retry", async () => {
    const server = await start({ env: scriptEnv({ worker: [{ error: ENGINE }, DONE] }) });
    const { workspaceId } = await workspace(server, "nudge");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    const passed = await passedRun(server, run.id);

    expect(passed.blocked).toBeUndefined();
    expect(kinds(passed)).toEqual(["task1"]);
    const task = passed.turns[0] as PipelineTurn;
    // The same agent went on: one turn with one attempt (the view omits `attempts` then), still the run's worker.
    expect(task).toMatchObject({ agentId: passed.workerAgentId as string });
    expect(task.attempts).toBeUndefined();
    expect(task.report?.summary).toBe("Done");
    expect((await agentOf(server, task.agentId)).title).toBe("implement");
    expect(await nudges(server, task.agentId)).toEqual([nudgeOf(task.id, ENGINE)]);
  });

  it("blocks on the second model server error, and Retry gives the turn a fresh nudge", async () => {
    const server = await start({
      env: scriptEnv({ worker: [{ error: ENGINE }, { error: ENGINE }, { error: ENGINE }, DONE] }),
    });
    const { run } = await blockedRun(server, "nudge-twice", IMPLEMENT);
    const turn = run.turns[0] as PipelineTurn;
    expect(run.blocked).toBe(
      `stage implement: the model server ${providerOf(turn.agentId)} failed for the worker agent "implement": ${ENGINE}. Retry tells the same agent to continue. Fresh agent starts a fresh worker agent for this turn.`,
    );
    expect(await nudges(server, turn.agentId)).toEqual([nudgeOf(turn.id, ENGINE)]);

    await retry(server, run.id);
    const passed = await passedRun(server, run.id);

    expect(kinds(passed)).toEqual(["task1"]);
    expect(passed.turns[0]).toMatchObject({ id: turn.id, agentId: turn.agentId, attempts: 2 });
    expect(await continues(server, turn.agentId)).toEqual([continueOf(turn.id, ENGINE, 2)]);
    // The Retry reset the nudge, so the third error got one more.
    expect(await nudges(server, turn.agentId)).toEqual([
      nudgeOf(turn.id, ENGINE),
      nudgeOf(turn.id, ENGINE),
    ]);
  });

  it("restarts the same worker on its session file when its Pi process exited", async () => {
    const server = await start({ env: scriptEnv({ worker: ["crash", DONE] }) });
    const { run } = await blockedRun(server, "continue-crash", IMPLEMENT);
    const turn = run.turns[0] as PipelineTurn;

    await retry(server, run.id);
    const passed = await passedRun(server, run.id);

    expect(passed.turns).toHaveLength(1);
    expect(passed.turns[0]).toMatchObject({ id: turn.id, agentId: turn.agentId, attempts: 2 });
    const own = launches().filter((entry) => entry.env.PI_SPORE_AGENT_ID === turn.agentId);
    expect(own).toHaveLength(2);
    const argv = own[1]?.argv as string[];
    const session = server.store.get<{ session_file: string }>(
      "SELECT session_file FROM agents_agents WHERE id = ?",
      turn.agentId,
    )?.session_file;
    expect(argv[argv.indexOf("--session") + 1]).toBe(session);
  });

  it("counts one attempt more for each Retry", async () => {
    const server = await start({
      env: scriptEnv({ worker: [{ error: LIMIT }, { error: LIMIT }, DONE] }),
    });
    const { run } = await blockedRun(server, "attempts", IMPLEMENT);
    const turn = run.turns[0] as PipelineTurn;

    await retry(server, run.id);
    await until(async () => {
      const again = await getRun(server, run.id);
      return again.turns[0]?.attempts === 2 && again.blocked !== undefined;
    });
    await retry(server, run.id);
    const passed = await passedRun(server, run.id);

    expect(passed.turns).toHaveLength(1);
    expect(passed.turns[0]).toMatchObject({ id: turn.id, agentId: turn.agentId, attempts: 3 });
    expect(await continues(server, turn.agentId)).toEqual([
      continueOf(turn.id, LIMIT, 2),
      continueOf(turn.id, LIMIT, 3),
    ]);
  });

  it("continues the same reviewer on Retry", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ error: LIMIT }, APPROVE] }),
    });
    const { run } = await blockedRun(server, "continue-review", withReview());
    const review = run.turns[1] as PipelineTurn;

    await retry(server, run.id);
    const passed = await passedRun(server, run.id);

    expect(kinds(passed)).toEqual(["task1", "review1"]);
    expect(passed.turns[1]).toMatchObject({ id: review.id, agentId: review.agentId, attempts: 2 });
    expect(passed.turns[1]?.report?.verdict).toBe("approve");
  });

  it("continues the same worker in a fix turn on Retry", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, { error: LIMIT }, FIX],
        reviewer: [{ summary: "Not yet", verdict: "revise", findings: [FINDING] }, APPROVE],
      }),
    });
    const { run } = await blockedRun(server, "continue-fix", withReview("rounds = 2"));
    const fix = run.turns[2] as PipelineTurn;

    await retry(server, run.id);
    const passed = await passedRun(server, run.id);

    expect(kinds(passed)).toEqual(["task1", "review1", "fix1", "review2"]);
    expect(passed.turns[2]).toMatchObject({ id: fix.id, agentId: fix.agentId, attempts: 2 });
    expect(fix.agentId).toBe(run.turns[0]?.agentId);
    expect(passed.turns[2]?.report?.summary).toBe(FIX.summary);
  });

  it("continues a worker that ended its turn twice without a report", async () => {
    const server = await start({ env: scriptEnv({ worker: ["silent", "silent", DONE] }) });
    const { run } = await blockedRun(server, "continue-silent", IMPLEMENT);
    const turn = run.turns[0] as PipelineTurn;

    await retry(server, run.id);
    const passed = await passedRun(server, run.id);

    expect(passed.turns).toHaveLength(1);
    expect(passed.turns[0]).toMatchObject({ id: turn.id, agentId: turn.agentId, attempts: 2 });
    expect(await continues(server, turn.agentId)).toEqual([
      continueOf(turn.id, "you ended your turn twice without a report", 2),
    ]);
  });

  it("sends the continue message of a Retry on a paused run only after Resume", async () => {
    const server = await start({ env: scriptEnv({ worker: [{ error: LIMIT }, DONE] }) });
    const { workspaceId, run } = await blockedRun(server, "continue-paused", IMPLEMENT);
    const turn = run.turns[0] as PipelineTurn;
    const stageJob = () =>
      server.services.jobs.list({ kind: "pipelines.stage", key: workspaceId }).at(-1) as JobView;
    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/pause`));

    const before = stageJob().updatedAt;
    await retry(server, run.id);
    await until(() => stageJob().state === "waiting" && stageJob().updatedAt > before);
    expect(await continues(server, turn.agentId)).toEqual([]);

    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/resume`));
    const passed = await passedRun(server, run.id);

    expect(passed.turns[0]).toMatchObject({ id: turn.id, attempts: 2 });
    expect(await continues(server, turn.agentId)).toEqual([continueOf(turn.id, LIMIT, 2)]);
    expect((await chat(server, turn.agentId)).filter((m) => m === resumeMessage(turn.id))).toEqual(
      [],
    );
  });

  it("stays blocked after a restart and starts no new stage agent", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({ worker: [DONE], reviewer: [{ error: LIMIT }, APPROVE] });
    const first = await start({ home, env });
    const { workspaceId, run } = await blockedRun(first, "restart-blocked", withReview());
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000 });
    const stageJob = () =>
      second.services.jobs.list({
        kind: "pipelines.stage",
        key: workspaceId,
        states: ["running", "waiting"],
      })[0] as JobView;
    await until(() => stageJob().state === "waiting" && stageJob().error !== null);

    const after = await getRun(second, run.id);
    expect(after.blocked).toBe(run.blocked);
    // An open turn's model is its agent's live one, and the new server has no process for the stage agent that
    // already ended. Every stored field of the turns is the same.
    const stored = (turns: PipelineTurn[]) => turns.map((turn) => ({ ...turn, model: undefined }));
    expect(stored(after.turns)).toEqual(stored(run.turns));
    expect(launches().filter((launch) => launch.env.PI_SPORE_CHAT_KIND === "stage")).toHaveLength(
      2,
    );
  });
});

const reminderOf = (turnId: string) =>
  `user: You ended your turn without calling report. Finish the work, then call report with this turn.\n\nTurn: ${turnId}`;

describe("a stage agent that ends its turn without a report (ADR 0169)", () => {
  const reminders = async (server: TestServer, agentId: string, turnId: string) =>
    (await chat(server, agentId)).filter((message) => message === reminderOf(turnId));

  /** Starts a run of IMPLEMENT and waits until a stage blocks it. */
  async function blockedRun(server: TestServer, name: string) {
    const { workspaceId, agentId } = await workspace(server, name);
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);
    return { agentId, run: await getRun(server, run.id) };
  }

  it("reminds the worker once, and the run passes when it reports after that", async () => {
    const server = await start({ env: scriptEnv({ worker: ["silent", DONE] }) });
    const { workspaceId } = await workspace(server, "reminded");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    await until(async () => (await getRun(server, run.id)).state === "passed");

    const passed = await getRun(server, run.id);
    const [turn] = passed.turns as PipelineTurn[];
    expect(passed.turns).toHaveLength(1);
    expect(turn?.report?.summary).toBe("Done");
    expect(
      await reminders(server, passed.workerAgentId as string, turn?.id as string),
    ).toHaveLength(1);
  });

  it("blocks the run when the worker ends its turn twice without a report, and tells the asking chat once", async () => {
    const server = await start({ env: scriptEnv({ worker: ["silent", "silent"] }) });

    const { agentId, run } = await blockedRun(server, "twice");

    const [turn] = run.turns as PipelineTurn[];
    expect(run.state).toBe("running");
    expect(run.blocked).toBe(
      'stage implement: the worker agent "implement" ended its turn twice without a report. Retry tells the same agent to continue. Fresh agent starts a fresh worker agent for this turn.',
    );
    expect(await reminders(server, run.workerAgentId as string, turn?.id as string)).toHaveLength(
      1,
    );
    const messages = async () =>
      (await chat(server, agentId)).filter(
        (line) => line.startsWith("user: ") && line.includes("is blocked at stage"),
      );
    await until(async () => (await messages()).length > 0);
    expect(await messages()).toHaveLength(1);
    expect((await messages())[0]).toContain("ended its turn twice without a report");
  });

  it("starts a fresh worker on Fresh agent, and the run passes", async () => {
    const server = await start({ env: scriptEnv({ worker: ["silent", "silent", DONE] }) });
    const { run } = await blockedRun(server, "retry");
    const stuck = run.workerAgentId as string;

    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/fresh`));
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const passed = await getRun(server, run.id);
    const last = passed.turns.at(-1) as PipelineTurn;
    expect(last.agentId).not.toBe(stuck);
    expect(last.report?.summary).toBe("Done");
    const { agent } = await json<{ agent: { title: string } }>(
      await server.request("GET", `/api/agents/${stuck}`),
    );
    expect(agent.title).toBe("implement (failed)");
  });

  it("keeps the reminder across a restart, so the next end without a report blocks", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({ worker: ["silent", "hang", "silent"] });
    const first = await start({ home, env });
    const { workspaceId } = await workspace(first, "restart");
    userPipeline(home, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(first, workspaceId), 201);
    await until(async () => (await getRun(first, run.id)).turns.length > 0);
    const { workerAgentId, turns } = await getRun(first, run.id);
    const turnId = turns[0]?.id as string;
    await until(async () => (await reminders(first, workerAgentId as string, turnId)).length > 0);
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000 });
    await until(async () => (await getRun(second, run.id)).blocked !== undefined);

    expect((await getRun(second, run.id)).blocked).toContain(
      "ended its turn twice without a report",
    );
    expect(await reminders(second, workerAgentId as string, turnId)).toHaveLength(1);
  });
});

const resumeMessage = (turnId: string) =>
  `user: The user resumed the pipeline. Finish the work, then call report with this turn.\n\nTurn: ${turnId}`;

describe("pause and resume (ADR 0187)", () => {
  const APPROVE = { summary: "Good", verdict: "approve" };
  const pause = (server: TestServer, runId: string) =>
    server.request("POST", `/api/pipelines/runs/${runId}/pause`);
  const resume = (server: TestServer, runId: string) =>
    server.request("POST", `/api/pipelines/runs/${runId}/resume`);
  const stageJob = (server: TestServer, workspaceId: string) =>
    server.services.jobs.list({ kind: "pipelines.stage", key: workspaceId }).at(-1) as JobView;
  /** Runs `act`, then waits until the stage job has taken a step and waits again, so a missing pause shows up. */
  async function settleAfter(server: TestServer, workspaceId: string, act: () => Promise<unknown>) {
    const before = stageJob(server, workspaceId).updatedAt;
    await act();
    await until(() => {
      const job = stageJob(server, workspaceId);
      return job.state === "waiting" && job.updatedAt > before;
    });
  }
  const reportAs = async (server: TestServer, turn: PipelineTurn, body: object, ws: string) =>
    json(await asAgent(server, turn.agentId, ws)("POST", "reports", { turn: turn.id, ...body }));

  it("starts no round 2 reviewer while a fix turn's report waits, and goes on after Resume", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, "hang"], reviewer: [REVISE, APPROVE] }),
    });
    const { workspaceId } = await workspace(server, "pause-fix");
    userPipeline(server.paths.root, "p", withReview("rounds = 2"));
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).turns.length === 3);

    const paused = await json<{ run: PipelineRun }>(await pause(server, run.id));
    expect(paused.run).toMatchObject({ state: "running", paused: true });
    const fix = (await getRun(server, run.id)).turns[2] as PipelineTurn;
    await settleAfter(server, workspaceId, () =>
      reportAs(server, fix, { summary: "Fixed" }, workspaceId),
    );

    const held = await getRun(server, run.id);
    expect(kinds(held)).toEqual(["task1", "review1", "fix1"]);
    expect(held).toMatchObject({ state: "running", paused: true });
    expect(held.turns[2]?.report?.summary).toBe("Fixed");

    const resumed = await json<{ run: PipelineRun }>(await resume(server, run.id));
    expect(resumed.run.paused).toBeUndefined();
    await until(async () => (await getRun(server, run.id)).state === "passed");
    expect(kinds(await getRun(server, run.id))).toEqual(["task1", "review1", "fix1", "review2"]);
  });

  it("starts no fix turn while a review's report waits, and starts it after Resume", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, { summary: "Fixed" }], reviewer: ["hang", APPROVE] }),
    });
    const { workspaceId } = await workspace(server, "pause-review");
    userPipeline(server.paths.root, "p", withReview("rounds = 2"));
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).turns.length === 2);
    await json(await pause(server, run.id));
    const review = (await getRun(server, run.id)).turns[1] as PipelineTurn;

    await settleAfter(server, workspaceId, () => reportAs(server, review, REVISE, workspaceId));

    const held = await getRun(server, run.id);
    expect(kinds(held)).toEqual(["task1", "review1"]);
    expect(held.paused).toBe(true);

    await json(await resume(server, run.id));
    await until(async () => (await getRun(server, run.id)).state === "passed");
    expect(kinds(await getRun(server, run.id))).toEqual(["task1", "review1", "fix1", "review2"]);
  });

  it("stays paused and starts nothing after a restart, and Resume goes on to the end", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({
      worker: [DONE, "hang", { summary: "Fixed after resume" }],
      reviewer: [REVISE, APPROVE],
    });
    const first = await start({ home, env });
    const { workspaceId } = await workspace(first, "pause-restart");
    userPipeline(home, "p", withReview("rounds = 2"));
    const { run } = await json<{ run: PipelineRun }>(await startRun(first, workspaceId), 201);
    await until(async () => (await getRun(first, run.id)).turns.length === 3);
    await json(await pause(first, run.id));
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000, startAt: 1_700_000_100_000 });
    await until(() => stageJob(second, workspaceId).state === "waiting");

    const held = await getRun(second, run.id);
    expect(held).toMatchObject({ state: "running", paused: true });
    expect(kinds(held)).toEqual(["task1", "review1", "fix1"]);
    expect(held.blocked).toBeUndefined();

    await json(await resume(second, run.id));
    await until(async () => (await getRun(second, run.id)).state === "passed");
    expect(kinds(await getRun(second, run.id))).toEqual(["task1", "review1", "fix1", "review2"]);
  });

  it("sends no ADR 0169 reminder to a turn that ends without a report during the pause, and one resume message after Resume", async () => {
    const server = await start({ env: scriptEnv({ worker: ["silent", DONE] }) });
    const { workspaceId, folder } = await workspace(server, "pause-silent");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    // The worker holds its first turn until the run is paused, so its silent end falls in the pause.
    const hold = join(folder, ".fake-pi-hold-turn");
    writeFileSync(hold, "");
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).workerAgentId !== undefined);
    const { workerAgentId, turns } = await getRun(server, run.id);
    const workerId = workerAgentId as string;
    const turnId = turns[0]?.id as string;
    await json(await pause(server, run.id));

    rmSync(hold);
    await until(() => said(server, workerId).some((message) => message.startsWith("assistant:")));
    await until(
      async () =>
        (
          await json<{ agent: { status: string } }>(
            await server.request("GET", `/api/agents/${workerId}`),
          )
        ).agent.status === "idle",
    );
    await settleAfter(server, workspaceId, async () =>
      server.services.jobs.wake("pipelines.stage", workspaceId),
    );

    const held = await getRun(server, run.id);
    expect(held).toMatchObject({ state: "running", paused: true });
    expect(held.blocked).toBeUndefined();
    expect(await chat(server, workerId)).not.toContain(reminderOf(turnId));

    await json(await resume(server, run.id));
    await until(async () => (await getRun(server, run.id)).state === "passed");
    const messages = await chat(server, workerId);
    expect(messages.filter((message) => message === resumeMessage(turnId))).toHaveLength(1);
    expect(messages).not.toContain(reminderOf(turnId));
  });

  it("starts no reviewer when Pause lands while the advance step reads, and starts it after Resume", async () => {
    let entered = false;
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [APPROVE] }),
      roleDefaults: async (role) => {
        if (role === "reviewer") {
          entered = true;
          await released;
        }
        return {};
      },
    });
    const { workspaceId } = await workspace(server, "pause-advance");
    userPipeline(server.paths.root, "p", withReview());
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(() => entered);
    await json(await pause(server, run.id));
    const before = stageJob(server, workspaceId).updatedAt;

    release();
    await until(() => {
      const job = stageJob(server, workspaceId);
      return job.state === "waiting" && job.updatedAt > before;
    });

    const held = await getRun(server, run.id);
    expect(kinds(held)).toEqual(["task1"]);
    expect(held).toMatchObject({ state: "running", paused: true });

    await json(await resume(server, run.id));
    await until(async () => (await getRun(server, run.id)).state === "passed");
    expect(kinds(await getRun(server, run.id))).toEqual(["task1", "review1"]);
  });

  it("starts no fresh fix worker when Pause lands while the handoff note reads, and starts it after Resume", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, { error: LIMIT }, FIX],
        reviewer: [{ summary: "Not yet", verdict: "revise", findings: [FINDING] }, APPROVE],
      }),
    });
    const manager = (servers.at(-1) as (typeof servers)[number]).agents.manager();
    const real = manager.handoff.bind(manager);
    let entered = false;
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    manager.handoff = async (id) => {
      entered = true;
      await released;
      return real(id);
    };
    const { workspaceId } = await workspace(server, "pause-handoff");
    userPipeline(server.paths.root, "p", withReview("rounds = 2"));
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);
    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/fresh`));
    await until(() => entered);
    await json(await pause(server, run.id));
    const before = stageJob(server, workspaceId).updatedAt;

    release();
    await until(() => {
      const job = stageJob(server, workspaceId);
      return job.state === "waiting" && job.updatedAt > before;
    });

    const held = await getRun(server, run.id);
    expect(kinds(held)).toEqual(["task1", "review1", "fix1"]);
    expect(held).toMatchObject({ state: "running", paused: true });
    await json(await resume(server, run.id));
    await until(async () => (await getRun(server, run.id)).state === "passed");
    expect(kinds(await getRun(server, run.id))).toEqual([
      "task1",
      "review1",
      "fix1",
      "fix1",
      "review2",
    ]);
  });

  /**
   * Holds `endedRun` from its `from`-th true answer on, until `release`: the pipeline's `await` step is then mid-read
   * when the test pauses.
   */
  function holdEndedRun(from: number) {
    const manager = (servers.at(-1) as (typeof servers)[number]).agents.manager();
    const real = manager.endedRun.bind(manager);
    let ended = 0;
    let entered = false;
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    manager.endedRun = async (id) => {
      if (!(await real(id))) return false;
      ended += 1;
      if (ended >= from) {
        entered = true;
        await released;
      }
      return true;
    };
    return { entered: () => entered, release: () => release() };
  }

  /** Starts a run of IMPLEMENT, pauses it while `endedRun` is held, and releases the read; the job settles. */
  async function pauseDuringEndedRun(server: TestServer, name: string, from: number) {
    const held = holdEndedRun(from);
    const { workspaceId } = await workspace(server, name);
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(() => held.entered());
    await json(await pause(server, run.id));
    const before = stageJob(server, workspaceId).updatedAt;
    held.release();
    await until(() => {
      const job = stageJob(server, workspaceId);
      return job.state === "waiting" && job.updatedAt > before;
    });
    const stopped = await getRun(server, run.id);
    return { run: stopped, workerId: stopped.workerAgentId as string, workspaceId };
  }

  it("sends no reminder when Pause lands while await reads whether the turn ended", async () => {
    const server = await start({ env: scriptEnv({ worker: ["silent", DONE] }) });

    const { run, workerId } = await pauseDuringEndedRun(server, "pause-reminder", 1);

    const turnId = run.turns[0]?.id as string;
    expect(run).toMatchObject({ state: "running", paused: true });
    expect(await chat(server, workerId)).not.toContain(reminderOf(turnId));
    await json(await resume(server, run.id));
    await until(async () => (await getRun(server, run.id)).state === "passed");
    const messages = await chat(server, workerId);
    expect(messages.filter((message) => message === resumeMessage(turnId))).toHaveLength(1);
    expect(messages).not.toContain(reminderOf(turnId));
  });

  it("raises no ADR 0169 block when Pause lands while await reads the second end of a turn", async () => {
    const server = await start({ env: scriptEnv({ worker: ["silent", "silent", DONE] }) });

    const { run, workspaceId } = await pauseDuringEndedRun(server, "pause-block", 2);

    expect(run).toMatchObject({ state: "running", paused: true });
    // A later step run clears a block at once, so the events the browser saw are the record of one.
    const seen = (server.events.eventsOf(`pipelines:${workspaceId}`) as PipelineEvent[]).flatMap(
      (event) => (event.type === "runs" ? event.runs.filter((entry) => entry.blocked) : []),
    );
    expect(seen).toEqual([]);
    await json(await resume(server, run.id));
    await until(async () => (await getRun(server, run.id)).state === "passed");
    expect((await getRun(server, run.id)).blocked).toBeUndefined();
  });

  it("answers 409 to Pause on an ended run and to Resume on a run that is not paused", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang", DONE] }) });
    const { workspaceId } = await workspace(server, "pause-409");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { runId } = await startAndWork(server, workspaceId);

    const notPaused = await resume(server, runId);
    expect(notPaused.status).toBe(409);
    expect(await notPaused.json()).toMatchObject({ error: { code: "run_not_paused" } });
    await json(await server.request("POST", `/api/pipelines/runs/${runId}/cancel`));

    const ended = await pause(server, runId);
    expect(ended.status).toBe(409);
    expect(await ended.json()).toMatchObject({ error: { code: "run_not_running" } });
  });

  it("makes a repeated Pause a no-op", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId } = await workspace(server, "pause-twice");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { runId } = await startAndWork(server, workspaceId);

    await json(await pause(server, runId));
    const again = await json<{ run: PipelineRun }>(await pause(server, runId));

    expect(again.run.paused).toBe(true);
  });

  it("labels the asking chat Pipeline paused, and lists it as working", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId, agentId } = await workspace(server, "pause-label");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { runId } = await startAndWork(server, workspaceId);
    const label = async () =>
      (
        await json<{ agent: { workingFor?: string } }>(
          await server.request("GET", `/api/agents/${agentId}`),
        )
      ).agent.workingFor;
    await until(async () => (await label()) === "Pipeline: implement");

    await json(await pause(server, runId));
    await until(async () => (await label()) === "Pipeline paused");

    await json(await resume(server, runId));
    await until(async () => (await label()) === "Pipeline: implement");
  });
});

describe("uncommitted work (card 01M7G34F)", () => {
  const commitAll = (folder: string) => {
    execFileSync("git", ["add", "."], { cwd: folder });
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "work"],
      { cwd: folder },
    );
  };
  const blockedFor = (name: string, files: string) =>
    `uncommitted changes in workspace "${name}": 1 file (${files}). Commit them, then Retry.`;
  const refusals = async (server: TestServer, agentId: string) =>
    (await chat(server, agentId)).filter((message) =>
      message.startsWith("assistant: report failed: 409 uncommitted_changes"),
    );

  /** A git workspace with an untracked `extra.txt`, and a run of IMPLEMENT whose worker reports twice. */
  async function dirtyRun(server: TestServer, name: string) {
    const { workspaceId, folder } = await workspace(server, name, { git: true });
    writeFileSync(join(folder, "extra.txt"), "left over\n");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);
    return { folder, run: await getRun(server, run.id) };
  }

  it("refuses the worker's first report once, naming the uncommitted file", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId, folder } = await workspace(server, "refused", { git: true });
    writeFileSync(join(folder, "extra.txt"), "left over\n");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { runId, workerId } = await startAndWork(server, workspaceId);
    const turn = (await getRun(server, runId)).turns[0] as PipelineTurn;
    const worker = asAgent(server, workerId, workspaceId);
    holdJobs(server);

    const first = await worker("POST", "reports", { turn: turn.id, summary: "Done" });
    const second = await worker("POST", "reports", { turn: turn.id, summary: "Done" });

    expect(first.status).toBe(409);
    expect(await first.json()).toEqual({
      error: {
        code: "uncommitted_changes",
        message: `The workspace has uncommitted files: extra.txt. Commit them, then call report again with turn ${turn.id}.`,
      },
    });
    expect((await json<{ turn: PipelineTurn }>(second)).turn.report?.summary).toBe("Done");
  });

  it("blocks the run when the worker reports again with the file still there", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE, DONE] }) });

    const { run } = await dirtyRun(server, "dirty");

    expect(run.state).toBe("running");
    expect(run.blocked).toBe(blockedFor("dirty", "extra.txt"));
    expect(run.turns).toHaveLength(1);
    expect(run.turns[0]?.report?.summary).toBe("Done");
    expect(await refusals(server, run.workerAgentId as string)).toEqual([
      `assistant: report failed: 409 uncommitted_changes: The workspace has uncommitted files: extra.txt. Commit them, then call report again with turn ${run.turns[0]?.id}.`,
    ]);
  });

  it("blocks the run for a staged change that the working copy undid", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE, DONE] }) });
    const { workspaceId, folder } = await workspace(server, "staged", { git: true });
    writeFileSync(join(folder, "a.txt"), "one\nstaged line\n");
    execFileSync("git", ["add", "a.txt"], { cwd: folder });
    writeFileSync(join(folder, "a.txt"), "one\n");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    await until(async () => (await getRun(server, run.id)).blocked !== undefined);

    const blocked = await getRun(server, run.id);
    expect(blocked.blocked).toBe(blockedFor("staged", "a.txt"));
    expect(await refusals(server, blocked.workerAgentId as string)).toHaveLength(1);
  });

  it("passes on Retry after the file is committed", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE, DONE] }) });
    const { folder, run } = await dirtyRun(server, "retried");

    commitAll(folder);
    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/retry`));

    await untilState(server, run.id, "passed");
  });

  it("passes a clean workspace with no refusal", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId, folder } = await workspace(server, "clean", { git: true });
    writeFileSync(join(folder, "work.txt"), "committed\n");
    commitAll(folder);
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    await untilState(server, run.id, "passed");

    const passed = await getRun(server, run.id);
    expect(await refusals(server, passed.workerAgentId as string)).toEqual([]);
    expect(passed.turns).toHaveLength(1);
  });

  it("blocks the run at decide for a file a gate left", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const write = `require("node:fs").writeFileSync("left.txt", "")`;
    const { workspaceId } = await workspace(server, "gated", {
      git: true,
      config: `[actions.check]\nrun = ${JSON.stringify([process.execPath, "-e", write])}\n`,
    });
    userPipeline(
      server.paths.root,
      "p",
      `${IMPLEMENT}\n[[stage]]\nname = "gates"\ngates = ["check"]\n`,
    );
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    await until(async () => (await getRun(server, run.id)).blocked !== undefined);

    const blocked = await getRun(server, run.id);
    expect(blocked).toMatchObject({ state: "running", stageIndex: 1 });
    expect(blocked.blocked).toBe(blockedFor("gated", "left.txt"));
    expect(await refusals(server, blocked.workerAgentId as string)).toEqual([]);
  });
});

describe("the local implementer question (R4.10)", () => {
  const PINNED = `id = "p"

[[stage]]
name = "implement"
role = "worker"
model = "claude-bridge/claude-sonnet-5-5"
`;
  const ROUTED = PINNED.replace('model = "claude-bridge/claude-sonnet-5-5"', 'tier = "route"');

  /** A fresh Claude plan snapshot: the test clock starts at the default `startAt`, so this is seen now. */
  const writeClaude = (home: string, weekly: number) => {
    mkdirSync(join(home, "usage"), { recursive: true });
    writeFileSync(
      join(home, "usage", "claude.json"),
      JSON.stringify({
        plan: "claude",
        source: "test",
        seenAt: 1_700_000_000_000,
        windows: { "7d": { utilization: weekly, seenAt: 1_700_000_000_000 } },
      }),
    );
  };

  const openApprovals = async (server: TestServer) =>
    (
      await json<{ approvals: Approval[] }>(
        await server.request("GET", "/api/attention/approvals?state=open"),
      )
    ).approvals;

  const decide = async (server: TestServer, how: "approve" | "decline") => {
    const [approval] = await openApprovals(server);
    await json(await server.request("POST", `/api/attention/approvals/${approval?.id}/${how}`, {}));
  };

  it("files one approval and starts no worker while it is open, even after a retry", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    writeClaude(server.paths.root, 0.8);
    const { run } = await runUntil(server, "ask", PINNED, "waiting_user");

    const stageJob = () =>
      server.services.jobs.list({
        kind: "pipelines.stage",
        states: ["running", "waiting"],
      })[0] as JobView;
    await until(() => stageJob().state === "waiting");
    await json(await server.request("POST", `/api/jobs/${stageJob().id}/retry`));
    await until(() => stageJob().state === "waiting");

    const approvals = await openApprovals(server);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      kind: "pipeline-local-implementer",
      title: 'Switch stage "implement" to the local implementer?',
      subject: { runId: run.id },
      agentId: run.askingAgentId,
    });
    expect(approvals[0]?.reason).toContain("claude-bridge/claude-sonnet-5-5");
    expect(approvals[0]?.reason).toContain("claude 7d 80%");
    expect(await getRun(server, run.id)).toMatchObject({ state: "waiting_user", turns: [] });
    expect((await getRun(server, run.id)).workerAgentId).toBeUndefined();
    expect(existsSync(join(scratch, "record.jsonl"))).toBe(false);
  });

  it("runs the stage on spore/auto when the user approves", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    writeClaude(server.paths.root, 0.8);
    const { run } = await runUntil(server, "approve", PINNED, "waiting_user");

    await decide(server, "approve");
    await until(async () => (await getRun(server, run.id)).state === "passed");

    expect(modelOf((await getRun(server, run.id)).workerAgentId as string)).toBe("spore/auto");
    expect(await openApprovals(server)).toHaveLength(0);
  });

  it("keeps the pinned model when the user declines, and never changes settings", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    writeTiers(server.paths.root, TIERS);
    const settings = readFileSync(join(server.paths.root, "settings.json"), "utf8");
    writeClaude(server.paths.root, 0.8);
    const { run } = await runUntil(server, "decline", PINNED, "waiting_user");

    await decide(server, "decline");
    await until(async () => (await getRun(server, run.id)).state === "passed");

    expect(modelOf((await getRun(server, run.id)).workerAgentId as string)).toBe(
      "claude-bridge/claude-sonnet-5-5",
    );
    expect(readFileSync(join(server.paths.root, "settings.json"), "utf8")).toBe(settings);
  });

  it("asks nothing without plan pressure", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    writeClaude(server.paths.root, 0.5);

    const { run } = await runUntil(server, "calm", PINNED, "passed");

    expect(modelOf(run.workerAgentId as string)).toBe("claude-bridge/claude-sonnet-5-5");
    expect(await openApprovals(server)).toHaveLength(0);
  });

  it("asks nothing for a stage that already routes, even under pressure", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    writeClaude(server.paths.root, 0.8);

    const { run } = await runUntil(server, "routed", ROUTED, "passed");

    expect(modelOf(run.workerAgentId as string)).toBe("spore/auto");
    expect(await openApprovals(server)).toHaveLength(0);
  });
});

describe("a reviewer default on a full plan", () => {
  const NOW = 1_700_000_000_000;
  const RESETS = NOW + 3_600_000;
  const APPROVE = { summary: "Good", verdict: "approve" };

  /** Three ladders. Plan `gamma` has no usage file unless a test writes one, so it reads as room. */
  const writeSettings = (home: string, tiers: Record<string, string> = {}) =>
    writeFileSync(
      join(home, "settings.json"),
      JSON.stringify({
        tiers: {
          "spore/auto": "local",
          "alpha/low": "light",
          "alpha/mid": "medium",
          "alpha/high": "heavy",
          "beta/low": "light",
          "beta/mid": "medium",
          "beta/high": "heavy",
          "gamma/low": "light",
          "gamma/high": "heavy",
          ...tiers,
        },
        router: {
          plans: { alpha: "alpha", beta: "beta", gamma: "gamma" },
          ladders: ["alpha", "beta", "gamma"].map((plan) => ({
            plan,
            rungs: (plan === "gamma" ? ["low", "high", "high"] : ["low", "mid", "high"]).map(
              (rung) => ({ model: `${plan}/${rung}`, thinking: "high" }),
            ),
          })),
        },
      }),
    );

  /** A plan's 5-hour window seen now by the test clock; `utilization` 1 is full. */
  const writeUsage = (home: string, plan: string, utilization: number) => {
    mkdirSync(join(home, "usage"), { recursive: true });
    writeFileSync(
      join(home, "usage", `${plan}.json`),
      JSON.stringify({
        plan,
        source: "test",
        seenAt: NOW,
        windows: { "5h": { utilization, resetsAt: RESETS, seenAt: NOW } },
      }),
    );
  };

  const reviewerDefault = (model: string): AgentsModuleOptions["roleDefaults"] => {
    const [provider, modelId] = model.split("/") as [string, string];
    return async (role) => (role === "reviewer" ? { provider, modelId } : {});
  };

  const reviewTurn = (run: PipelineRun) => run.turns.find((turn) => turn.kind === "review");

  it("starts the reviewer on the next same-tier ladder model and notes the swap", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [APPROVE] }),
      roleDefaults: reviewerDefault("alpha/mid"),
    });
    writeSettings(server.paths.root);
    writeUsage(server.paths.root, "alpha", 1);
    writeUsage(server.paths.root, "beta", 0.5);
    const settings = readFileSync(join(server.paths.root, "settings.json"), "utf8");

    const { run } = await runUntil(server, "swap", withReview(), "passed");

    const review = reviewTurn(run) as PipelineTurn;
    expect(modelOf(review.agentId)).toBe("beta/mid");
    expect(review.modelNote).toBe(
      `alpha/mid: plan alpha is full until ${new Date(RESETS).toISOString()}; took beta/mid`,
    );
    expect(readFileSync(join(server.paths.root, "settings.json"), "utf8")).toBe(settings);
  });

  it("takes a higher tier when every same-tier model is full, in ladder order", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [APPROVE] }),
      roleDefaults: reviewerDefault("alpha/mid"),
    });
    writeSettings(server.paths.root);
    writeUsage(server.paths.root, "alpha", 1);
    writeUsage(server.paths.root, "beta", 1);

    const { run } = await runUntil(server, "higher", withReview(), "passed");

    const review = reviewTurn(run) as PipelineTurn;
    expect(modelOf(review.agentId)).toBe("gamma/high");
    expect(review.modelNote).toContain("took gamma/high");
  });

  it("takes a same-tier model of a later ladder before a higher tier of an earlier one", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [APPROVE] }),
      roleDefaults: reviewerDefault("alpha/mid"),
    });
    writeSettings(server.paths.root, { "beta/mid": "heavy", "gamma/low": "medium" });
    writeUsage(server.paths.root, "alpha", 1);
    writeUsage(server.paths.root, "beta", 0.5);

    const { run } = await runUntil(server, "same-tier-first", withReview(), "passed");

    expect(modelOf((reviewTurn(run) as PipelineTurn).agentId)).toBe("gamma/low");
  });

  it("keeps the default when its plan has room", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [APPROVE] }),
      roleDefaults: reviewerDefault("alpha/mid"),
    });
    writeSettings(server.paths.root);
    writeUsage(server.paths.root, "alpha", 0.5);

    const { run } = await runUntil(server, "room", withReview(), "passed");

    const review = reviewTurn(run) as PipelineTurn;
    expect(modelOf(review.agentId)).toBe("alpha/mid");
    expect(review.modelNote).toBeUndefined();
  });

  it("keeps the default when its plan has no usage file", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [APPROVE] }),
      roleDefaults: reviewerDefault("gamma/high"),
    });
    writeSettings(server.paths.root);
    writeUsage(server.paths.root, "alpha", 1);

    const { run } = await runUntil(server, "unknown", withReview(), "passed");

    const review = reviewTurn(run) as PipelineTurn;
    expect(modelOf(review.agentId)).toBe("gamma/high");
    expect(review.modelNote).toBeUndefined();
  });

  it("keeps a stage model on a full plan", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [APPROVE] }),
      roleDefaults: reviewerDefault("beta/mid"),
    });
    writeSettings(server.paths.root);
    writeUsage(server.paths.root, "alpha", 1);

    const { run } = await runUntil(server, "pinned", withReview('model = "alpha/mid"'), "passed");

    const review = reviewTurn(run) as PipelineTurn;
    expect(modelOf(review.agentId)).toBe("alpha/mid");
    expect(review.modelNote).toBeUndefined();
  });

  it("blocks with the plan and its reset when no candidate has room, and Retry reads usage again", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [APPROVE] }),
      roleDefaults: reviewerDefault("alpha/mid"),
    });
    writeSettings(server.paths.root);
    for (const plan of ["alpha", "beta", "gamma"]) writeUsage(server.paths.root, plan, 1);
    const { workspaceId } = await workspace(server, "all-full");
    userPipeline(server.paths.root, "p", withReview());
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    await until(async () => (await getRun(server, run.id)).blocked !== undefined);

    const blocked = await getRun(server, run.id);
    expect(blocked.state).toBe("running");
    expect(blocked.blocked).toBe(
      `stage review: the reviewer default alpha/mid is on plan alpha, which is full until ${new Date(RESETS).toISOString()}; no ladder model of tier medium or higher has room. Retry after the reset, or set another reviewer model in the pi-subagents settings.`,
    );
    expect(kinds(blocked)).toEqual(["task1"]);

    writeUsage(server.paths.root, "alpha", 0.5);
    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/retry`));
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const review = reviewTurn(await getRun(server, run.id)) as PipelineTurn;
    expect(modelOf(review.agentId)).toBe("alpha/mid");
  });

  it("checks min_strength_over against the swapped model", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [APPROVE] }),
      roleDefaults: reviewerDefault("alpha/low"),
    });
    // The default (light) is below the worker (medium); the swap (medium) is not.
    writeSettings(server.paths.root, { "spore/auto": "medium", "gamma/low": "medium" });
    writeUsage(server.paths.root, "alpha", 1);
    writeUsage(server.paths.root, "beta", 1);

    const { run } = await runUntil(
      server,
      "strength",
      withReview('min_strength_over = "implement"'),
      "passed",
    );

    expect(modelOf((reviewTurn(run) as PipelineTurn).agentId)).toBe("gamma/low");
  });
});

describe("the Jev early stop (ADR 0015)", () => {
  const MINOR = { severity: "minor", title: "Naming" };
  const STOP = { stop: true, probability: 0.9 };
  const reviewer = (...entries: unknown[]) => scriptEnv({ worker: [DONE, FIX], reviewer: entries });

  it("ends the stage after one fix when Jev stops a REVISE with minor findings", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, LAST_FIX],
        reviewer: [{ summary: "Nits", verdict: "revise", findings: [MINOR], earlyStop: STOP }],
      }),
    });

    const { run } = await runUntil(
      server,
      "jev",
      withReview("rounds = 2", 'early_stop = "jev"'),
      "passed",
    );

    expect(kinds(run)).toEqual(["task1", "review1", "fix1"]);
    expect(run.turns[1]?.report?.earlyStop).toEqual(STOP);
    const prompt = (await chat(server, run.workerAgentId as string)).find((message) =>
      message.includes(`Turn: ${run.turns[2]?.id}`),
    );
    expect(prompt).toContain("This is the last fix");
  });

  it("runs round 2 when a finding is blocking (Jev cannot veto it)", async () => {
    const server = await start({
      env: reviewer(
        {
          summary: "Bad",
          verdict: "revise",
          findings: [{ ...MINOR, severity: "blocking" }],
          earlyStop: STOP,
        },
        { summary: "Good", verdict: "approve" },
      ),
    });

    const { run } = await runUntil(
      server,
      "veto",
      withReview("rounds = 2", 'early_stop = "jev"'),
      "passed",
    );

    expect(kinds(run)).toEqual(["task1", "review1", "fix1", "review2"]);
  });

  it("ignores earlyStop when the stage has no early_stop", async () => {
    const server = await start({
      env: reviewer(
        { summary: "Nits", verdict: "revise", findings: [MINOR], earlyStop: STOP },
        { summary: "Good", verdict: "approve" },
      ),
    });

    const { run } = await runUntil(server, "ignored", withReview("rounds = 2"), "passed");

    expect(kinds(run)).toEqual(["task1", "review1", "fix1", "review2"]);
  });
});

describe("an adversarial stage", () => {
  it("ends after one worker fix on REVISE, with no second adversarial reviewer", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, LAST_FIX],
        "adversarial-reviewer": [{ summary: "Broken", verdict: "revise", findings: [FINDING] }],
      }),
    });

    const { run } = await runUntil(
      server,
      "adversarial",
      withAdversarial("rounds = 1", "fix_passes = 1"),
      "passed",
    );

    expect(kinds(run)).toEqual(["task1", "review1", "fix1"]);
    const stage = await stageAgent(server, (run.turns[1] as PipelineTurn).agentId);
    expect(stage.agent).toMatchObject({ role: "adversarial-reviewer", title: "Adversarial 1" });
  });

  it("has both reviewers check the brief's scope and the adversarial one hunt harm only within it", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, DONE],
        reviewer: [{ summary: "Good", verdict: "approve" }],
        "adversarial-reviewer": [{ summary: "Good", verdict: "approve" }],
      }),
    });

    const plain = await runUntil(server, "plain-paths", withReview(), "passed");
    const adversarial = await runUntil(server, "adv-paths", withAdversarial(), "passed");

    const plainPrompt = (await chat(server, (plain.run.turns[1] as PipelineTurn).agentId))[0];
    expect(plainPrompt).not.toContain("no test covers");
    const outOfScope = "Read the brief's Out of scope part";
    expect(plainPrompt).toContain(outOfScope);
    expect(plainPrompt).not.toContain("within the brief's scope");
    const prompt = (await chat(server, (adversarial.run.turns[1] as PipelineTurn).agentId))[0];
    expect(prompt).toContain(outOfScope);
    expect(prompt).toContain("within the brief's scope that is not handled or not tested");
    expect(prompt).toContain(
      "If you think the scope itself is wrong, say so in one minor finding addressed to the orchestrator, not as a fix.",
    );
    expect(prompt).not.toContain("no test covers");
    expect(prompt).toContain("Check that each test the brief suggests is there");
  });
});

describe("reviewer report rules", () => {
  it("refuses a report without a verdict and a report with tests, both with 400", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: ["hang"] }),
    });
    const { workspaceId } = await workspace(server, "rules");
    userPipeline(server.paths.root, "p", withReview());
    const { run: started } = await json<{ run: PipelineRun }>(
      await startRun(server, workspaceId),
      201,
    );
    await until(async () => (await getRun(server, started.id)).turns.length === 2);
    const turn = (await getRun(server, started.id)).turns[1] as PipelineTurn;
    await until(() =>
      said(server, turn.agentId).some((message) => message.startsWith("assistant:")),
    );
    const reviewer = asAgent(server, turn.agentId, workspaceId);

    const noVerdict = await reviewer("POST", "reports", { turn: turn.id, summary: "Fine" });
    const withTests = await reviewer("POST", "reports", {
      turn: turn.id,
      summary: "Fine",
      verdict: "approve",
      tests: [{ name: "x", proof: "p.md" }],
    });

    expect(noVerdict.status).toBe(400);
    expect(await noVerdict.json()).toMatchObject({ error: { code: "bad_report" } });
    expect(withTests.status).toBe(400);
    expect(await withTests.json()).toMatchObject({ error: { code: "bad_report" } });
    expect((await getRun(server, started.id)).turns[1]?.report).toBeUndefined();
  });
});

/** The labels the gate actions appended to the counter file, one per run. */
const counterOf = () => join(scratch, "counter.txt");
const ran = (): string[] =>
  existsSync(counterOf()) ? readFileSync(counterOf(), "utf8").split("\n").filter(Boolean) : [];

/** config.toml text that declares each action as the gate-action fixture in the given mode. */
const config = (modes: Record<string, string>) =>
  Object.entries(modes)
    .map(
      ([name, mode]) =>
        `[actions.${name}]\nrun = ${JSON.stringify([process.execPath, GATE_ACTION, counterOf(), name, mode])}\n`,
    )
    .join("\n");

/** A workspace artifact, as a worker would have saved it. */
const saveArtifact = (server: TestServer, workspaceId: string, path: string, content: string) => {
  const file = join(server.paths.artifacts, "workspaces", workspaceId, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
};

const actionRuns = async (server: TestServer, workspaceId: string) =>
  (
    await json<{ runs: ActionRun[] }>(
      await server.request("GET", `/api/actions/workspaces/${workspaceId}/runs`),
    )
  ).runs;

/**
 * Starts `pipeline` in a fresh workspace whose actions run in `modes`, with the proof `adds` already saved. `bugFix`
 * starts a bug-fix run.
 */
async function startGates(
  server: TestServer,
  name: string,
  pipeline: string,
  modes: Record<string, string>,
  bugFix = false,
) {
  const { workspaceId } = await workspace(server, name, { config: config(modes) });
  saveArtifact(server, workspaceId, "proofs/adds.md", "FAIL: adds\n");
  userPipeline(server.paths.root, "p", pipeline);
  const { run } = await json<{ run: PipelineRun }>(
    await (bugFix ? startBugFix : startRun)(server, workspaceId),
    201,
  );
  return { workspaceId, runId: run.id };
}

const untilState = (server: TestServer, runId: string, state: PipelineRun["state"]) =>
  until(async () => (await getRun(server, runId)).state === state);

/** Waits until the run passes or fails, and returns it, so a wrong end shows its state and message. */
async function untilEnded(server: TestServer, runId: string) {
  await until(async () => ["passed", "failed"].includes((await getRun(server, runId)).state));
  return getRun(server, runId);
}

describe("a gate stage", () => {
  const GATES = `${IMPLEMENT}\n[[stage]]\nname = "gates"\ngates = ["check", "test"]\nfail_first = "artifact"\n`;
  const reviewThenGates = `${withReview("rounds = 1", "fix_passes = 1")}\n[[stage]]\nname = "gates"\ngates = ["check"]\nfail_first = "artifact"\n`;

  it("fails a bug-fix run for a regression test's missing proof, and starts no gate action", async () => {
    const server = await start({ env: scriptEnv({ worker: [REGRESSION] }) });
    const { workspaceId } = await workspace(server, "noproof", {
      config: config({ check: "pass", test: "pass" }),
    });
    userPipeline(server.paths.root, "p", GATES);
    const { run } = await json<{ run: PipelineRun }>(await startBugFix(server, workspaceId), 201);

    await untilState(server, run.id, "failed");

    expect((await getRun(server, run.id)).message).toBe(
      "missing fail-first proof for adds (proofs/adds.md)",
    );
    expect(ran()).toEqual([]);
    expect(await actionRuns(server, workspaceId)).toEqual([]);
  });

  it("fails a bug-fix run for a regression test's empty proof", async () => {
    const server = await start({ env: scriptEnv({ worker: [REGRESSION] }) });
    const { workspaceId } = await workspace(server, "emptyproof", {
      config: config({ check: "pass", test: "pass" }),
    });
    saveArtifact(server, workspaceId, "proofs/adds.md", "");
    userPipeline(server.paths.root, "p", GATES);
    const { run } = await json<{ run: PipelineRun }>(await startBugFix(server, workspaceId), 201);

    await untilState(server, run.id, "failed");

    expect((await getRun(server, run.id)).message).toContain("missing fail-first proof for adds");
    expect(ran()).toEqual([]);
  });

  // ADR 0206: a run that fixes no observed bug needs no proof, even under fail_first = "artifact".
  it("passes a run that is not a bug fix whose tests have no proofs", async () => {
    const server = await start({
      env: scriptEnv({ worker: [{ summary: "Done", tests: [{ name: "adds" }] }] }),
    });
    const { workspaceId } = await workspace(server, "nobug", {
      config: config({ check: "pass", test: "pass" }),
    });
    userPipeline(server.paths.root, "p", GATES);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    const done = await untilEnded(server, run.id);
    expect([done.state, done.message]).toEqual(["passed", undefined]);
    expect(done.tests).toEqual([{ name: "adds" }]);
    expect(ran()).toEqual(["check", "test"]);
  });

  it("fails a bug-fix run that lists no regression test, and starts no gate action", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId, runId } = await startGates(
      server,
      "noregression",
      GATES,
      { check: "pass", test: "pass" },
      true,
    );

    const done = await untilEnded(server, runId);

    expect([done.state, done.message]).toEqual(["failed", "bug fix run lists no regression test"]);
    expect(ran()).toEqual([]);
    expect(await actionRuns(server, workspaceId)).toEqual([]);
  });

  it("fails a bug-fix run whose worker lists no tests at all", async () => {
    const server = await start({ env: scriptEnv({ worker: [{ summary: "Done" }] }) });
    const { runId } = await startGates(
      server,
      "notests",
      GATES,
      { check: "pass", test: "pass" },
      true,
    );

    const done = await untilEnded(server, runId);

    expect([done.state, done.message]).toEqual(["failed", "bug fix run lists no regression test"]);
    expect(ran()).toEqual([]);
  });

  it("passes a bug-fix run whose regression test is proven and whose other tests have no proofs", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [
          {
            summary: "Done",
            tests: [
              ...REGRESSION.tests,
              { name: "plain" },
              // A proof on a test that is not a regression test is never checked.
              { name: "extra", proof: "proofs/missing.md" },
            ],
          },
        ],
      }),
    });
    const { runId } = await startGates(
      server,
      "proven",
      GATES,
      { check: "pass", test: "pass" },
      true,
    );

    const done = await untilEnded(server, runId);

    expect([done.state, done.message]).toEqual(["passed", undefined]);
    expect(ran()).toEqual(["check", "test"]);
  });

  it("still needs the proof of a regression test that a later worker report leaves out", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [
          {
            summary: "Done",
            tests: [
              { name: "a", regression: true, proof: "proofs/a.md" },
              { name: "b", regression: true, proof: "proofs/b.md" },
            ],
          },
          {
            ...LAST_FIX,
            tests: [{ name: "a", regression: true, proof: "proofs/a.md" }],
          },
        ],
        reviewer: [{ summary: "Not yet", verdict: "revise", findings: [FINDING] }],
      }),
    });
    const { workspaceId } = await workspace(server, "dropped", {
      config: config({ check: "pass" }),
    });
    saveArtifact(server, workspaceId, "proofs/a.md", "FAIL: a\n");
    userPipeline(server.paths.root, "p", reviewThenGates);
    const { run } = await json<{ run: PipelineRun }>(await startBugFix(server, workspaceId), 201);

    await untilState(server, run.id, "failed");

    const done = await getRun(server, run.id);
    expect(kinds(done)).toEqual(["task1", "review1", "fix1"]);
    expect(done.message).toBe("missing fail-first proof for b (proofs/b.md)");
    expect(ran()).toEqual([]);
  });

  // ADR 0206: listing a regression test again as a plain test must not turn a red gate green.
  it("keeps a regression test's proof check when a later report lists it again as a plain test", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [
          {
            summary: "Done",
            tests: [
              { name: "a", regression: true, proof: "proofs/a.md" },
              { name: "b", regression: true, proof: "proofs/b.md" },
            ],
          },
          { ...LAST_FIX, tests: [{ name: "b" }] },
        ],
        reviewer: [{ summary: "Not yet", verdict: "revise", findings: [FINDING] }],
      }),
    });
    const { workspaceId } = await workspace(server, "relisted", {
      config: config({ check: "pass" }),
    });
    saveArtifact(server, workspaceId, "proofs/a.md", "FAIL: a\n");
    userPipeline(server.paths.root, "p", reviewThenGates);
    const { run } = await json<{ run: PipelineRun }>(await startBugFix(server, workspaceId), 201);

    const done = await untilEnded(server, run.id);

    expect([done.state, done.message]).toEqual([
      "failed",
      "missing fail-first proof for b (proofs/b.md)",
    ]);
    expect(kinds(done)).toEqual(["task1", "review1", "fix1"]);
    expect(ran()).toEqual([]);
  });

  it("passes the default shape: implement, review, adversarial, then each gate once with trigger pipeline", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE],
        reviewer: [{ summary: "Good", verdict: "approve" }],
        "adversarial-reviewer": [{ summary: "Solid", verdict: "approve" }],
      }),
    });
    writeTiers(server.paths.root, TIERS);
    const pipeline = `${IMPLEMENT}
[[stage]]
name = "review"
role = "reviewer"
model = "fake/strong"
rounds = 2
min_strength_over = "implement"

[[stage]]
name = "adversarial"
role = "adversarial-reviewer"
with_previous = true
model = "fake/strong"
rounds = 1
fix_passes = 1

[[stage]]
name = "gates"
gates = ["check", "test"]
fail_first = "artifact"
`;

    const { workspaceId, runId } = await startGates(server, "default", pipeline, {
      check: "pass",
      test: "pass",
    });
    await untilState(server, runId, "passed");

    expect(kinds(await getRun(server, runId))).toEqual(["task1", "review1", "review1"]);
    expect(ran()).toEqual(["check", "test"]);
    const runs = await actionRuns(server, workspaceId);
    expect(runs.map((run) => [run.action, run.trigger, run.status]).sort()).toEqual([
      ["check", "pipeline", "succeeded"],
      ["test", "pipeline", "succeeded"],
    ]);
  });

  it("tells the asking chat once that the run is blocked on a gate action config.toml lacks", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId, agentId, folder } = await workspace(server, "noaction", {
      config: config({ test: "pass" }),
    });
    saveArtifact(server, workspaceId, "proofs/adds.md", "FAIL: adds\n");
    userPipeline(server.paths.root, "p", GATES);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    await until(async () => (await getRun(server, run.id)).blocked !== undefined);

    const messages = async () =>
      (await chat(server, agentId)).filter(
        (line) => line.startsWith("user: ") && line.includes("is blocked at stage"),
      );
    await until(async () => (await messages()).length > 0);
    const [message] = await messages();
    expect(message).toContain(`Pipeline run ${run.id} on workspace "noaction" is blocked`);
    expect(message).toContain('stage "gates"');
    expect(message).toContain('no action "check"');
    expect(message).toContain(join(folder, ".pi-spore", "config.toml"));
    expect(message).toContain(`POST /api/pipelines/runs/${run.id}/retry`);
    expect(await messages()).toHaveLength(1);
  });

  it("ends the run failed with the log tail of the failing gate, and runs no later gate", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });

    const { runId } = await startGates(server, "failing", GATES, { check: "fail", test: "pass" });
    await untilState(server, runId, "failed");

    const run = await getRun(server, runId);
    expect(run.message).toContain("gate check failed");
    expect(run.message).toContain("gate output: boom");
    expect(ran()).toEqual(["check"]);
  });

  it("ends the run failed with a message that has no color codes and lists the failed tests", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });

    const { runId } = await startGates(server, "vitestfail", GATES, {
      check: "vitest-fail",
      test: "pass",
    });
    await untilState(server, runId, "failed");

    const { message } = await getRun(server, runId);
    expect(message).not.toContain("\x1b");
    expect(message).toMatch(/^gate check failed\n/);
    expect(message).toContain(
      "2 tests failed:\nsrc/a.test.ts > adds > one\nsrc/b.test.ts > subtracts\n",
    );
    const listed = (message ?? "").split("Log (last 4 KB):")[0] as string;
    expect(listed.split("src/a.test.ts > adds > one")).toHaveLength(2);
    expect(listed.split("src/b.test.ts > subtracts")).toHaveLength(2);
    expect(message).toContain("Log (last 4 KB):");
    expect(message).toContain("AssertionError: expected 1 to be 2");
  });

  it("strips color codes from the action error of a failed gate", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const command = "/nonexistent/\u001b[31mgate-tool\u001b[39m";
    const { workspaceId } = await workspace(server, "errorcodes", {
      config: `[actions.check]\nrun = ${JSON.stringify([command])}\n\n${config({ test: "pass" })}`,
    });
    saveArtifact(server, workspaceId, "proofs/adds.md", "FAIL: adds\n");
    userPipeline(server.paths.root, "p", GATES);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    await untilState(server, run.id, "failed");

    const { message } = await getRun(server, run.id);
    expect(message).not.toContain("\x1b");
    expect(message).toMatch(/^gate check failed\nCannot run /);
    expect(message).toContain("Cannot run /nonexistent/gate-tool");
  });

  it("starts one new attempt for a gate action that a restart cut off, and the run passes", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({ worker: [DONE] });
    const first = await start({ home, env });
    const { workspaceId } = await workspace(first, "restartgate", {
      config: config({ check: "pass", test: "hang-first" }),
    });
    saveArtifact(first, workspaceId, "proofs/adds.md", "FAIL: adds\n");
    userPipeline(home, "p", GATES);
    const { run } = await json<{ run: PipelineRun }>(await startRun(first, workspaceId), 201);
    await until(() => ran().length === 2);
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000 });
    await untilState(second, run.id, "passed");

    expect(ran()).toEqual(["check", "test", "test"]);
    const runs = await actionRuns(second, workspaceId);
    expect(runs.map((found) => [found.action, found.status]).sort()).toEqual([
      ["check", "succeeded"],
      ["test", "interrupted"],
      ["test", "succeeded"],
    ]);
  });

  it("starts no second action when a gate step runs again under the same key", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId, runId } = await startGates(server, "samekey", GATES, {
      check: "pass",
      test: "pass",
    });
    await untilState(server, runId, "passed");
    // A crash after the actions ended but before the stage moved on leaves this state: the job is on the await step
    // at the first gate of round 1. The test sets it by hand, since a real crash cannot be timed.
    server.store.run(
      "UPDATE pipelines_runs SET state = 'running', ended_at = NULL, message = NULL WHERE id = ?",
      runId,
    );
    const job = server.services.jobs
      .list({ kind: "pipelines.stage" })
      .find((found) => (found.subject as { stageIndex: number }).stageIndex === 1) as JobView;
    server.store.run(
      "UPDATE core_jobs SET state = 'waiting', step = 'await', checkpoint = ? WHERE id = ?",
      JSON.stringify({ round: 1, places: { gates: { gate: 0, attempt: 0 } } }),
      job.id,
    );

    await json(await server.request("POST", `/api/jobs/${job.id}/retry`));
    await untilState(server, runId, "passed");

    expect(ran()).toEqual(["check", "test"]);
    expect(await actionRuns(server, workspaceId)).toHaveLength(2);
  });

  it("waits with the error for an unknown action, and a retry after the fix runs it", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId, runId } = await startGates(server, "unknown", GATES, { check: "pass" });
    await until(async () => (await getRun(server, runId)).blocked !== undefined);

    expect((await getRun(server, runId)).blocked).toContain("test");
    expect(ran()).toEqual(["check"]);
    const folder = join(scratch, "unknown");
    writeFileSync(
      join(folder, ".pi-spore", "config.toml"),
      config({ check: "pass", test: "pass" }),
    );
    const job = server.services.jobs.list({ kind: "pipelines.stage", states: ["waiting"] })[0];
    await json(await server.request("POST", `/api/jobs/${job?.id}/retry`));
    await untilState(server, runId, "passed");

    expect(ran()).toEqual(["check", "test"]);
    expect(await actionRuns(server, workspaceId)).toHaveLength(2);
  });
});

describe("gates in a parallel group (ADR 0178)", () => {
  const APPROVE = { summary: "Good", verdict: "approve" };
  /** A review stage with `review` keys, and a gate stage in its group. */
  const gated = (...review: string[]) =>
    `${withReview(...review)}\n[[stage]]\nname = "gates"\nwith_previous = true\ngates = ["check", "test"]\nfail_first = "artifact"\n`;
  const PASS = { check: "pass", test: "pass" };

  it("starts the gates before the reviewer reports", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE], reviewer: ["hang"] }) });

    const { runId } = await startGates(server, "early", gated(), PASS);
    await until(() => ran().length === 2);

    expect(ran()).toEqual(["check", "test"]);
    const review = (await getRun(server, runId)).turns.find((turn) => turn.kind === "review");
    expect(review).toBeDefined();
    expect(review?.report).toBeUndefined();
    const passed = [{ stage: "gates", round: 1, state: "passed" }];
    await until(async () => isDeepStrictEqual((await getRun(server, runId)).gateRuns, passed));
  });

  it("sends no Retry continue message when Pause lands while a gate is read, and sends it after Resume", async () => {
    // Holds the next gate start until `release`, so Pause can land while `await` reads the gates.
    let hold = false;
    let entered: () => void = () => {};
    let release: () => void = () => {};
    const holder: ServerModule = {
      id: "gate-holder",
      requires: ["actions"],
      core: false,
      setup(host) {
        const actions = host.use(ActionsKey);
        const real = actions.start.bind(actions);
        actions.start = async (...args) => {
          if (hold) {
            hold = false;
            entered();
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          }
          return real(...args);
        };
      },
    };
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ error: LIMIT }, APPROVE] }),
      extraModules: [holder],
    });
    const { workspaceId, runId } = await startGates(server, "pausegate", gated(), {
      check: "pass",
      test: "hang-first",
    });
    await until(async () => (await getRun(server, runId)).blocked !== undefined);
    const review = (await getRun(server, runId)).turns[1] as PipelineTurn;
    const continues = async () =>
      (await chat(server, review.agentId)).filter((message) =>
        message.startsWith("user: Your last turn failed: "),
      );
    const stageJob = () =>
      server.services.jobs.list({ kind: "pipelines.stage", key: workspaceId }).at(-1) as JobView;

    const held = new Promise<void>((resolve) => {
      entered = resolve;
    });
    // A stray wake may run the blocked step again; the hold must catch the step that Retry runs.
    await until(() => stageJob().state === "waiting");
    hold = true;
    await json(await server.request("POST", `/api/pipelines/runs/${runId}/retry`));
    await held;
    await json(await server.request("POST", `/api/pipelines/runs/${runId}/pause`));
    const before = stageJob().updatedAt;
    release();
    await until(() => stageJob().state === "waiting" && stageJob().updatedAt > before);

    expect(await continues()).toEqual([]);
    expect((await getRun(server, runId)).turns[1]?.attempts).toBeUndefined();

    await json(await server.request("POST", `/api/pipelines/runs/${runId}/resume`));
    await until(async () => (await getRun(server, runId)).turns[1]?.report !== undefined);

    expect((await getRun(server, runId)).turns[1]).toMatchObject({ id: review.id, attempts: 2 });
    expect(await continues()).toHaveLength(1);
  });

  it("shows a gate round as running while a gate action runs", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE], reviewer: ["hang"] }) });

    const { runId } = await startGates(server, "gaterunning", gated(), {
      check: "pass",
      test: "hang-first",
    });
    await until(() => ran().length === 2);

    expect((await getRun(server, runId)).gateRuns).toEqual([
      { stage: "gates", round: 1, state: "running" },
    ]);
  });

  it("passes when the reviewer approves and the gates are green, with one gate run", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE], reviewer: [APPROVE] }) });

    const { runId } = await startGates(server, "green", gated(), PASS);
    await untilState(server, runId, "passed");

    expect(kinds(await getRun(server, runId))).toEqual(["task1", "review1"]);
    expect(ran()).toEqual(["check", "test"]);
  });

  it("runs the gates again with round 2 after a REVISE and its fix", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, FIX], reviewer: [REVISE, APPROVE] }),
    });

    const { runId } = await startGates(
      server,
      "round2",
      gated("rounds = 2", "fix_passes = 1"),
      PASS,
    );
    await untilState(server, runId, "passed");

    const run = await getRun(server, runId);
    expect(kinds(run)).toEqual(["task1", "review1", "fix1", "review2"]);
    expect(ran()).toEqual(["check", "test", "check", "test"]);
    expect(run.gateRuns).toEqual([
      { stage: "gates", round: 1, state: "passed" },
      { stage: "gates", round: 2, state: "passed" },
    ]);
  });

  it("runs the gates once more, alone, after the last fix", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, LAST_FIX], reviewer: [REVISE] }),
    });

    const { runId } = await startGates(
      server,
      "finalgates",
      gated("rounds = 1", "fix_passes = 1"),
      PASS,
    );
    await untilState(server, runId, "passed");

    const run = await getRun(server, runId);
    expect(kinds(run)).toEqual(["task1", "review1", "fix1"]);
    expect(ran()).toEqual(["check", "test", "check", "test"]);
    expect(run.gateRuns).toEqual([
      { stage: "gates", round: 1, state: "passed" },
      { stage: "gates", round: 2, state: "passed" },
    ]);
  });

  it("resumes a gate run that a restart cut off, with one new attempt", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({ worker: [DONE], reviewer: [APPROVE] });
    const first = await start({ home, env });
    const { workspaceId } = await workspace(first, "grouprestartgate", {
      config: config({ check: "pass", test: "hang-first" }),
    });
    saveArtifact(first, workspaceId, "proofs/adds.md", "FAIL: adds\n");
    userPipeline(home, "p", gated());
    const { run } = await json<{ run: PipelineRun }>(await startRun(first, workspaceId), 201);
    await until(
      async () =>
        ran().length === 2 &&
        (await getRun(first, run.id)).turns.some(
          (turn) => turn.kind === "review" && turn.report !== undefined,
        ),
    );
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000 });
    await untilState(second, run.id, "passed");

    expect(ran()).toEqual(["check", "test", "test"]);
    const runs = await actionRuns(second, workspaceId);
    expect(runs.map((found) => [found.action, found.status]).sort()).toEqual([
      ["check", "succeeded"],
      ["test", "interrupted"],
      ["test", "succeeded"],
    ]);
  });

  it("runs two gate members of a group with no reviewer, and a red gate fails the run", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const pipeline = `${IMPLEMENT}\n[[stage]]\nname = "a"\ngates = ["check"]\n\n[[stage]]\nname = "b"\nwith_previous = true\ngates = ["test"]\n`;

    const { runId } = await startGates(server, "twogates", pipeline, {
      check: "fail",
      test: "pass",
    });
    await untilState(server, runId, "failed");

    expect([...ran()].sort()).toEqual(["check", "test"]);
    const run = await getRun(server, runId);
    expect(run.message).toMatch(/^gate check failed\n/);
    expect(run.gateRuns).toEqual([
      { stage: "a", round: 1, state: "failed" },
      { stage: "b", round: 1, state: "passed" },
    ]);
  });

  /** The run's one fix turn and the prompt its worker got. */
  const fixOf = async (server: TestServer, run: PipelineRun) => {
    const fixes = run.turns.filter((turn) => turn.kind === "fix");
    expect(fixes).toHaveLength(1);
    const fix = fixes[0] as PipelineTurn;
    const prompt = (await chat(server, fix.agentId)).find((message) =>
      message.includes(`Turn: ${fix.id}`),
    );
    return { fix, prompt: prompt ?? "" };
  };

  it("gives a red gate with an APPROVE review one fix whose prompt names the failed gate", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE, FIX], reviewer: [APPROVE] }) });

    const { workspaceId, runId } = await startGates(server, "redgate", gated(), {
      check: "fail-first",
      test: "pass",
    });
    await untilState(server, runId, "passed");

    const run = await getRun(server, runId);
    expect(kinds(run)).toEqual(["task1", "review1", "fix1"]);
    const { fix, prompt } = await fixOf(server, run);
    expect(fix.fixFor).toEqual(["gates"]);
    expect(prompt).toContain('The gates of stage "gates" failed.');
    expect(prompt).toContain("gate check failed");
    // The log tail stays out of the prompt; the log path leads the worker to the gate's output.
    expect(prompt).not.toContain("Log (last 4 KB):");
    const red = (await actionRuns(server, workspaceId)).find(
      (found) => found.action === "check" && found.status === "failed",
    ) as ActionRun;
    expect(prompt).toContain(`Log: ${red.logPath}`);
    expect(readFileSync(red.logPath, "utf8")).toContain("gate output: boom");
    expect(prompt).toContain(
      "This is the last fix: no review follows it. The gates run once more after it.",
    );
    expect(ran()).toEqual(["check", "check", "test"]);
    expect(run.gateRuns).toEqual([
      { stage: "gates", round: 1, state: "failed" },
      { stage: "gates", round: 2, state: "passed" },
    ]);
  });

  it("gives a REVISE and a red gate of one round one fix with both", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, LAST_FIX], reviewer: [REVISE] }),
    });

    const { runId } = await startGates(
      server,
      "reviseandred",
      gated("rounds = 1", "fix_passes = 1"),
      { check: "fail-first", test: "pass" },
    );
    await untilState(server, runId, "passed");

    const run = await getRun(server, runId);
    expect(kinds(run)).toEqual(["task1", "review1", "fix1"]);
    const { fix, prompt } = await fixOf(server, run);
    expect(fix.fixFor).toEqual(["review", "gates"]);
    expect(prompt).toContain('Stage "review":');
    expect(prompt).toContain("[important] Missing null check (a.txt:2)");
    expect(prompt).toContain('Stage "gates":');
    expect(prompt).toContain("gate check failed");
  });

  it("ends the run failed on a red final gate run, with no second fix", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE, FIX], reviewer: [APPROVE] }) });

    const { runId } = await startGates(server, "finalred", gated(), {
      check: "fail",
      test: "pass",
    });
    await untilState(server, runId, "failed");

    const run = await getRun(server, runId);
    expect(kinds(run)).toEqual(["task1", "review1", "fix1"]);
    expect(ran()).toEqual(["check", "check"]);
    expect(run.message).toMatch(/^gate check failed/);
  });

  it("gives a missing proof in a group the fix, and fails the run when the final gate run still misses it", async () => {
    const server = await start({
      env: scriptEnv({ worker: [REGRESSION, FIX], reviewer: [APPROVE] }),
    });
    const { workspaceId } = await workspace(server, "groupnoproof", { config: config(PASS) });
    userPipeline(server.paths.root, "p", gated());
    const { run: started } = await json<{ run: PipelineRun }>(
      await startBugFix(server, workspaceId),
      201,
    );

    await untilState(server, started.id, "failed");

    const run = await getRun(server, started.id);
    expect(kinds(run)).toEqual(["task1", "review1", "fix1"]);
    const { prompt } = await fixOf(server, run);
    expect(prompt).toContain("missing fail-first proof for adds (proofs/adds.md)");
    expect(run.message).toBe("missing fail-first proof for adds (proofs/adds.md)");
    expect(ran()).toEqual([]);
    expect(run.gateRuns).toEqual([
      { stage: "gates", round: 1, state: "failed" },
      { stage: "gates", round: 2, state: "failed" },
    ]);
  });

  it("keeps the red gate in the fix when the user accepts the round limit", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE, FIX], reviewer: [REVISE] }) });

    const { runId } = await startGates(server, "limitred", gated("rounds = 1"), {
      check: "fail-first",
      test: "pass",
    });
    await untilState(server, runId, "waiting_user");
    const { approvals } = await json<{ approvals: Approval[] }>(
      await server.request("GET", "/api/attention/approvals?state=open"),
    );
    const [approval] = approvals;
    expect(approval?.kind).toBe("pipeline-round-limit");
    expect(approval?.reason).toContain(
      'The red gates of stage "gates" go into the fix either way.',
    );
    await json(
      await server.request("POST", `/api/attention/approvals/${approval?.id}/approve`, {
        subject: { ...(approval?.subject as object), action: "accept" },
      }),
    );
    await untilState(server, runId, "passed");

    const run = await getRun(server, runId);
    expect(kinds(run)).toEqual(["task1", "review1", "fix1"]);
    const { fix, prompt } = await fixOf(server, run);
    expect(fix.fixFor).toEqual(["gates"]);
    expect(prompt).not.toContain("Missing null check");
  });
});

/** A module that starts runs through `PipelinesKey` and records every run that ends. */
function probe() {
  const ended: PipelineRun[] = [];
  let pipelines: Pipelines | undefined;
  const module: ServerModule = {
    id: "runs-probe",
    requires: ["pipelines"],
    core: false,
    setup(host) {
      pipelines = host.use(PipelinesKey);
      pipelines.afterRunEnded((run) => ended.push(run));
    },
  };
  const startThrough = (...args: Parameters<Pipelines["start"]>) => {
    if (!pipelines) throw new Error("The probe module is not set up");
    return pipelines.start(...args);
  };
  const stopThrough = (...args: Parameters<Pipelines["stop"]>) => {
    if (!pipelines) throw new Error("The probe module is not set up");
    pipelines.stop(...args);
  };
  const runsOfThrough = (workspaceId: string) => {
    if (!pipelines) throw new Error("The probe module is not set up");
    return pipelines.runsOf(workspaceId);
  };
  return { module, ended, startThrough, stopThrough, runsOfThrough };
}

describe("the pipelines interface (start, afterRunEnded)", () => {
  const untilState = (server: TestServer, runId: string, state: PipelineRun["state"]) =>
    until(async () => (await getRun(server, runId)).state === state);

  it("starts a run that passes, and the listener sees it end once", async () => {
    const { module, ended, startThrough } = probe();
    const server = await start({ env: scriptEnv({ worker: [DONE] }), extraModules: [module] });
    const { workspaceId, agentId } = await workspace(server, "keystart");
    userPipeline(server.paths.root, "p", IMPLEMENT);

    const run = await startThrough(workspaceId, { pipeline: "p", brief: "Build the thing" });
    await untilState(server, run.id, "passed");

    expect(run).toMatchObject({ state: "running", askingAgentId: agentId });
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ id: run.id, state: "passed", endedAt: expect.any(Number) });
  });

  it("lists the workspace's runs newest first", async () => {
    const { module, startThrough, stopThrough, runsOfThrough } = probe();
    const server = await start({
      env: scriptEnv({ worker: ["hang", "hang"] }),
      extraModules: [module],
    });
    const { workspaceId } = await workspace(server, "keylist");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const first = await startThrough(workspaceId, { pipeline: "p", brief: "One" });
    stopThrough(first.id, "Stopped");
    const second = await startThrough(workspaceId, { pipeline: "p", brief: "Two" });

    expect(runsOfThrough(workspaceId).map((run) => [run.id, run.state])).toEqual([
      [second.id, "running"],
      [first.id, "stopped"],
    ]);
  });

  it("stops a running run with the given message and rejects a run that ended", async () => {
    const { module, ended, startThrough, stopThrough } = probe();
    const server = await start({
      env: scriptEnv({ worker: ["hang", "hang"] }),
      extraModules: [module],
    });
    const { workspaceId } = await workspace(server, "keystop");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const run = await startThrough(workspaceId, { pipeline: "p", brief: "Build the thing" });

    stopThrough(run.id, "Stopped by the coordinator");

    expect(await getRun(server, run.id)).toMatchObject({
      state: "stopped",
      message: "Stopped by the coordinator",
    });
    expect(ended).toHaveLength(1);
    expect(() => stopThrough(run.id, "again")).toThrow(/The run is stopped/);
    expect(() => stopThrough("missing", "x")).toThrow(/No pipeline run missing/);
  });

  it("reports a failed gate stage to the listener with its message", async () => {
    const { module, ended, startThrough } = probe();
    const server = await start({
      env: scriptEnv({ worker: [REGRESSION] }),
      extraModules: [module],
    });
    const { workspaceId } = await workspace(server, "keyfail");
    userPipeline(
      server.paths.root,
      "p",
      `${IMPLEMENT}\n[[stage]]\nname = "gates"\ngates = ["check"]\nfail_first = "artifact"\n`,
    );

    const run = await startThrough(workspaceId, {
      pipeline: "p",
      brief: "Build the thing",
      bugFix: true,
    });
    await untilState(server, run.id, "failed");

    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({
      id: run.id,
      state: "failed",
      message: "missing fail-first proof for adds (proofs/adds.md)",
    });
  });

  // ADR 0206: `testsFrom` seeds the manifest, so a redo of a bug fix keeps the tests and proofs it already listed.
  it("starts with the tests of the run named by testsFrom, and refuses a run of another workspace", async () => {
    const { module, startThrough, runsOfThrough } = probe();
    const server = await start({
      env: scriptEnv({ worker: [REGRESSION, DONE] }),
      extraModules: [module],
    });
    const { workspaceId } = await workspace(server, "testsfrom");
    const { workspaceId: otherId } = await workspace(server, "testsfrom-other");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const first = await startThrough(workspaceId, {
      pipeline: "p",
      brief: "Fix the stall",
      bugFix: true,
    });
    await untilState(server, first.id, "passed");
    const proved = (await getRun(server, first.id)).tests;
    expect(proved).toEqual([{ name: "adds", regression: true, proof: "proofs/adds.md" }]);

    const redo = await startThrough(workspaceId, {
      pipeline: "p",
      brief: "Clean up the fix",
      bugFix: true,
      testsFrom: first.id,
    });
    await untilState(server, redo.id, "passed");

    expect(redo.tests).toEqual(proved);
    // A later report adds to the seeded manifest instead of replacing it.
    expect((await getRun(server, redo.id)).tests).toEqual(proved);

    await expect(
      startThrough(workspaceId, { pipeline: "p", brief: "No such run", testsFrom: "missing" }),
    ).rejects.toMatchObject({ status: 404, code: "run_not_found" });
    await expect(
      startThrough(otherId, { pipeline: "p", brief: "Elsewhere", testsFrom: first.id }),
    ).rejects.toMatchObject({ status: 404, code: "run_not_found" });
    expect(runsOfThrough(workspaceId).map((run) => run.id)).toEqual([redo.id, first.id]);
    expect(runsOfThrough(otherId)).toEqual([]);
  });

  it("runs the worker stage on the workerModel for this run only", async () => {
    const { module, startThrough } = probe();
    const server = await start({
      env: { ...scriptEnv({ worker: [DONE] }), FAKE_PI_MODELS: "fake/fake-1,fake/other-1" },
      extraModules: [module],
    });
    const { workspaceId } = await workspace(server, "keymodel");
    userPipeline(server.paths.root, "p", IMPLEMENT);

    const run = await startThrough(workspaceId, {
      pipeline: "p",
      brief: "Build the thing",
      workerModel: "fake/other-1",
    });
    await untilState(server, run.id, "passed");

    const { workerAgentId } = await getRun(server, run.id);
    const launched = readFileSync(join(scratch, "record.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string> })
      .find((entry) => entry.env.PI_SPORE_AGENT_ID === workerAgentId);
    const { argv } = launched as { argv: string[] };
    expect(argv.slice(argv.indexOf("--provider"), argv.indexOf("--provider") + 4)).toEqual([
      "--provider",
      "fake",
      "--model",
      "other-1",
    ]);
  });

  it("refuses a workerModel Pi cannot run, and takes spore/auto, which Pi need not list", async () => {
    const { module, startThrough, runsOfThrough } = probe();
    const server = await start({
      env: { ...scriptEnv({ worker: [DONE] }), FAKE_PI_MODELS: "fake/one" },
      extraModules: [module],
    });
    const { workspaceId } = await workspace(server, "unknownmodel");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const request = { pipeline: "p", brief: "Build the thing" };

    await expect(
      startThrough(workspaceId, { ...request, workerModel: "other/one" }),
    ).rejects.toMatchObject({
      status: 400,
      code: "unknown_model",
      message: expect.stringMatching(/other\/one[\s\S]*fake\/one/),
    });
    expect(runsOfThrough(workspaceId)).toEqual([]);

    const routed = await startThrough(workspaceId, { ...request, workerModel: "spore/auto" });
    await untilState(server, routed.id, "passed");
  });
});

describe("the polish turn", () => {
  const NIT = { severity: "minor", title: "Name the loop variable", file: "a.txt", line: 1 };
  const approveWith = (...findings: unknown[]) => ({
    summary: "Good",
    verdict: "approve",
    findings,
  });
  const SOLID = { summary: "Solid", verdict: "approve" };

  // The user's own pipeline files: their gates are a later stage, not in the review group.
  const USER_DEFAULT = `# The default pipeline
id = "default"

[[stage]]
name = "implement"
role = "worker"
tier = "route"

[[stage]]
name = "adversarial"
role = "adversarial-reviewer"
rounds = 2
fix_passes = 1
early_stop = "jev"

[[stage]]
name = "gates"
gates = ["check", "test"]
fail_first = "artifact"
`;
  const USER_LIGHT = `# A lighter pipeline for small, clear slices: no adversarial review.
id = "light"

[[stage]]
name = "implement"
role = "worker"
tier = "route"

[[stage]]
name = "reviewer"
role = "reviewer"
rounds = 1
fix_passes = 1
early_stop = "jev"

[[stage]]
name = "gates"
gates = ["check", "test"]
fail_first = "artifact"
`;

  it("polishes the built-in default after approvals with a finding, then runs the grouped gates once more", async () => {
    const declined = {
      summary: "Declined the nit",
      responses: [{ finding: 1, status: "declined", reason: "The name is clear" }],
    };
    const server = await start({
      env: scriptEnv({
        worker: [DONE, declined],
        reviewer: [approveWith(NIT)],
        "adversarial-reviewer": [SOLID],
      }),
      roleDefaults: async (role) =>
        role === "reviewer" ? { provider: "fake", modelId: "strong" } : {},
    });
    writeTiers(server.paths.root, TIERS);
    const { workspaceId, agentId } = await workspace(server, "builtin", {
      config: config({ check: "pass", test: "pass" }),
    });

    const { run } = await json<{ run: PipelineRun }>(
      await startRun(server, workspaceId, "default"),
      201,
    );
    const done = await untilEnded(server, run.id);

    expect(done.state).toBe("passed");
    expect(kinds(done)).toEqual(["task1", "review1", "review1", "polish1"]);
    const polish = done.turns[3] as PipelineTurn;
    expect(polish.report?.responses).toEqual(declined.responses);
    const prompt = (await chat(server, polish.agentId)).find((message) =>
      message.includes(`Turn: ${polish.id}`),
    );
    expect(prompt).toContain('1. [minor] (stage "review") Name the loop variable (a.txt:1)');
    expect(ran()).toEqual(["check", "test", "check", "test"]);
    await until(() =>
      said(server, agentId).some((m) => m.startsWith("user: ") && m.includes("ended passed")),
    );
    const ended = said(server, agentId).filter(
      (m) => m.startsWith("user: ") && m.includes("ended passed"),
    );
    expect(ended).toHaveLength(1);
    expect(ended[0]).toContain('- Stage "review", round 1: approve');
    expect(ended[0]).toContain('- Stage "adversarial", round 1: approve');
    expect(ended[0]).toContain(
      "  - minor: Name the loop variable (a.txt:1). Declined: The name is clear",
    );
  });

  it.each([
    ["default", USER_DEFAULT, "adversarial-reviewer"],
    ["light", USER_LIGHT, "reviewer"],
  ])("polishes the user's %s pipeline before its gate stage runs", async (id, text, role) => {
    const fixed = { summary: "Fixed it", responses: [{ finding: 1, status: "fixed" }] };
    const server = await start({
      env: scriptEnv({ worker: [DONE, fixed], [role]: [approveWith(FINDING)] }),
    });
    const { workspaceId } = await workspace(server, `user-${id}`, {
      config: config({ check: "pass", test: "pass" }),
    });
    userPipeline(server.paths.root, id, text);

    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId, id), 201);
    const done = await untilEnded(server, run.id);

    expect(done.state).toBe("passed");
    expect(kinds(done)).toEqual(["task1", "review1", "polish1"]);
    const polish = done.turns[2] as PipelineTurn;
    const gates = await actionRuns(server, workspaceId);
    expect(gates.map((gate) => gate.action).sort()).toEqual(["check", "test"]);
    expect(Math.min(...gates.map((gate) => gate.createdAt))).toBeGreaterThan(
      polish.reportedAt as number,
    );
  });

  it("starts no polish for an approval without findings, or with findings of a stage with polish off", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE],
        reviewer: [approveWith(FINDING)],
        "adversarial-reviewer": [SOLID],
      }),
    });
    const pipeline = `${withReview("polish = false")}\n[[stage]]\nname = "adversarial"\nrole = "adversarial-reviewer"\nwith_previous = true\n`;

    const { run } = await runUntil(server, "unpolished", pipeline, "passed");

    expect(kinds(run)).toEqual(["task1", "review1", "review1"]);
  });

  it("refuses duplicate responses, and a polish report that leaves a finding out once, then takes the same report", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, "hang"], reviewer: [approveWith(FINDING, NIT)] }),
    });
    const { workspaceId } = await workspace(server, "missing");
    userPipeline(server.paths.root, "p", withReview());
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    const polishOf = async () =>
      (await getRun(server, run.id)).turns.find((turn) => turn.kind === "polish");
    await until(async () => (await polishOf()) !== undefined);
    const polish = (await polishOf()) as PipelineTurn;
    holdJobs(server);
    const worker = asAgent(server, polish.agentId, workspaceId);
    const body = {
      turn: polish.id,
      summary: "Fixed one",
      responses: [{ finding: 1, status: "fixed" }],
    };

    const twice = await worker("POST", "reports", {
      ...body,
      responses: [
        { finding: 1, status: "fixed" },
        { finding: 1, status: "declined", reason: "Not needed" },
      ],
    });
    const first = await worker("POST", "reports", body);
    const second = await worker("POST", "reports", body);

    expect(await twice.json()).toMatchObject({ error: { code: "bad_report" } });
    expect(first.status).toBe(409);
    expect(await first.json()).toEqual({
      error: {
        code: "missing_responses",
        message: `Give a response for each finding; missing: 2. Call report again with turn ${polish.id}.`,
      },
    });
    expect((await json<{ turn: PipelineTurn }>(second)).turn.report?.responses).toEqual(
      body.responses,
    );
  });

  it("has the last fix answer each finding, and tells the asking chat what it fixed and declined", async () => {
    const reviseTwice = {
      summary: "Two problems",
      verdict: "revise",
      findings: [FINDING, { ...FINDING, title: "Rewrite the module", file: "b.txt" }],
    };
    const answered = {
      summary: "Fixed one",
      responses: [
        { finding: 1, status: "fixed" },
        { finding: 2, status: "declined", reason: "Out of scope per the brief" },
      ],
    };
    const server = await start({
      env: scriptEnv({
        worker: [DONE, answered],
        reviewer: [reviseTwice],
        "adversarial-reviewer": [SOLID],
      }),
    });
    const { workspaceId, agentId } = await workspace(server, "lastfix-answers", {
      config: config({ check: "pass", test: "pass" }),
    });
    userPipeline(
      server.paths.root,
      "p",
      `${withReview("fix_passes = 1")}\n[[stage]]\nname = "gates"\nwith_previous = true\ngates = ["check"]\n\n[[stage]]\nname = "later"\nrole = "adversarial-reviewer"\n`,
    );

    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    const done = await untilEnded(server, run.id);

    expect(done.state).toBe("passed");
    expect(kinds(done)).toEqual(["task1", "review1", "fix1", "review1"]);
    const fix = done.turns[2] as PipelineTurn;
    expect(fix.report?.responses).toEqual(answered.responses);
    const prompt = (await chat(server, fix.agentId)).find((message) =>
      message.includes(`Turn: ${fix.id}`),
    );
    expect(prompt).toContain("2. [important] Rewrite the module (b.txt:2)");
    expect(prompt).toContain("and responses: one entry per finding number");
    await until(() =>
      said(server, agentId).some((m) => m.startsWith("user: ") && m.includes("ended passed")),
    );
    const ended = said(server, agentId).find(
      (m) => m.startsWith("user: ") && m.includes("ended passed"),
    );
    expect(ended).toContain('- Stage "later", round 1: approve');
    expect(ended).toContain("  - important: Missing null check (a.txt:2). Fixed");
    expect(ended).toContain(
      "  - important: Rewrite the module (b.txt:2). Declined: Out of scope per the brief",
    );
  });

  it("refuses responses on a fix that is not the last", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, "hang"], reviewer: [REVISE] }),
    });
    const { workspaceId } = await workspace(server, "early-fix");
    userPipeline(server.paths.root, "p", withReview("rounds = 2"));
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    const fixOf = async () =>
      (await getRun(server, run.id)).turns.find((turn) => turn.kind === "fix");
    await until(async () => (await fixOf()) !== undefined);
    const fix = (await fixOf()) as PipelineTurn;
    holdJobs(server);

    const response = await asAgent(server, fix.agentId, workspaceId)("POST", "reports", {
      turn: fix.id,
      summary: "Fixed",
      responses: [{ finding: 1, status: "fixed" }],
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "bad_report" } });
  });

  it("marks no finding as unanswered for a fix that was not the last when the run stops before the next review", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, FIX], reviewer: [REVISE] }),
    });
    const { workspaceId, agentId } = await workspace(server, "stopped-early");
    userPipeline(server.paths.root, "p", withReview("rounds = 2"));
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () =>
      (await getRun(server, run.id)).turns.some((turn) => turn.kind === "fix"),
    );
    const fix = (await getRun(server, run.id)).turns.find((turn) => turn.kind === "fix");
    holdJobs(server);
    await asAgent(server, fix?.agentId as string, workspaceId)("POST", "reports", {
      turn: fix?.id,
      summary: "Fixed",
    });

    await server.request("POST", `/api/pipelines/runs/${run.id}/cancel`);

    await until(() =>
      said(server, agentId).some((m) => m.startsWith("user: ") && m.includes("ended stopped")),
    );
    const ended = said(server, agentId).find(
      (m) => m.startsWith("user: ") && m.includes("ended stopped"),
    );
    expect(ended).toContain("  - important: Missing null check (a.txt:2)");
    expect(ended).not.toContain("No response");
  });

  it("fails the run when the grouped gates turn red after the polish, with no turn after it", async () => {
    const fixed = { summary: "Fixed it", responses: [{ finding: 1, status: "fixed" }] };
    const server = await start({
      env: scriptEnv({ worker: [DONE, fixed], reviewer: [approveWith(FINDING)] }),
    });
    const { workspaceId } = await workspace(server, "red-after", {
      config: config({ check: "pass-first" }),
    });
    userPipeline(
      server.paths.root,
      "p",
      `${withReview()}\n[[stage]]\nname = "gates"\nwith_previous = true\ngates = ["check"]\n`,
    );

    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    const done = await untilEnded(server, run.id);

    expect(done.state).toBe("failed");
    expect(done.message).toContain("gate output: boom");
    expect(kinds(done)).toEqual(["task1", "review1", "polish1"]);
    expect(ran()).toEqual(["check", "check"]);
  });

  it("gives a failed polish turn to a fresh worker on the worker stage's model, not the reviewer's", async () => {
    const fixed = { summary: "Fixed it", responses: [{ finding: 1, status: "fixed" }] };
    const server = await start({
      env: scriptEnv({ worker: [DONE, { error: LIMIT }, fixed], reviewer: [approveWith(FINDING)] }),
    });
    const { workspaceId } = await workspace(server, "fresh-polish");
    userPipeline(server.paths.root, "p", withReview('model = "fake/strong"'));
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);

    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/fresh`));
    const done = await untilEnded(server, run.id);

    expect(done.state).toBe("passed");
    expect(kinds(done)).toEqual(["task1", "review1", "polish1", "polish1"]);
    const fresh = done.turns[3] as PipelineTurn;
    expect(fresh).toMatchObject({ attempts: 2, report: { responses: fixed.responses } });
    expect(modelOf(fresh.agentId)).toBe("spore/auto");
    expect((await chat(server, fresh.agentId)).find((m) => m.startsWith("user: "))).toContain(
      "The reviewers approved. These findings are optional.",
    );
  });
});

describe("a revise run", () => {
  const LOOKS_FINE = { summary: "Looks fine", verdict: "approve", findings: [FINDING] };
  const APPROVE = { summary: "Good", verdict: "approve" };

  const untilState = (server: TestServer, runId: string, state: PipelineRun["state"]) =>
    until(async () => (await getRun(server, runId)).state === state);

  const commit = (folder: string, file: string, text: string) => {
    writeFileSync(join(folder, file), text);
    execFileSync("git", ["add", file], { cwd: folder });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", file], {
      cwd: folder,
    });
  };

  /**
   * A git workspace whose first run (implement, then a review that approves with a finding) passed, and a way to start
   * the built-in revise pipeline after it. The gates pass.
   */
  async function afterFirstRun(name: string, script: Record<string, unknown[]>) {
    const { module, startThrough } = probe();
    const server = await start({
      env: scriptEnv(script),
      extraModules: [module],
      roleDefaults: async (role) =>
        role === "reviewer" ? { provider: "fake", modelId: "strong" } : {},
    });
    writeTiers(server.paths.root, TIERS);
    const { workspaceId, agentId, folder } = await workspace(server, name, {
      git: true,
      config: config({ check: "pass", test: "pass" }),
    });
    userPipeline(server.paths.root, "p", withReview("polish = false"));
    const first = await startThrough(workspaceId, { pipeline: "p", brief: "Build the thing" });
    await untilState(server, first.id, "passed");
    const revise = (request: Partial<StartRunRequest> = {}) =>
      startThrough(workspaceId, {
        pipeline: "revise",
        brief: "Fix the thing",
        previousRunId: first.id,
        ...request,
      });
    const stageAgents = async () =>
      (
        await json<{ agents: { id: string; kind: string; role: string }[] }>(
          await server.request("GET", `/api/agents?workspaceId=${workspaceId}`),
        )
      ).agents.filter((agent) => agent.kind === "stage");
    return {
      server,
      workspaceId,
      agentId,
      folder,
      first: await getRun(server, first.id),
      revise,
      startThrough,
      stageAgents,
    };
  }

  it("gives the fix to the earlier run's worker, makes no new worker, and one reviewer", async () => {
    const { server, first, revise, stageAgents } = await afterFirstRun("reuse", {
      worker: [DONE, FIX],
      reviewer: [LOOKS_FINE, APPROVE],
    });
    const before = await stageAgents();

    const run = await revise();
    await untilState(server, run.id, "passed");

    const done = await getRun(server, run.id);
    const fix = done.turns[0] as PipelineTurn;
    expect(done.workerAgentId).toBe(first.workerAgentId);
    expect(fix).toMatchObject({ kind: "task", agentId: first.workerAgentId });
    const after = await stageAgents();
    expect(after.filter((agent) => agent.role === "worker").map((agent) => agent.id)).toEqual([
      first.workerAgentId,
    ]);
    const reviewers = (agents: { role: string }[]) =>
      agents.filter((agent) => agent.role === "reviewer").length;
    expect(reviewers(after)).toBe(reviewers(before) + 1);
    const prompt = (await chat(server, first.workerAgentId as string)).find((message) =>
      message.includes(`Turn: ${fix.id}`),
    );
    expect(prompt).toContain('Your change came back with a new brief. You are the "fix" stage');
    expect(prompt).toContain(`pipelines/${run.id}/brief.md`);
    expect(prompt).toContain("## Brief\n\nFix the thing");
  });

  it("gives a failed task of a reuse stage to a fresh worker with a handoff note", async () => {
    const failure = {
      error: LIMIT,
      calls: [{ name: "bash", arguments: { command: "npm test" } }],
    };
    const { server, first, revise } = await afterFirstRun("reuse-fresh", {
      worker: [DONE, failure, FIX],
      reviewer: [LOOKS_FINE, APPROVE],
    });

    const run = await revise();
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);
    // The fresh worker runs on the worker role default, which the review's min_strength_over needs a tier for.
    writeTiers(server.paths.root, { ...TIERS, "fake/fake-1": "local" });
    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/fresh`));
    await untilState(server, run.id, "passed");

    const done = await getRun(server, run.id);
    const fresh = done.turns[1] as PipelineTurn;
    expect(done.workerAgentId).not.toBe(first.workerAgentId);
    expect(fresh).toMatchObject({ kind: "task", agentId: done.workerAgentId, attempts: 2 });
    const note = (await chat(server, fresh.agentId)).find((message) =>
      message.startsWith("user: "),
    );
    expect(note).toContain("This is attempt 2 of this turn.");
    expect(note).toContain('You are the "fix" stage of pipeline "revise". Implement the brief.');
    expect(note).not.toContain("Your change came back with a new brief");
  });

  it("renames the reused worker to the slice name of a named revise run", async () => {
    const { server, first, revise } = await afterFirstRun("reuse-title", {
      worker: [DONE, FIX],
      reviewer: [LOOKS_FINE, APPROVE],
    });

    const run = await revise({ name: "push_line tool" });
    await untilState(server, run.id, "passed");

    const worker = await stageAgent(server, first.workerAgentId as string);
    expect(worker.agent.title).toBe("push_line tool - fix");
  });

  it("shows the reviewer the earlier review and a diff of the fix alone", async () => {
    const { server, workspaceId, agentId, folder, revise } = await afterFirstRun("fixdiff", {
      worker: [DONE, FIX],
      reviewer: [LOOKS_FINE, APPROVE],
    });
    commit(folder, "before.txt", "before line\n");
    // The fix turn waits until the test made its change, so the change lands after the revise started.
    const hold = join(folder, ".fake-pi-hold-turn");
    writeFileSync(hold, "");

    const run = await revise();
    commit(folder, "after.txt", "after line\n");
    rmSync(hold);
    await untilState(server, run.id, "passed");

    const review = (await getRun(server, run.id)).turns[1] as PipelineTurn;
    const prompt = (await chat(server, review.agentId))[0];
    const fixDiff = `pipelines/${run.id}/review-1-fix.diff`;
    expect(prompt).toContain("This run is a fix pass of a change a pipeline already checked.");
    expect(prompt).toContain(
      `${fixDiff}: the commits since the fix started, then the uncommitted and untracked files.`,
    );
    expect(prompt).toContain("Looks fine");
    expect(prompt).toContain("1. [important] Missing null check (a.txt:2)");
    expect(prompt).toContain(
      "Answer revise only for a finding that is a bug, a wrong test, a missing test of the golden path or of a harmful failure, a regression, a break of the brief, or code the brief did not ask for.",
    );
    const diff = await json<BridgeArtifactFile>(
      await asAgent(
        server,
        agentId,
        workspaceId,
      )("GET", `artifacts/file?scope=workspace&path=${fixDiff}`),
    );
    expect(diff.content).toContain("+after line");
    expect(diff.content).not.toContain("+before line");
  });

  it("passes after an approve and the gates", async () => {
    const { server, revise } = await afterFirstRun("approve", {
      worker: [DONE, FIX],
      reviewer: [LOOKS_FINE, APPROVE],
    });

    const run = await revise();
    await untilState(server, run.id, "passed");

    expect(kinds(await getRun(server, run.id))).toEqual(["task1", "review1"]);
    expect(ran()).toEqual(["check", "test"]);
  });

  it("makes one last fix after a REVISE, then runs the gates, with no second review or approval", async () => {
    const { server, first, revise, stageAgents } = await afterFirstRun("lastfix", {
      worker: [DONE, FIX, LAST_FIX],
      reviewer: [LOOKS_FINE, REVISE],
    });
    const before = await stageAgents();

    const run = await revise();
    await untilState(server, run.id, "passed");

    const done = await getRun(server, run.id);
    expect(kinds(done)).toEqual(["task1", "review1", "fix1"]);
    const lastFix = done.turns[2] as PipelineTurn;
    expect(lastFix.agentId).toBe(first.workerAgentId);
    const prompt = (await chat(server, lastFix.agentId)).find((message) =>
      message.includes(`Turn: ${lastFix.id}`),
    );
    expect(prompt).toContain("This is the last fix: no review follows it.");
    expect((await stageAgents()).length).toBe(before.length + 1);
    const { approvals } = await json<{ approvals: Approval[] }>(
      await server.request("GET", "/api/attention/approvals"),
    );
    expect(approvals).toEqual([]);
    // The gates run in review's group (ADR 0178 rule 21), then once more after the last fix.
    expect(ran()).toEqual(["check", "test", "check", "test"]);
  });

  it("refuses a reuse with no previous run, a previous run for another pipeline, and a worker model", async () => {
    const { workspaceId, revise, startThrough } = await afterFirstRun("refused", {
      worker: [DONE],
      reviewer: [LOOKS_FINE],
    });

    await expect(
      startThrough(workspaceId, { pipeline: "revise", brief: "Fix the thing" }),
    ).rejects.toMatchObject({
      status: 400,
      code: "bad_request",
      message: expect.stringContaining('Pipeline "revise" reuses'),
    });
    await expect(revise({ pipeline: "p" })).rejects.toMatchObject({
      status: 400,
      code: "bad_request",
      message: expect.stringContaining('Pipeline "p"'),
    });
    await expect(revise({ workerModel: "fake/other-1" })).rejects.toMatchObject({
      status: 400,
      code: "bad_request",
    });
    await expect(revise({ previousRunId: "missing" })).rejects.toMatchObject({
      status: 404,
      code: "run_not_found",
    });
  });
});

describe("leftover cuts of a passed run", () => {
  const CUTS = ["a.txt: drop the null check that cannot fire", "b.txt: inline the helper"];
  const ANSWERED = {
    summary: "Made one cut",
    responses: [
      { finding: 1, status: "fixed" },
      { finding: 2, status: "declined", reason: "The helper has two callers" },
    ],
  };
  const cut = (server: TestServer, ids: { agentId: string; workspaceId: string }, runId: string) =>
    asAgent(server, ids.agentId, ids.workspaceId)("POST", `pipelines/${runId}/cut`, { cuts: CUTS });
  const errorOf = async (response: Response, status: number) =>
    (await json<{ error: { code: string } }>(response, status)).error.code;

  /** A workspace whose gates pass, and its first run of a worker-only pipeline, passed. */
  async function passedRun(server: TestServer, name: string) {
    const ids = await workspace(server, name, { config: config({ check: "pass", test: "pass" }) });
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, ids.workspaceId), 201);
    return { ids, passed: await untilEnded(server, run.id) };
  }

  it("gives the cuts to the passed run's worker, runs the gates, and tells the asking chat each answer", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE, ANSWERED] }) });
    const { ids, passed } = await passedRun(server, "cuts");
    // A user file with the id cut and no gates does not replace the built-in.
    userPipeline(
      server.paths.root,
      "cut",
      'id = "cut"\n\n[[stage]]\nname = "cut"\nrole = "worker"\nworker = "reuse"\n',
    );
    const stageAgents = async () =>
      (
        await json<{ agents: { id: string; kind: string }[] }>(
          await server.request("GET", `/api/agents?workspaceId=${ids.workspaceId}`),
        )
      ).agents
        .filter((agent) => agent.kind === "stage")
        .map((agent) => agent.id);
    const before = await stageAgents();

    const { run } = await json<{ run: PipelineRun }>(await cut(server, ids, passed.id), 201);
    const done = await untilEnded(server, run.id);

    expect(done).toMatchObject({
      state: "passed",
      pipelineId: "cut",
      cuts: CUTS,
      workerAgentId: passed.workerAgentId,
    });
    expect(kinds(done)).toEqual(["task1"]);
    const task = done.turns[0] as PipelineTurn;
    expect(task).toMatchObject({
      agentId: passed.workerAgentId,
      report: { responses: ANSWERED.responses },
    });
    expect(await stageAgents()).toEqual(before);
    expect(ran()).toEqual(["check", "test"]);
    expect((await getRun(server, passed.id)).state).toBe("passed");
    const prompt = (await chat(server, task.agentId)).find((message) =>
      message.includes(`Turn: ${task.id}`),
    );
    expect(prompt).toContain(`1. ${CUTS[0]}\n2. ${CUTS[1]}`);
    expect(prompt).toContain("Make only these cuts. No new code.");
    const endOf = () =>
      said(server, ids.agentId).find(
        (m) => m.startsWith("user: ") && m.includes(`run ${run.id}`) && m.includes("ended passed"),
      );
    await until(() => endOf() !== undefined);
    expect(endOf()).toContain(
      `Cuts:\n- 1. ${CUTS[0]}. Done\n- 2. ${CUTS[1]}. Declined: The helper has two callers`,
    );
  });

  it("refuses another chat's run, a run that has not passed, a closed worker, and a third cut in a row", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, ANSWERED, ANSWERED, "hang"] }),
    });
    const { ids, passed } = await passedRun(server, "cut-refusals");
    const cutUntilEnded = async (runId: string) =>
      untilEnded(
        server,
        (await json<{ run: PipelineRun }>(await cut(server, ids, runId), 201)).run.id,
      );
    const second = await cutUntilEnded((await cutUntilEnded(passed.id)).id);
    const { agent: newChat } = await json<{ agent: { id: string } }>(
      await server.request("POST", "/api/agents/chats", {
        workspaceId: ids.workspaceId,
        kind: "worker",
      }),
      201,
    );
    const other = { agentId: newChat.id, workspaceId: ids.workspaceId };

    expect(second.state).toBe("passed");
    expect(await errorOf(await cut(server, ids, second.id), 409)).toBe("cut_limit");
    expect(await errorOf(await cut(server, other, second.id), 403)).toBe("not_your_run");
    await until(
      async () =>
        (await server.request("POST", `/api/agents/${second.workerAgentId}/close`)).status === 200,
    );
    expect(await errorOf(await cut(server, ids, second.id), 409)).toBe("worker_gone");
    const { run: stopped } = await json<{ run: PipelineRun }>(
      await startRun(server, ids.workspaceId),
      201,
    );
    await json(await server.request("POST", `/api/pipelines/runs/${stopped.id}/cancel`));
    // The new worker chat is the active one, so it asked for this run.
    expect(await errorOf(await cut(server, other, stopped.id), 409)).toBe("run_not_passed");
  });

  it("refuses a cut whose worker was closed while the cut read the workspace head", async () => {
    let hold = false;
    let entered = false;
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Git, but its head read waits while `hold` is set, for projects whose folder name ends with "-held".
    const heldGit: ServerModule = {
      id: "held-git",
      requires: ["projects"],
      core: false,
      setup(host) {
        const git = createGitProvider(host.exec, host.home.worktrees);
        const changes = git.changes as NonNullable<typeof git.changes>;
        host.use(ProjectsKey).registerVcs({
          ...git,
          kind: "held-git",
          priority: 20,
          detect: async (path) => path.endsWith("-held") && git.detect(path),
          changes: {
            ...changes,
            head: async (location) => {
              if (hold) {
                entered = true;
                await released;
              }
              return changes.head(location);
            },
          },
        });
      },
    };
    const server = await start({ env: scriptEnv({ worker: [DONE] }), extraModules: [heldGit] });
    const ids = await workspace(server, "cut-held", {
      git: true,
      config: config({ check: "pass", test: "pass" }),
    });
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, ids.workspaceId), 201);
    const passed = await untilEnded(server, run.id);
    hold = true;

    const pending = cut(server, ids, passed.id);
    await until(() => entered);
    await until(
      async () =>
        (await server.request("POST", `/api/agents/${passed.workerAgentId}/close`)).status === 200,
    );
    release();

    expect(await errorOf(await pending, 409)).toBe("worker_gone");
    const { runs } = await json<{ runs: PipelineRun[] }>(
      await server.request("GET", `/api/pipelines/workspaces/${ids.workspaceId}/runs`),
    );
    expect(runs.map((found) => found.id)).toEqual([passed.id]);
  });

  it("keeps a blocked cut run on its worker: Fresh agent is refused", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE, { error: LIMIT }] }) });
    const { ids, passed } = await passedRun(server, "cut-fresh");
    const { run } = await json<{ run: PipelineRun }>(await cut(server, ids, passed.id), 201);
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);

    const fresh = await server.request("POST", `/api/pipelines/runs/${run.id}/fresh`);

    expect(await errorOf(fresh, 409)).toBe("cut_keeps_worker");
    const blocked = await getRun(server, run.id);
    expect(blocked.blocked).toContain("A cut run keeps its worker");
    expect(blocked.turns.map((turn) => turn.agentId)).toEqual([passed.workerAgentId]);
  });
});

describe("starting a run from the orchestrator chat (ADR 0162)", () => {
  /** The chat's own call, with the tool call id as its receipt. */
  const startAsChat = (
    server: TestServer,
    ids: { agentId: string; workspaceId: string },
    body: unknown,
    receipt: string,
  ) => {
    const token = server.agentTokens.issue(ids);
    return server.request("POST", "/api/bridge/pipelines", body, {
      "x-pi-spore-token": "",
      authorization: `Bearer ${token}`,
      "idempotency-key": receipt,
    });
  };

  const writeBrief = async (server: TestServer, ids: { agentId: string; workspaceId: string }) =>
    json(
      await asAgent(server, ids.agentId, ids.workspaceId)("POST", "artifacts", {
        scope: "workspace",
        path: "briefs/slice.md",
        content: "Build the slice",
      }),
    );

  it("starts one run for a replayed receipt, defaults to the default pipeline, and refuses a missing brief", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const ids = await workspace(server, "chatstart");
    await writeBrief(server, ids);

    const first = await json<{ run: PipelineRun }>(
      await startAsChat(server, ids, { brief: "briefs/slice.md" }, "call-1"),
      201,
    );
    const second = await json<{ run: PipelineRun }>(
      await startAsChat(server, ids, { brief: "briefs/slice.md" }, "call-1"),
      201,
    );

    expect(second.run.id).toBe(first.run.id);
    expect(first.run).toMatchObject({
      pipelineId: "default",
      brief: "Build the slice",
      askingAgentId: ids.agentId,
    });
    const { runs } = await json<{ runs: PipelineRun[] }>(
      await server.request("GET", `/api/pipelines/workspaces/${ids.workspaceId}/runs`),
    );
    expect(runs).toHaveLength(1);

    const other = await workspace(server, "chatmissing");
    const missing = await json<{ error: { code: string; message: string } }>(
      await startAsChat(server, other, { brief: "briefs/none.md" }, "call-2"),
      404,
    );
    expect(missing.error).toMatchObject({ code: "brief_not_found" });
    expect(missing.error.message).toContain("briefs/none.md");
  });

  // ADR 0206: the chat says when a slice fixes an observed bug, and the run keeps it.
  it("passes bugFix of a chat start to the run, and a run started without it has none", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const ids = await workspace(server, "chatbug");
    await writeBrief(server, ids);
    const other = await workspace(server, "chatplain");
    await writeBrief(server, other);

    const { run: bug } = await json<{ run: PipelineRun }>(
      await startAsChat(server, ids, { brief: "briefs/slice.md", bugFix: true }, "call-1"),
      201,
    );
    const { run: plain } = await json<{ run: PipelineRun }>(
      await startAsChat(server, other, { brief: "briefs/slice.md" }, "call-2"),
      201,
    );

    expect(bug.bugFix).toBe(true);
    expect((await getRun(server, bug.id)).bugFix).toBe(true);
    expect("bugFix" in plain).toBe(false);
    expect("bugFix" in (await getRun(server, plain.id))).toBe(false);
  });

  it("passes the slice name of a chat start to the run", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const ids = await workspace(server, "chatname");
    await writeBrief(server, ids);

    const { run } = await json<{ run: PipelineRun }>(
      await startAsChat(
        server,
        ids,
        { brief: "briefs/slice.md", name: "push_line tool" },
        "call-1",
      ),
      201,
    );

    expect(run.name).toBe("push_line tool");
  });

  it("tells the asking chat once when the run passes, and gives usage_outcomes one row", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE] }),
      extraModules: [createUsageModule()],
    });
    const ids = await workspace(server, "chatend");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    await writeBrief(server, ids);

    const { run } = await json<{ run: PipelineRun }>(
      await startAsChat(server, ids, { brief: "briefs/slice.md", pipeline: "p" }, "call-1"),
      201,
    );
    await until(async () => (await getRun(server, run.id)).state === "passed");
    await until(async () =>
      (await chat(server, ids.agentId)).some((message) => message.includes("ended passed")),
    );

    // The fake Pi echoes each prompt, so only the user's messages count.
    const messages = (await chat(server, ids.agentId)).filter(
      (message) => message.startsWith("user: ") && message.includes("ended passed"),
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(`Pipeline run ${run.id}`);
    expect(messages[0]).toContain("Read the diff before the next slice.");
    expect(
      server.store.all<{ run_id: string }>(
        "SELECT run_id FROM usage_outcomes WHERE run_id = ?",
        run.id,
      ),
    ).toHaveLength(1);
  });
});

describe("the run's chat while the run works", () => {
  const GATES = `${IMPLEMENT}\n[[stage]]\nname = "gates"\ngates = ["check"]\nfail_first = "artifact"\n`;
  const REVISE_REPORT = { summary: "Still wrong", verdict: "revise", findings: [FINDING] };

  const inboxOf = async (server: TestServer) =>
    json<Inbox>(await server.request("GET", "/api/attention/inbox"));
  const workingFor = async (server: TestServer, agentId: string) =>
    (
      await json<{ agent: { workingFor?: string } }>(
        await server.request("GET", `/api/agents/${agentId}`),
      )
    ).agent.workingFor;
  const workspaceLabels = (server: TestServer): Record<string, string> =>
    (server.events.eventsOf("agents:working") as { workspaces?: Record<string, string> }[]).at(-1)
      ?.workspaces ?? {};
  const finishedFor = async (server: TestServer, agentId: string) =>
    (await inboxOf(server)).items.some(
      (item) => item.kind === "finished" && item.agentId === agentId,
    );
  const runningFor = async (server: TestServer, agentId: string) =>
    (await inboxOf(server)).running.find((item) => item.agentId === agentId);

  /** Waits for the chat's label, and says which label it last saw when the wait ends. */
  async function untilLabel(server: TestServer, agentId: string, expected: string | undefined) {
    let seen: string | undefined;
    try {
      await until(async () => {
        seen = await workingFor(server, agentId);
        return seen === expected;
      }, 3_000);
    } catch {
      throw new Error(`Expected workingFor ${expected}, last saw ${seen}`);
    }
  }

  /** Waits for the workspace row's label, and says which label it last saw when the wait ends. */
  async function untilWorkspaceLabel(
    server: TestServer,
    workspaceId: string,
    expected: string | undefined,
  ) {
    let seen: string | undefined;
    try {
      await until(async () => {
        seen = workspaceLabels(server)[workspaceId];
        return seen === expected;
      }, 3_000);
    } catch {
      throw new Error(`Expected workspace label ${expected}, last saw ${seen}`);
    }
  }

  async function untilFinished(server: TestServer, agentId: string) {
    try {
      await until(() => finishedFor(server, agentId), 3_000);
    } catch {
      throw new Error(`Expected a finished item for ${agentId} on Home, got none`);
    }
  }

  /** The chat answers once and goes idle, so Home lists it as finished. */
  async function idleChat(server: TestServer, agentId: string) {
    await json(await server.request("POST", `/api/agents/${agentId}/prompt`, { message: "hello" }));
    await untilFinished(server, agentId);
  }

  it("is working while the run runs, not finished on Home", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId, agentId } = await workspace(server, "label");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    await idleChat(server, agentId);

    await startRun(server, workspaceId);

    await untilLabel(server, agentId, "Pipeline: implement");
    expect(await finishedFor(server, agentId)).toBe(false);
    expect(await runningFor(server, agentId)).toMatchObject({
      status: "pipeline",
      detail: "Pipeline: implement",
    });
  });

  it("keeps the label in a gate stage that is blocked", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId, agentId } = await workspace(server, "gatelabel", {
      config: config({ test: "pass" }),
    });
    const file = join(server.paths.artifacts, "workspaces", workspaceId, "proofs/adds.md");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "FAIL: adds\n");
    userPipeline(server.paths.root, "p", GATES);
    await idleChat(server, agentId);

    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);

    expect((await getRun(server, run.id)).state).toBe("running");
    expect(await workingFor(server, agentId)).toBe("Pipeline: gates");
    // The workspace row says the same, even with no worker chat of its own (R7).
    await untilWorkspaceLabel(server, workspaceId, "Pipeline: gates");
    expect(await finishedFor(server, agentId)).toBe(false);
  });

  it("clears the label when the run passes, and the chat is finished again after it answers", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId, agentId, folder } = await workspace(server, "passlabel");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    await idleChat(server, agentId);

    // The hold file keeps the worker's turn open until the test has seen the label.
    const hold = join(folder, ".fake-pi-hold-turn");
    writeFileSync(hold, "");
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await untilLabel(server, agentId, "Pipeline: implement");
    await untilWorkspaceLabel(server, workspaceId, "Pipeline: implement");
    rmSync(hold);
    await until(async () => (await getRun(server, run.id)).state === "passed");
    // `chat` would open the chat, which counts as seeing it; the live events do not.
    await until(() => said(server, agentId).some((message) => message.includes("ended passed")));

    await untilLabel(server, agentId, undefined);
    await untilWorkspaceLabel(server, workspaceId, undefined);
    await untilFinished(server, agentId);
  });

  it("gives no label to a run that waits for the user: the approval is the Home item", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, FIX], reviewer: [REVISE_REPORT, REVISE_REPORT] }),
    });
    const { workspaceId, agentId, folder } = await workspace(server, "waitlabel");
    userPipeline(server.paths.root, "p", withReview("rounds = 2"));
    await idleChat(server, agentId);

    const hold = join(folder, ".fake-pi-hold-turn");
    writeFileSync(hold, "");
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await untilLabel(server, agentId, "Pipeline: implement");
    rmSync(hold);
    await until(async () => (await getRun(server, run.id)).state === "waiting_user");

    await untilLabel(server, agentId, undefined);
    const { items } = await inboxOf(server);
    expect(items.some((item) => item.kind === "approval" && item.agentId === agentId)).toBe(true);
    expect(await runningFor(server, agentId)).toBeUndefined();
  });

  it("sets the label again when the user answers the round limit with fix", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, FIX, "hang"],
        reviewer: [REVISE_REPORT, REVISE_REPORT],
      }),
    });
    const { workspaceId, agentId } = await workspace(server, "fixlabel");
    userPipeline(server.paths.root, "p", withReview("rounds = 2"));
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).state === "waiting_user");
    await untilLabel(server, agentId, undefined);

    const { approvals } = await json<{ approvals: Approval[] }>(
      await server.request("GET", "/api/attention/approvals?state=open"),
    );
    await json(
      await server.request("POST", `/api/attention/approvals/${approvals[0]?.id}/approve`),
    );

    await until(async () => (await getRun(server, run.id)).state === "running");
    await untilLabel(server, agentId, "Pipeline: review, round 2");
  });

  it("keeps labelling other chats when a running run's chat was deleted by retention", async () => {
    const DAY = 86_400_000;
    const START = 1_700_000_000_000;
    const home = join(scratch, "home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "settings.json"), JSON.stringify({ retention: { days: 30 } }));
    const env = scriptEnv({ worker: ["hang", "hang", "hang"] });
    const first = await start({ home, env, startAt: START });
    const gone = await workspace(first, "gone");
    userPipeline(home, "p", IMPLEMENT);
    const { runId } = await startAndWork(first, gone.workspaceId);
    // The run goes on without its chat, which is closed and, a month later, deleted.
    await json(await first.request("POST", `/api/agents/${gone.agentId}/close`));
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, startAt: START + 31 * DAY, firstId: 1_000 });
    await until(
      async () => (await second.request("GET", `/api/agents/${gone.agentId}`)).status === 404,
    );
    expect((await getRun(second, runId)).state).toBe("running");
    const other = await workspace(second, "other");
    await json(await startRun(second, other.workspaceId), 201);

    await untilLabel(second, other.agentId, "Pipeline: implement");
  });

  it("keeps labelling other chats when a labelled chat was deleted with its archived workspace", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang", "hang"] }) });
    const gone = await workspace(server, "archived");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    await startRun(server, gone.workspaceId);
    await untilLabel(server, gone.agentId, "Pipeline: implement");
    // The stage job would sync the labels when it settles; the next sync should be the other run's start.
    holdJobs(server);
    // Deleting an archived workspace drops its chats without the closed-chat hook, so the label set keeps the id.
    await servers.at(-1)?.agents.manager().forget(gone.agentId);
    const other = await workspace(server, "after-archived");

    await json(await startRun(server, other.workspaceId), 201);

    await untilLabel(server, other.agentId, "Pipeline: implement");
  });

  it("sets the label again after a restart in the middle of a stage", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({ worker: ["hang", { summary: "Done after restart" }] });
    const first = await start({ home, env });
    const { workspaceId, agentId } = await workspace(first, "restartlabel");
    userPipeline(home, "p", IMPLEMENT);
    const { runId } = await startAndWork(first, workspaceId);
    expect(await workingFor(first, agentId)).toBe("Pipeline: implement");
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000 });

    await untilLabel(second, agentId, "Pipeline: implement");
    await until(async () => (await getRun(second, runId)).state === "passed");
  });

  it("names round 2 of a review stage", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, FIX], reviewer: [REVISE_REPORT, "hang"] }),
    });
    const { workspaceId, agentId } = await workspace(server, "roundlabel");
    userPipeline(server.paths.root, "p", withReview("rounds = 2"));

    await startRun(server, workspaceId);

    await untilLabel(server, agentId, "Pipeline: review, round 2");
  });
});

describe("a parallel review group (ADR 0178)", () => {
  const GROUP = `${IMPLEMENT}
[[stage]]
name = "review"
role = "reviewer"
rounds = 2
fix_passes = 1

[[stage]]
name = "adversarial"
role = "adversarial-reviewer"
with_previous = true
rounds = 1
fix_passes = 1
`;
  const APPROVE = { summary: "Good", verdict: "approve" };
  const finding = (title: string) => ({ severity: "important", title });
  const restarted = (turnId: string) =>
    `user: pi-spore restarted while you worked. Continue, then call report with this turn.\n\nTurn: ${turnId}`;

  it("starts both reviewer turns before either reports", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: ["hang"], "adversarial-reviewer": ["hang"] }),
    });
    const { workspaceId } = await workspace(server, "both");
    userPipeline(server.paths.root, "p", GROUP);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    const reviews = async () =>
      (await getRun(server, run.id)).turns.filter(
        (turn) => turn.kind === "review" && turn.round === 1,
      );
    await until(async () => (await reviews()).length === 2);

    expect((await reviews()).map((turn) => turn.stage).sort()).toEqual(["adversarial", "review"]);
    expect((await reviews()).every((turn) => turn.report === undefined)).toBe(true);
  });

  it("goes to the next stage when both approve", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE],
        reviewer: [APPROVE, APPROVE],
        "adversarial-reviewer": [APPROVE],
      }),
    });

    const { run } = await runUntil(
      server,
      "approve",
      `${GROUP}\n[[stage]]\nname = "final"\nrole = "reviewer"\n`,
      "passed",
    );

    expect(kinds(run)).toEqual(["task1", "review1", "review1", "review1"]);
    const final = run.turns.find((turn) => turn.stage === "final") as PipelineTurn;
    for (const turn of run.turns.filter(
      (found) => found.stage !== "final" && found.kind === "review",
    ))
      expect(final.createdAt).toBeGreaterThanOrEqual(turn.reportedAt as number);
    // One job per group: the group of stages 1 and 2 never starts a job at stage 2.
    const started = server.services.jobs
      .list({ kind: "pipelines.stage" })
      .map((job) => (job.subject as { stageIndex: number }).stageIndex)
      .sort();
    expect(started).toEqual([0, 1, 3]);
  });

  it("gives the worker one fix with the findings of both reviewers", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, FIX],
        reviewer: [{ summary: "Not yet", verdict: "revise", findings: [finding("A")] }, APPROVE],
        "adversarial-reviewer": [
          { summary: "Breaks", verdict: "revise", findings: [finding("B")] },
        ],
      }),
    });

    const { run } = await runUntil(server, "onefix", GROUP, "passed");

    expect(kinds(run)).toEqual(["task1", "review1", "review1", "fix1", "review2"]);
    const fix = run.turns[3] as PipelineTurn;
    expect(fix.fixFor).toEqual(["review", "adversarial"]);
    const prompt = (await chat(server, fix.agentId)).find((message) =>
      message.includes(`Turn: ${fix.id}`),
    );
    expect(prompt).toContain('Stage "review":');
    expect(prompt).toContain('Stage "adversarial":');
    expect(prompt).toContain("1. [important] A");
    expect(prompt).toContain("2. [important] B");
    expect(prompt).toContain("A fresh reviewer checks the result next.");
    expect(run.turns[4]?.stage).toBe("review");
  });

  it("resumes the group after a restart, and reminds only the open member", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({
      worker: [DONE],
      reviewer: [APPROVE],
      "adversarial-reviewer": ["hang", APPROVE],
    });
    const first = await start({ home, env });
    const { workspaceId } = await workspace(first, "grouprestart");
    userPipeline(home, "p", GROUP);
    const { run } = await json<{ run: PipelineRun }>(await startRun(first, workspaceId), 201);
    const turnOf = async (stage: string) =>
      (await getRun(first, run.id)).turns.find((turn) => turn.stage === stage);
    await until(async () => {
      const review = await turnOf("review");
      const adversarial = await turnOf("adversarial");
      return (
        review?.report !== undefined &&
        adversarial !== undefined &&
        said(first, adversarial.agentId).some((message) => message.startsWith("assistant:"))
      );
    });
    const review = (await turnOf("review")) as PipelineTurn;
    const adversarial = (await turnOf("adversarial")) as PipelineTurn;
    // Both members started together, so the open one started before the other reported.
    expect(adversarial.createdAt).toBeLessThan(review.reportedAt as number);
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000 });
    await until(async () => (await getRun(second, run.id)).state === "passed");

    expect(kinds(await getRun(second, run.id))).toEqual(["task1", "review1", "review1"]);
    expect(
      (await chat(second, adversarial.agentId)).filter(
        (message) => message === restarted(adversarial.id),
      ),
    ).toHaveLength(1);
    expect(
      (await chat(second, review.agentId)).filter((message) =>
        message.startsWith("user: pi-spore restarted"),
      ),
    ).toEqual([]);
  });

  it("resumes the open member when Fresh agent replaces a failed one after a restart", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({
      worker: [DONE],
      reviewer: [{ error: LIMIT }, APPROVE],
      "adversarial-reviewer": ["hang", APPROVE],
    });
    const first = await start({ home, env });
    const { workspaceId } = await workspace(first, "blockedrestart");
    userPipeline(home, "p", GROUP);
    const { run } = await json<{ run: PipelineRun }>(await startRun(first, workspaceId), 201);
    const adversarialOf = async (server: TestServer) =>
      (await getRun(server, run.id)).turns.find((turn) => turn.stage === "adversarial");
    await until(async () => {
      const adversarial = await adversarialOf(first);
      return (
        (await getRun(first, run.id)).blocked !== undefined &&
        adversarial !== undefined &&
        said(first, adversarial.agentId).some((message) => message.startsWith("assistant:"))
      );
    });
    const adversarial = (await adversarialOf(first)) as PipelineTurn;
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000 });
    const stageJob = () =>
      second.services.jobs.list({
        kind: "pipelines.stage",
        key: workspaceId,
        states: ["running", "waiting"],
      })[0] as JobView;
    await until(() => stageJob().state === "waiting" && stageJob().error !== null);
    await json(await second.request("POST", `/api/pipelines/runs/${run.id}/fresh`));
    await until(async () => (await getRun(second, run.id)).state === "passed");

    expect(kinds(await getRun(second, run.id))).toEqual(["task1", "review1", "review1", "review1"]);
    expect(
      (await chat(second, adversarial.agentId)).filter(
        (message) => message === restarted(adversarial.id),
      ),
    ).toHaveLength(1);
  });

  it("gives a reviewer that Fresh agent starts the diff its round started with", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE],
        reviewer: [{ error: LIMIT }, APPROVE],
        "adversarial-reviewer": [APPROVE],
      }),
    });
    const { workspaceId, agentId, folder } = await workspace(server, "samediff", { git: true });
    userPipeline(server.paths.root, "p", GROUP);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);

    writeFileSync(join(folder, "later.txt"), "written while the group was blocked\n");
    // Committed, so the uncommitted check (card 01M7G34F) lets the run pass, and a new diff would list it.
    execFileSync("git", ["add", "later.txt"], { cwd: folder });
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "later"],
      { cwd: folder },
    );
    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/fresh`));
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const read = async (name: string) =>
      (
        await json<BridgeArtifactFile>(
          await asAgent(
            server,
            agentId,
            workspaceId,
          )("GET", `artifacts/file?scope=workspace&path=pipelines/${run.id}/${name}`),
        )
      ).content;
    const review = await read("review-1.diff");
    expect(review).toBe(await read("adversarial-1.diff"));
    expect(review).not.toContain("later.txt");
  });
});

describe("a stage agent's question to the asking chat (ADR 0179)", () => {
  const ASK = { ask: "Which color?" };
  const APPROVE = { summary: "Good", verdict: "approve" };
  const restartOf = (turnId: string) =>
    `user: pi-spore restarted while you worked. Continue, then call report with this turn.\n\nTurn: ${turnId}`;

  /** The question of the run's latest turn, once it is open. */
  async function openQuestion(server: TestServer, runId: string) {
    let question: PipelineTurn["question"];
    await until(async () => {
      question = (await getRun(server, runId)).turns.at(-1)?.question;
      return question !== undefined;
    });
    return question as NonNullable<PipelineTurn["question"]>;
  }

  const answer = (
    server: TestServer,
    agentId: string,
    workspaceId: string,
    questionId: string,
    text = "Blue",
  ) => asAgent(server, agentId, workspaceId)("POST", "stage-answers", { questionId, answer: text });

  it("holds the run while the question is open, with no reminder, and passes after the answer", async () => {
    const server = await start({ env: scriptEnv({ worker: [ASK, DONE] }) });
    const { workspaceId, agentId } = await workspace(server, "asks");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    const question = await openQuestion(server, run.id);
    const { workerAgentId, turns } = await getRun(server, run.id);
    const turnId = (turns[0] as PipelineTurn).id;
    await until(async () =>
      (await chat(server, workerAgentId as string)).some((line) =>
        line.startsWith("assistant: asked:"),
      ),
    );
    await until(async () =>
      (await chat(server, agentId)).some((line) => line.includes(question.id)),
    );

    const asked = (await chat(server, agentId)).find((line) =>
      line.includes(question.id),
    ) as string;
    for (const part of [
      run.id,
      "implement",
      "Which color?",
      "answer_stage",
      "request_human_input",
    ]) {
      expect(asked).toContain(part);
    }
    expect(await getRun(server, run.id)).toMatchObject({ state: "running" });
    expect(question).toEqual({
      id: question.id,
      question: "Which color?",
      askedAgentId: agentId,
      askedWorkspaceId: workspaceId,
      askedTitle: expect.any(String),
    });

    await json(await answer(server, agentId, workspaceId, question.id));
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const worker = await chat(server, workerAgentId as string);
    expect(worker).not.toContain(reminderOf(turnId));
    const reply = worker.find((line) => line.includes("Answer: Blue")) as string;
    expect(reply).toContain("Question: Which color?");
    expect(reply).toContain("Go on with the turn, then call report with this turn.");
    expect(reply).toContain(`Turn: ${turnId}`);
    expect((await getRun(server, run.id)).turns[0]?.question).toBeUndefined();
  });

  it("refuses an answer from another chat, and a second answer", async () => {
    const server = await start({ env: scriptEnv({ worker: [ASK, DONE] }) });
    const { workspaceId, agentId } = await workspace(server, "refused");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    const question = await openQuestion(server, run.id);
    const { workerAgentId } = await getRun(server, run.id);

    const other = await answer(server, workerAgentId as string, workspaceId, question.id);
    const missing = await answer(server, agentId, workspaceId, "nope");
    await json(await answer(server, agentId, workspaceId, question.id));
    const second = await answer(server, agentId, workspaceId, question.id, "Red");

    expect(other.status).toBe(403);
    expect(await other.json()).toMatchObject({ error: { code: "not_asked" } });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "question_not_found" } });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: { code: "question_answered" } });
  });

  it("refuses an answer after the run stopped", async () => {
    const server = await start({ env: scriptEnv({ worker: [ASK, DONE] }) });
    const { workspaceId, agentId } = await workspace(server, "stopped");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    const question = await openQuestion(server, run.id);
    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/cancel`));

    const late = await answer(server, agentId, workspaceId, question.id);

    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: { code: "turn_closed" } });
  });

  it("sends the question to the active worker chat when the asking chat is closed, and that chat gets the end message", async () => {
    const server = await start({ env: scriptEnv({ worker: [ASK, DONE] }) });
    const { workspaceId, agentId, folder } = await workspace(server, "closed");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    // The worker holds its first turn, so the chat is closed before the question.
    writeFileSync(join(folder, ".fake-pi-hold-turn"), "");
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await json(await server.request("POST", `/api/agents/${agentId}/close`));
    rmSync(join(folder, ".fake-pi-hold-turn"));

    const question = await openQuestion(server, run.id);

    expect(question.askedAgentId).not.toBe(agentId);
    expect((await getRun(server, run.id)).askingAgentId).toBe(question.askedAgentId);
    await json(await answer(server, question.askedAgentId, workspaceId, question.id));
    await until(async () => (await getRun(server, run.id)).state === "passed");
    await until(async () =>
      (await chat(server, question.askedAgentId)).some((line) =>
        line.includes(`Pipeline run ${run.id} on workspace "closed" ended passed.`),
      ),
    );
  });

  it("lets a reviewer ask, and the review goes on after the answer", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ ask: "Is this enough?" }, APPROVE] }),
    });
    const { workspaceId, agentId } = await workspace(server, "reviewer");
    userPipeline(server.paths.root, "p", withReview());
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    const question = await openQuestion(server, run.id);
    expect(question).toMatchObject({ question: "Is this enough?", askedAgentId: agentId });
    expect((await getRun(server, run.id)).turns.at(-1)?.role).toBe("reviewer");
    await json(await answer(server, agentId, workspaceId, question.id, "Yes"));

    await until(async () => (await getRun(server, run.id)).state === "passed");
  });

  it("holds only the member that asked in a parallel review group (ADR 0178)", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE],
        reviewer: [{ ask: "Is this enough?" }, APPROVE],
        "adversarial-reviewer": ["silent", APPROVE],
      }),
    });
    const { workspaceId, agentId } = await workspace(server, "group");
    const adversarialStage = ["[[stage]]", 'name = "adversarial"', 'role = "adversarial-reviewer"'];
    userPipeline(
      server.paths.root,
      "p",
      withReview("", ...adversarialStage, "with_previous = true"),
    );
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    const turnOf = async (stage: string) =>
      (await getRun(server, run.id)).turns.find((turn) => turn.stage === stage);
    const stageJob = () =>
      server.services.jobs.list({
        kind: "pipelines.stage",
        states: ["running", "waiting"],
      })[0] as JobView;

    // The reviewer asked and ended its turn; the adversarial reviewer got its reminder and reported. The step that
    // saw that report also saw the reviewer's ended turn, so only the open question keeps a reminder from it.
    await until(async () => (await turnOf("review"))?.question !== undefined);
    const review = (await turnOf("review")) as PipelineTurn;
    await until(async () =>
      (await chat(server, review.agentId)).some((line) => line.startsWith("assistant: asked:")),
    );
    await until(async () => (await turnOf("adversarial"))?.report !== undefined);
    // A job that is gone means the run ended: the reminder made the reviewer report without its answer.
    await until(
      () =>
        stageJob() === undefined || (stageJob().state === "waiting" && stageJob().step === "await"),
    );
    const adversarial = (await turnOf("adversarial")) as PipelineTurn;
    expect(await chat(server, adversarial.agentId)).toContain(reminderOf(adversarial.id));
    expect((await turnOf("review"))?.report).toBeUndefined();

    const questionId = (review.question as { id: string }).id;
    await json(await answer(server, agentId, workspaceId, questionId, "Yes"));
    await until(async () => (await getRun(server, run.id)).state === "passed");
    expect(await chat(server, review.agentId)).not.toContain(reminderOf(review.id));
  });

  it("refuses a chat that is not a stage agent with 403 not_a_stage", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId, agentId } = await workspace(server, "chatasks");

    const refused = await asAgent(server, agentId, workspaceId)("POST", "stage-questions", {
      question: "Hello?",
    });

    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "not_a_stage" } });
  });

  it("refuses a stage agent whose turn is closed with 409 turn_closed", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId } = await workspace(server, "late");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const refused = await asAgent(
      server,
      (await getRun(server, run.id)).workerAgentId as string,
      workspaceId,
    )("POST", "stage-questions", { question: "Too late?" });

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "turn_closed" } });
  });

  it("keeps the run readable after retention deleted the closed chat that was asked", async () => {
    const DAY = 86_400_000;
    const START = 1_700_000_000_000;
    const home = join(scratch, "home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "settings.json"), JSON.stringify({ retention: { days: 30 } }));
    const env = scriptEnv({ worker: [ASK, DONE] });
    const first = await start({ home, env, startAt: START });
    const { workspaceId, agentId } = await workspace(first, "gonechat");
    userPipeline(home, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(first, workspaceId), 201);
    await openQuestion(first, run.id);
    // The chat is busy with the question message for a moment; it can be closed once it is idle.
    await until(
      async () => (await first.request("POST", `/api/agents/${agentId}/close`)).status === 200,
    );
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, startAt: START + 31 * DAY, firstId: 1_000 });
    await until(async () => (await second.request("GET", `/api/agents/${agentId}`)).status === 404);

    const read = await json<{ run: PipelineRun }>(
      await second.request("GET", `/api/pipelines/runs/${run.id}`),
    );
    const listed = await json<{ runs: PipelineRun[] }>(
      await second.request("GET", `/api/pipelines/workspaces/${workspaceId}/runs`),
    );
    expect(read.run.turns.at(-1)?.question).toMatchObject({
      question: "Which color?",
      askedAgentId: agentId,
      askedTitle: agentId,
    });
    expect(listed.runs).toHaveLength(1);
  });

  it("sends no restart reminder for an open question, and the answer lets the run pass", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({ worker: [ASK, DONE] });
    const first = await start({ home, env });
    const { workspaceId, agentId } = await workspace(first, "restartask");
    userPipeline(home, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(first, workspaceId), 201);
    const question = await openQuestion(first, run.id);
    const { workerAgentId, turns } = await getRun(first, run.id);
    const turnId = (turns[0] as PipelineTurn).id;
    await until(async () =>
      (await chat(first, workerAgentId as string)).some((line) =>
        line.startsWith("assistant: asked:"),
      ),
    );
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000 });
    const stageJob = () =>
      second.services.jobs.list({
        kind: "pipelines.stage",
        states: ["running", "waiting"],
      })[0] as JobView;
    await until(() => stageJob().state === "waiting" && stageJob().step === "await");
    expect(await getRun(second, run.id)).toMatchObject({ state: "running" });
    await json(await answer(second, agentId, workspaceId, question.id));
    await until(async () => (await getRun(second, run.id)).state === "passed");

    const worker = await chat(second, workerAgentId as string);
    expect(worker).not.toContain(restartOf(turnId));
    expect(worker).not.toContain(reminderOf(turnId));
  });
});
