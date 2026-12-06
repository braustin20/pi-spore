import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
    roleDefaults: async () => ({ provider: "fake", modelId: "fake-1", thinking: "high" }),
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
      createUsageModule({
        codexHome: join(scratch, "no-codex"),
        agentDir: join(scratch, "pi-agent"),
      }),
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

let folders = 0;
/** A folder project with one in-place workspace, in a new folder. */
async function workspace() {
  const folder = join(scratch, `ws-${++folders}`);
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

/** A worker chat in a new workspace. */
async function chat() {
  const ws = await workspace();
  const { agent } = await json<{ agent: { id: string } }>(
    await server.request("POST", "/api/agents", { workspaceId: ws.workspaceId }),
    201,
  );
  return { ...ws, agentId: agent.id };
}

/** A worker stage agent in `workspaceId`, on `model` when given. */
function stage(workspaceId: string, model?: string) {
  return server.store.transaction(() =>
    agentsApi.createStage(workspaceId, {
      role: "worker",
      title: "Implement",
      ...(model ? { model } : {}),
    }),
  );
}

/** Delivers a stage message whose call starts at `timestamp`, and waits for its row. */
async function deliver(agentId: string, timestamp: number) {
  const count = rows(agentId).length;
  nextCall({ timestamp });
  agentsApi.deliver(agentId, "go");
  await untilRows(count + 1, agentId);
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

/**
 * Runs one prompt of the chat to its end, with the FAKE_PI_CALL fields given, and waits for its row unless `stored`
 * is false. Rows land in call order, so a later row also means an earlier call was handled.
 */
async function call(agentId: string, fields: Record<string, unknown>, stored = true) {
  // Before the process starts there is no start-up status yet.
  const ended = Math.max(0, runsEnded(agentId));
  const count = rows().length;
  nextCall(fields);
  await prompt(agentId, "hello");
  await until(() => runsEnded(agentId) > ended);
  if (stored) await until(() => rows().length > count);
}

/** The fake's FAKE_PI_CALL file: the next final reply takes these fields. */
const callFile = () => join(scratch, "call.json");
const nextCall = (fields: Record<string, unknown>) =>
  writeFileSync(callFile(), JSON.stringify(fields));

const routingFile = () => join(server.paths.root, "usage", "routing.jsonl");
const routingRecord = (agentId: string, at: number, rung?: number) =>
  `${JSON.stringify({ at, kind: "initial", route: "local", ...(rung === undefined ? {} : { rung }), model: "local/qwen-3", reasons: [], agentId })}\n`;

const errorsLogged = (message: string) =>
  log.error.mock.calls.filter(([logged]) => logged === message).map(([, fields]) => fields);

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
    // A chat on a fixed model reads no routing file: this folder would fail the read and log it.
    mkdirSync(routingFile());
    const usage = { input: 1200, output: 300, cacheRead: 800, cacheWrite: 100, reasoning: 40 };
    nextCall({
      timestamp: T,
      durationMs: 10_000.5,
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
      ended_at: T + 10_000.5,
      duration_ms: 10_000.5,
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
    expect(row?.decode_tps).toBeCloseTo(300 / ((T + 10_000.5 - first) / 1000), 9);
    // A worker chat is not a pipeline stage, so its row names no run and its runs are not read.
    expect(pipelines.runsOfCalls).toEqual([]);
    expect(errorsLogged("A model call field was not filled")).toEqual([]);
  });

  it("names the turn and rung of a stage call, and the error of a refused one", async () => {
    // A refused reply stores its error, cut to 200 code points: the emoji stays whole.
    const long = `${"e".repeat(199)}😀tail`;
    const script = join(scratch, "script.json");
    writeFileSync(script, JSON.stringify({ worker: ["silent", { error: long }] }));
    await setup({ FAKE_PI_CALL: callFile(), FAKE_PI_SCRIPT: script });
    const { workspaceId } = await workspace();
    const T = START + 100_000;
    const agent = stage(workspaceId, "spore/auto");
    const turn = (id: string, createdAt: number, kind: "task" | "fix") => ({
      id,
      stage: "implement",
      kind,
      agentId: agent.id,
      createdAt,
    });
    pipelines.setRuns(workspaceId, [
      { id: "run-1", turns: [turn("t-old", T - 5000, "task"), turn("t-late", T + 5000, "fix")] },
    ]);
    // The newest record at or before the call's start gives its rung.
    writeFileSync(
      routingFile(),
      `${routingRecord(agent.id, T - 1000, 2)}${routingRecord(agent.id, T + 1000, 3)}`,
    );
    await deliver(agent.id, T);
    await deliver(agent.id, T + 1000);

    expect(rows(agent.id)).toMatchObject([
      {
        role: "worker",
        chat_kind: "stage",
        requested_model: "spore/auto",
        rung: 2,
        run_id: "run-1",
        stage: "implement",
        turn_id: "t-old",
        turn_kind: "task",
        stop_reason: "stop",
        error: null,
      },
      {
        requested_model: "spore/auto",
        rung: 3,
        turn_id: "t-old",
        stop_reason: "error",
        error: `${"e".repeat(199)}😀`,
        first_token_at: null,
        prefill_tps: null,
        decode_tps: null,
      },
    ]);
    expect(errorsLogged("A model call field was not filled")).toEqual([]);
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
    await call(agentId, { timestamp: START + 10 });
    // The row of the third call means the second, same message was handled.
    await call(agentId, { timestamp: START + 10 }, false);
    await call(agentId, { timestamp: START + 30 });

    expect(rows().map((row) => row.started_at)).toEqual([START + 10, START + 30]);
    expect(errorsLogged("A model call was not stored")).toEqual([]);
  });

  it("stores a call with null fields when its lookups fail, and the chat goes on after a refused write", async () => {
    const lookupMarker = "LOOKUP-MARKER-7e21";
    const insertMarker = "INSERT-MARKER-0c3f";
    await setup({ FAKE_PI_CALL: callFile() });
    const { workspaceId } = await workspace();
    // The routing path is a FIFO with no writer, so only the regular-file check keeps its read from waiting
    // forever; `runsOf` throws.
    execFileSync("mkfifo", [routingFile()]);
    pipelines.setRuns(workspaceId, new Error(`runs failed ${lookupMarker}`));
    server.store.run(
      `CREATE TRIGGER usage_model_calls_fail BEFORE INSERT ON usage_model_calls WHEN NEW.model = 'boom'
       BEGIN SELECT RAISE(ABORT, 'refused ${insertMarker}'); END`,
    );
    const agent = stage(workspaceId, "spore/auto");
    // A refused write must not stop the writes after it.
    nextCall({ timestamp: START, model: "boom" });
    agentsApi.deliver(agent.id, "go");
    await until(() => errorsLogged("A model call was not stored").length === 1);
    nextCall({ timestamp: START + 1000 });
    agentsApi.deliver(agent.id, "retry");
    await untilRows(1, agent.id);
    await until(() => runsEnded(agent.id) === 2);

    expect(rows(agent.id)[0]).toMatchObject({
      agent_id: agent.id,
      requested_model: "spore/auto",
      rung: null,
      run_id: null,
      stage: null,
      turn_id: null,
      stop_reason: "stop",
    });
    expect(errorsLogged("A model call was not stored")).toEqual([
      { agent: agent.id, error: "Error" },
    ]);
    // Both lookups fail on each call, and only the error's name is logged.
    expect(errorsLogged("A model call field was not filled")).toEqual([
      { agent: agent.id, field: "rung", error: "Error" },
      { agent: agent.id, field: "turn", error: "Error" },
      { agent: agent.id, field: "rung", error: "Error" },
      { agent: agent.id, field: "turn", error: "Error" },
    ]);
    const logged = JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls]);
    expect(logged).not.toContain(lookupMarker);
    expect(logged).not.toContain(insertMarker);
    expect(agentsApi.get(agent.id).status).toBe("idle");
  });

  it("publishes each stored reply's stats, and a new subscriber's snapshot has them", async () => {
    await setup({ FAKE_PI_CALL: callFile() });
    const { agentId, folder } = await chat();
    const topic = `usage:calls:${agentId}`;
    const usage = { input: 1200, output: 300, cacheRead: 800, cacheWrite: 100, reasoning: 40 };
    nextCall({
      timestamp: START + 1000,
      durationMs: 10_000.5,
      provider: "local",
      model: "qwen-3",
      usage,
    });
    // The gate holds before the first delta, so the first token comes after the clock moves.
    const gate = join(folder, ".fake-pi-hold-delta");
    writeFileSync(gate, "");
    await prompt(agentId, "hello");
    server.advance(2000);
    rmSync(gate);
    const [row] = await untilRows(1, agentId);

    const expected = {
      startedAt: START + 1000,
      provider: "local",
      model: "qwen-3",
      firstTokenAt: row?.first_token_at,
      durationMs: 10_000.5,
      input: 1200,
      cacheRead: 800,
      cacheWrite: 100,
      output: 300,
      reasoning: 40,
      prefillTps: row?.prefill_tps,
      decodeTps: row?.decode_tps,
      stopReason: "stop",
      backfilled: false,
    };
    expect(server.events.eventsOf(topic)).toEqual([{ type: "call", call: expected }]);
    expect(await server.events.snapshot(topic)).toEqual([
      { type: "snapshot", show: true, calls: [expected] },
    ]);
  });

  it("reads a stored count past 2^53 into the snapshot instead of failing it", async () => {
    await setup({ FAKE_PI_CALL: callFile() });
    const { agentId } = await chat();
    await call(agentId, { timestamp: START + 10 });
    await call(agentId, { timestamp: START + 20 });
    server.store.run(
      "UPDATE usage_model_calls SET input = ? WHERE started_at = ?",
      2 ** 53,
      START + 10,
    );

    expect(await server.events.snapshot(`usage:calls:${agentId}`)).toEqual([
      {
        type: "snapshot",
        show: true,
        calls: [
          expect.objectContaining({ startedAt: START + 10, input: 2 ** 53 }),
          expect.objectContaining({ startedAt: START + 20 }),
        ],
      },
    ]);
  });

  it("leaves a call whose duration overflows out of the stats, and still sends the others", async () => {
    await setup({ FAKE_PI_CALL: callFile() });
    const { agentId } = await chat();
    const topic = `usage:calls:${agentId}`;
    await call(agentId, { timestamp: START + 10 });
    await call(agentId, { timestamp: 1e308, durationMs: 1e308 });
    await call(agentId, { timestamp: START + 30 });

    const startsOf = (calls: { startedAt: number }[]) => calls.map((stats) => stats.startedAt);
    const live = server.events.eventsOf(topic) as { call: { startedAt: number } }[];
    expect(startsOf(live.map((event) => event.call))).toEqual([START + 10, START + 30]);
    const [snapshot] = (await server.events.snapshot(topic)) as {
      calls: { startedAt: number }[];
    }[];
    expect(startsOf(snapshot?.calls ?? [])).toEqual([START + 10, START + 30]);
  });

  it("answers the stats snapshot with no calls when the reply stats setting is off", async () => {
    await setup({ FAKE_PI_CALL: callFile() });
    writeFileSync(
      join(server.paths.root, "settings.json"),
      JSON.stringify({ usage: { replyStats: false } }),
    );
    const { agentId } = await chat();
    await call(agentId, { timestamp: START + 10 });

    expect(await server.events.snapshot(`usage:calls:${agentId}`)).toEqual([
      { type: "snapshot", show: false, calls: [] },
    ]);
  });
});

describe("speeds", () => {
  it("gives the duration and both speeds, and no speeds without a first token", () => {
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
    expect(
      speeds({ startedAt: 1000, endedAt: 4000, input: 10, cacheWrite: 0, output: 10 }),
    ).toEqual({ durationMs: 3000, prefillTps: null, decodeTps: null });
  });
});
