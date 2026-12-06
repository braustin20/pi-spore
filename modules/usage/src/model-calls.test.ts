import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AgentEvent,
  type Agents,
  AgentsKey,
  createAgentsModule,
} from "@pi-spore/mod-agents/server";
import { attentionModule } from "@pi-spore/mod-attention/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import type { ServerModule } from "@pi-spore/module-api";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakePipelines } from "./fake-pipelines.js";
import { speeds } from "./model-calls.js";
import { createUsageModule } from "./server.js";

const START = 1_800_000_000_000;
const FAKE_PI = fileURLToPath(new URL("../../agents/test-fixtures/fake-pi.mjs", import.meta.url));
let server: TestServer;
let agents: ReturnType<typeof createAgentsModule>;
let pipelines: ReturnType<typeof fakePipelines>;
let scratch: string;
let agentsApi: Agents;
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

const apiModule: ServerModule = {
  id: "other",
  requires: ["agents"],
  core: false,
  setup(host) {
    agentsApi = host.use(AgentsKey);
  },
};

async function setup(env: Record<string, string> = {}) {
  agents = createAgentsModule({
    pi: { command: process.execPath, args: [FAKE_PI] },
    resourceArgs: async () => ["--no-extensions"],
    roleDefaults: async () => ({ provider: "fake", modelId: "fake-1" }),
    baseEnv: { PATH: process.env.PATH, ...env },
    idleStopMs: 60_000,
    startTimeoutMs: 5_000,
  });
  pipelines = fakePipelines();
  server = await createTestServer(
    [
      pipelines.module,
      projectsModule,
      vcsGitModule,
      vcsFolderModule,
      workspacesModule,
      agents,
      attentionModule,
      createUsageModule({ agentDir: join(scratch, "pi-agent") }),
      apiModule,
    ],
    { startAt: START, log },
  );
}

async function json<T = Record<string, unknown>>(response: Response, status = 200): Promise<T> {
  const body = (await response.json()) as T;
  if (response.status !== status)
    throw new Error(`Expected ${status}, got ${response.status}: ${JSON.stringify(body)}`);
  return body;
}

/** A folder project with one in-place workspace. */
async function workspace(name = "notes") {
  const folder = join(scratch, name);
  mkdirSync(folder, { recursive: true });
  const { project } = await json<{ project: { id: string } }>(
    await server.request("POST", "/api/projects", { path: folder }),
    201,
  );
  const { workspace } = await json<{ workspace: { id: string } }>(
    await server.request("POST", "/api/workspaces", {
      projectId: project.id,
      name: "Chat",
      isolation: "in-place",
    }),
    201,
  );
  return { workspaceId: workspace.id, projectId: project.id, folder };
}

/** A worker chat in a new workspace, on `model` when given. */
async function chat(model?: string) {
  const ws = await workspace();
  const { agent } = await json<{ agent: { id: string } }>(
    await server.request("POST", "/api/agents", {
      workspaceId: ws.workspaceId,
      ...(model ? { model } : {}),
    }),
    201,
  );
  return { ...ws, agentId: agent.id };
}

/** A worker stage agent with `messages` delivered to it. */
function stage(workspaceId: string, ...messages: string[]) {
  return server.store.transaction(() => {
    const agent = agentsApi.createStage(workspaceId, { role: "worker", title: "Implement" });
    for (const message of messages) agentsApi.deliver(agent.id, message);
    return agent;
  });
}

async function until(check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const prompt = async (agentId: string, message: string) =>
  json(await server.request("POST", `/api/agents/${agentId}/prompt`, { message }));

/** Idle statuses after the start-up one: each is the end of a run. */
const runsEnded = (agentId: string) =>
  (server.events.eventsOf(`agent:${agentId}`) as AgentEvent[]).filter(
    (event) => event.type === "status" && event.status === "idle",
  ).length - 1;

type Row = Record<string, unknown>;
const rows = (agentId?: string): Row[] =>
  agentId === undefined
    ? server.store.all<Row>("SELECT * FROM usage_model_calls ORDER BY started_at")
    : server.store.all<Row>(
        "SELECT * FROM usage_model_calls WHERE agent_id = ? ORDER BY started_at",
        agentId,
      );

const untilRows = async (count: number, agentId?: string) => {
  await until(() => rows(agentId).length >= count);
  return rows(agentId);
};

/** The fake's FAKE_PI_CALL file: the next final reply takes these fields. */
const callFile = () => join(scratch, "call.json");
const nextCall = (fields: Record<string, unknown>) =>
  writeFileSync(callFile(), JSON.stringify(fields));

const routingRecord = (agentId: string, at: number, rung: number) =>
  `${JSON.stringify({ at, kind: "initial", route: "local", rung, model: "local/qwen-3", reasons: [], agentId })}\n`;

describe("usage_model_calls", () => {
  beforeEach(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-usage-calls-")));
    log.info.mockClear();
    log.warn.mockClear();
    log.error.mockClear();
  });
  afterEach(async () => {
    await agents?.manager().stopAll();
    server?.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  it("stores a streamed reply with its tokens, times, speeds, model, and chat", async () => {
    await setup({ FAKE_PI_CALL: callFile() });
    const { agentId, workspaceId, projectId, folder } = await chat();
    const T = START + 1000;
    const usage = { input: 1200, output: 300, cacheRead: 800, cacheWrite: 100, reasoning: 40 };
    nextCall({
      timestamp: T,
      durationMs: 10_000,
      thinkingLevel: "xhigh",
      provider: "local",
      model: "qwen-3",
      usage,
    });
    // The gate holds before the first delta, so the first token comes after the clock moves.
    const gate = join(folder, ".fake-pi-hold-delta");
    writeFileSync(gate, "");
    await prompt(agentId, "hello");
    server.advance(2000);
    const afterAdvance = server.services.now();
    rmSync(gate);
    const [row] = await untilRows(1);

    const first = row?.first_token_at as number;
    expect(first).toBeGreaterThanOrEqual(afterAdvance);
    expect(first).toBeLessThan(afterAdvance + 100);
    const session = agentsApi.sessionRoles(workspaceId)[0]?.sessionFile;
    expect(session).toBeDefined();
    expect(row).toMatchObject({
      agent_id: agentId,
      workspace_id: workspaceId,
      project_id: projectId,
      session_file: session,
      role: "orchestrator",
      chat_kind: "worker",
      run_id: null,
      stage: null,
      turn_id: null,
      turn_kind: null,
      provider: "local",
      model: "qwen-3",
      requested_model: "fake/fake-1",
      rung: null,
      thinking_level: "xhigh",
      started_at: T,
      ended_at: T + 10_000,
      duration_ms: 10_000,
      input: 1200,
      cache_read: 800,
      cache_write: 100,
      output: 300,
      reasoning: 40,
      stop_reason: "stop",
      error: null,
      local: 0,
      backfilled: 0,
    });
    expect(row?.prefill_tps).toBeCloseTo((1200 + 100) / ((first - T) / 1000), 9);
    expect(row?.decode_tps).toBeCloseTo(300 / ((T + 10_000 - first) / 1000), 9);
  });

  it("stores a refused reply with its error cut to 200 characters and no speeds", async () => {
    const script = join(scratch, "script.json");
    const long = `${"e".repeat(199)}XYZ`;
    writeFileSync(
      script,
      JSON.stringify({ worker: [{ error: "usage limit reached" }, { error: long }] }),
    );
    await setup({ FAKE_PI_SCRIPT: script });
    const { workspaceId } = await workspace();
    const agent = stage(workspaceId, "go", "retry");
    const [refused, cut] = await untilRows(2, agent.id);

    expect(refused).toMatchObject({
      role: "worker",
      chat_kind: "stage",
      stop_reason: "error",
      error: "usage limit reached",
      first_token_at: null,
      prefill_tps: null,
      decode_tps: null,
    });
    expect(cut?.error).toBe(`${"e".repeat(199)}X`);
  });

  it("links a stage call to its agent's newest turn created at or before its start", async () => {
    await setup({ FAKE_PI_CALL: callFile() });
    const { workspaceId } = await workspace();
    const T = START + 100_000;
    nextCall({ timestamp: T + 500 });
    // The agent id is known only after it is created, so the runs are set before its first delivery runs.
    const agent = server.store.transaction(() =>
      agentsApi.createStage(workspaceId, { role: "worker", title: "Implement" }),
    );
    const turn = (id: string, agentId: string, createdAt: number, kind: "task" | "fix") => ({
      id,
      stage: "implement",
      kind,
      agentId,
      createdAt,
    });
    pipelines.setRuns(workspaceId, [
      { id: "run-old", turns: [turn("t-old", agent.id, T - 5000, "task")] },
      {
        id: "run-new",
        turns: [
          turn("t-mid", agent.id, T, "task"),
          turn("t-other", "another-agent", T + 100, "task"),
          turn("t-late", agent.id, T + 1000, "fix"),
        ],
      },
    ]);
    agentsApi.deliver(agent.id, "go");
    await untilRows(1, agent.id);
    nextCall({ timestamp: T + 2000 });
    agentsApi.deliver(agent.id, "again");
    const [first, second] = await untilRows(2, agent.id);

    expect(first).toMatchObject({
      run_id: "run-new",
      stage: "implement",
      turn_id: "t-mid",
      turn_kind: "task",
    });
    expect(second).toMatchObject({
      run_id: "run-new",
      stage: "implement",
      turn_id: "t-late",
      turn_kind: "fix",
    });
    expect(pipelines.runsOfCalls).toEqual([workspaceId, workspaceId]);
  });

  it("leaves a worker chat's run fields null and does not read its workspace's runs", async () => {
    await setup();
    const { agentId, workspaceId } = await chat();
    pipelines.setRuns(workspaceId, [
      {
        id: "run",
        turns: [{ id: "t", stage: "s", kind: "task", agentId, createdAt: 0 }],
      },
    ]);
    await prompt(agentId, "hello");
    const [row] = await untilRows(1);

    expect(row).toMatchObject({ run_id: null, stage: null, turn_id: null, turn_kind: null });
    expect(pipelines.runsOfCalls).toEqual([]);
  });

  it("takes a spore/auto call's rung from the agent's newest routing record at or before its start", async () => {
    await setup({ FAKE_PI_CALL: callFile() });
    const { agentId } = await chat("spore/auto");
    const T = START + 50_000;
    const file = join(server.paths.root, "usage", "routing.jsonl");
    mkdirSync(join(server.paths.root, "usage"), { recursive: true });
    writeFileSync(
      file,
      routingRecord(agentId, T - 2000, 1) +
        routingRecord(agentId, T + 5000, 1) +
        routingRecord(agentId, T - 1000, 2) +
        routingRecord("another-agent", T - 500, 3),
    );
    nextCall({ timestamp: T });
    await prompt(agentId, "one");
    await untilRows(1);
    // A newer record makes the file longer, so the next call reads it.
    appendFileSync(file, routingRecord(agentId, T + 2000, 3));
    nextCall({ timestamp: T + 3000 });
    await prompt(agentId, "two");
    const [first, second] = await untilRows(2);

    expect(first).toMatchObject({ requested_model: "spore/auto", rung: 2 });
    expect(second).toMatchObject({ requested_model: "spore/auto", rung: 3 });
  });

  it("marks a call local when settings tiers map its model to local", async () => {
    await setup({ FAKE_PI_CALL: callFile() });
    writeFileSync(
      join(server.paths.root, "settings.json"),
      JSON.stringify({ tiers: { "local/qwen-3": "local" } }),
    );
    const { agentId } = await chat();
    nextCall({ timestamp: START + 10, provider: "local", model: "qwen-3" });
    await prompt(agentId, "one");
    await untilRows(1);
    nextCall({ timestamp: START + 20, provider: "cloud", model: "big" });
    await prompt(agentId, "two");
    const stored = await untilRows(2);

    expect(stored.map((row) => [row.model, row.local])).toEqual([
      ["qwen-3", 1],
      ["big", 0],
    ]);
  });

  it("stores calls as not local when the settings file is bad, and logs that once", async () => {
    await setup({ FAKE_PI_CALL: callFile() });
    const { agentId } = await chat();
    writeFileSync(join(server.paths.root, "settings.json"), "{ not json");
    nextCall({ timestamp: START + 10 });
    await prompt(agentId, "one");
    await untilRows(1);
    nextCall({ timestamp: START + 20 });
    await prompt(agentId, "two");
    const stored = await untilRows(2);

    expect(stored.map((row) => row.local)).toEqual([0, 0]);
    const warned = log.warn.mock.calls.filter(([message]) =>
      String(message).startsWith("Model calls are stored as not local"),
    );
    expect(warned).toHaveLength(1);
    expect(log.error).not.toHaveBeenCalledWith("A model call was not stored", expect.anything());
  });

  it("stores no prompt, thinking, or tool text", async () => {
    const marker = "PROMPT-MARKER-91be";
    const thinking = "THINKING-MARKER-c40d";
    await setup({ FAKE_PI_CALL: callFile() });
    nextCall({ thinking: `I think ${thinking}` });
    const { agentId } = await chat();
    await prompt(agentId, `bash:echo ${marker}`);
    await until(() => rows().length === 1);
    await prompt(agentId, "bash-done");
    const stored = await untilRows(2);

    expect(stored.map((row) => row.stop_reason)).toEqual(["toolUse", "stop"]);
    const text = JSON.stringify([
      stored,
      log.info.mock.calls,
      log.warn.mock.calls,
      log.error.mock.calls,
    ]);
    expect(text).not.toContain(marker);
    expect(text).not.toContain(thinking);
  });

  it("stores the same message once", async () => {
    await setup({ FAKE_PI_CALL: callFile() });
    const { agentId } = await chat();
    nextCall({ timestamp: START + 10 });
    await prompt(agentId, "one");
    await untilRows(1);
    await prompt(agentId, "two");
    await until(() => runsEnded(agentId) === 2);
    // Rows land in call order, so the row of the third call means the second was handled.
    nextCall({ timestamp: START + 30 });
    await prompt(agentId, "three");
    await untilRows(2);

    expect(rows().map((row) => row.started_at)).toEqual([START + 10, START + 30]);
    expect(log.error).not.toHaveBeenCalledWith("A model call was not stored", expect.anything());
  });
});

describe("speeds", () => {
  it("gives the duration and the prefill and decode speeds", () => {
    expect(
      speeds({
        startedAt: 1000,
        firstTokenAt: 3000,
        endedAt: 7000,
        input: 900,
        cacheWrite: 100,
        output: 200,
      }),
    ).toEqual({ durationMs: 6000, prefillTps: 500, decodeTps: 50 });
  });

  it("gives no speeds without a first token", () => {
    expect(
      speeds({ startedAt: 1000, endedAt: 4000, input: 10, cacheWrite: 0, output: 10 }),
    ).toEqual({ durationMs: 3000, prefillTps: null, decodeTps: null });
  });

  it("gives no speed over an empty or negative span, and no negative duration", () => {
    expect(
      speeds({
        startedAt: 1000,
        firstTokenAt: 1000,
        endedAt: 1000,
        input: 10,
        cacheWrite: 0,
        output: 10,
      }),
    ).toEqual({ durationMs: 0, prefillTps: null, decodeTps: null });
    expect(
      speeds({
        startedAt: 2000,
        firstTokenAt: 1500,
        endedAt: 1000,
        input: 10,
        cacheWrite: 0,
        output: 10,
      }),
    ).toEqual({ durationMs: 0, prefillTps: null, decodeTps: null });
  });
});
