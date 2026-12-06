import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
import { type Workspaces, WorkspacesKey, workspacesModule } from "@pi-spore/mod-workspaces/server";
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
let workspacesApi: Workspaces;
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

/** True when the usage module's model-call code is on the stack, so a fake touches only its calls. */
const fromModelCalls = () => new Error().stack?.includes("/usage/src/model-calls.ts") === true;

/**
 * Counts the usage module's settings reads, and holds the next one while `hold` is set, so a test can keep one write
 * waiting. Other modules' reads go straight through.
 */
const settingsGate = vi.hoisted(() => ({
  calls: 0,
  hold: undefined as Promise<void> | undefined,
  release: () => {},
}));
vi.mock("@pi-spore/router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@pi-spore/router")>();
  return {
    ...actual,
    loadSettings: async (home: string) => {
      if (fromModelCalls()) {
        settingsGate.calls++;
        const hold = settingsGate.hold;
        settingsGate.hold = undefined;
        if (hold) await hold;
      }
      return actual.loadSettings(home);
    },
  };
});

const apiModule: ServerModule = {
  id: "other",
  requires: ["agents", "workspaces"],
  core: false,
  setup(host) {
    agentsApi = host.use(AgentsKey);
    workspacesApi = host.use(WorkspacesKey);
  },
};

async function setup(
  env: Record<string, string> = {},
  roleDefaults: { provider?: string; modelId?: string } = { provider: "fake", modelId: "fake-1" },
) {
  agents = createAgentsModule({
    pi: { command: process.execPath, args: [FAKE_PI] },
    resourceArgs: async () => ["--no-extensions"],
    roleDefaults: async () => roleDefaults,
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

/** A worker stage agent, on `model` when given, with `messages` delivered to it. */
function stage(workspaceId: string, options: { model?: string; messages?: string[] } = {}) {
  return server.store.transaction(() => {
    const agent = agentsApi.createStage(workspaceId, {
      role: "worker",
      title: "Implement",
      ...(options.model ? { model: options.model } : {}),
    });
    for (const message of options.messages ?? []) agentsApi.deliver(agent.id, message);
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

/**
 * Runs one prompt of the chat to its end, with the FAKE_PI_CALL fields given, and waits for its row unless `stored` is
 * false. Rows land in call order, so a later row also means this call was handled.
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
    settingsGate.calls = 0;
    settingsGate.hold = undefined;
  });
  afterEach(async () => {
    // A write still held must not outlive its test.
    settingsGate.release();
    vi.restoreAllMocks();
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
    expect(errorsLogged("A model call field was not filled")).toEqual([]);
  });

  it("stores null for an unknown requested model and thinking level", async () => {
    await setup({ FAKE_PI_STATE_MODEL: "none" }, {});
    const { agentId } = await chat();
    await prompt(agentId, "hello");
    const [row] = await untilRows(1);

    expect(row).toMatchObject({ requested_model: null, thinking_level: null, rung: null });
  });

  it("stores a refused reply with its error cut to 200 characters and no speeds", async () => {
    const script = join(scratch, "script.json");
    // The cut counts characters, so it keeps the emoji whole: no half of a surrogate pair.
    writeFileSync(
      script,
      JSON.stringify({
        worker: [
          { error: "usage limit reached" },
          { error: `${"e".repeat(199)}XYZ` },
          { error: `${"e".repeat(199)}😀tail` },
        ],
      }),
    );
    await setup({ FAKE_PI_SCRIPT: script });
    const { workspaceId } = await workspace();
    const agent = stage(workspaceId, { messages: ["go", "retry", "again"] });
    const [refused, cut, emoji] = await untilRows(3, agent.id);

    expect(refused).toMatchObject({
      role: "worker",
      chat_kind: "stage",
      stop_reason: "error",
      error: "usage limit reached",
      first_token_at: null,
      prefill_tps: null,
      decode_tps: null,
      // The workspace has no runs, so the stage call names none.
      run_id: null,
      stage: null,
      turn_id: null,
      turn_kind: null,
    });
    expect(cut?.error).toBe(`${"e".repeat(199)}X`);
    expect(emoji?.error).toBe(`${"e".repeat(199)}😀`);
  });

  it("links a stage call to its agent's newest turn created at or before its start", async () => {
    await setup({ FAKE_PI_CALL: callFile() });
    const { workspaceId } = await workspace();
    const T = START + 100_000;
    // The agent id is known only after it is created, so the runs are set before its first delivery.
    const agent = stage(workspaceId);
    const turn = (id: string, agentId: string, createdAt: number, kind: "task" | "fix") => ({
      id,
      stage: "implement",
      kind,
      agentId,
      createdAt,
    });
    pipelines.setRuns(workspaceId, [
      {
        id: "run-new",
        turns: [
          turn("t-mid", agent.id, T, "task"),
          turn("t-other", "another-agent", T + 100, "task"),
          turn("t-late", agent.id, T + 1000, "fix"),
        ],
      },
      // An older run, listed after the newer one, as `runsOf` lists newest first.
      { id: "run-old", turns: [turn("t-old", agent.id, T - 5000, "task")] },
    ]);
    // At its turn's creation time, after the newest turn, before any turn, and in the older run's time.
    for (const [index, startedAt] of [T, T + 2000, T - 6000, T - 3000].entries()) {
      nextCall({ timestamp: startedAt });
      agentsApi.deliver(agent.id, "go");
      await untilRows(index + 1, agent.id);
    }
    const [before, inOldRun, atTurn, after] = rows(agent.id);

    expect(before).toMatchObject({ run_id: null, stage: null, turn_id: null, turn_kind: null });
    expect(inOldRun).toMatchObject({ run_id: "run-old", turn_id: "t-old", turn_kind: "task" });
    expect(atTurn).toMatchObject({
      run_id: "run-new",
      stage: "implement",
      turn_id: "t-mid",
      turn_kind: "task",
    });
    expect(after).toMatchObject({
      run_id: "run-new",
      stage: "implement",
      turn_id: "t-late",
      turn_kind: "fix",
    });
    expect(pipelines.runsOfCalls).toEqual([workspaceId, workspaceId, workspaceId, workspaceId]);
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

  it("takes a spore/auto call's rung from the newest record at or before its start, read again when the file's size changes", async () => {
    await setup({ FAKE_PI_CALL: callFile() });
    const { agentId } = await chat("spore/auto");
    const T = START + 50_000;
    // An older record after a newer one, a future one, another agent's newer one, and a line that does not parse.
    writeFileSync(
      routingFile(),
      `${routingRecord(agentId, T - 1000, 2)}${routingRecord(agentId, T - 2000, 1)}${routingRecord(agentId, T + 5000, 1)}${routingRecord("another-agent", T - 500, 3)}{broken\n`,
    );
    await call(agentId, { timestamp: T });
    // A record at the call's start counts. It makes the file longer, so the call reads it.
    appendFileSync(routingFile(), routingRecord(agentId, T + 3000, 3));
    await call(agentId, { timestamp: T + 3000 });
    // The same size: the records read before stay.
    const text = readFileSync(routingFile(), "utf8");
    writeFileSync(routingFile(), text.replace(/"rung":3,("model[^\n]*\n)$/, '"rung":1,$1'));
    expect(statSync(routingFile()).size).toBe(Buffer.byteLength(text));
    await call(agentId, { timestamp: T + 4000 });
    // The file is gone.
    rmSync(routingFile());
    await call(agentId, { timestamp: T + 6000 });

    expect(rows().map((row) => [row.requested_model, row.rung])).toEqual([
      ["spore/auto", 2],
      ["spore/auto", 3],
      ["spore/auto", 3],
      ["spore/auto", null],
    ]);
    expect(errorsLogged("A model call field was not filled")).toEqual([]);
  });

  it.each([
    { name: "no routing file", records: undefined },
    {
      name: "only future records and another agent's",
      records: (agentId: string, T: number) =>
        routingRecord(agentId, T + 1, 1) + routingRecord("another-agent", T - 1, 2),
    },
    {
      name: "a newest record without a rung, from before ADR 0141",
      records: (agentId: string, T: number) =>
        routingRecord(agentId, T - 2, 2) + routingRecord(agentId, T - 1),
    },
  ])("stores no rung for a spore/auto call with $name", async ({ records }) => {
    await setup({ FAKE_PI_CALL: callFile() });
    const { agentId } = await chat("spore/auto");
    const T = START + 50_000;
    if (records) writeFileSync(routingFile(), records(agentId, T));
    await call(agentId, { timestamp: T });

    expect(rows()).toMatchObject([{ requested_model: "spore/auto", rung: null }]);
    expect(errorsLogged("A model call field was not filled")).toEqual([]);
  });

  it("marks a call local only when settings tiers map its model to local", async () => {
    await setup({ FAKE_PI_CALL: callFile() });
    writeFileSync(
      join(server.paths.root, "settings.json"),
      JSON.stringify({ tiers: { "local/qwen-3": "local", "local/big": "top" } }),
    );
    const { agentId } = await chat();
    await call(agentId, { timestamp: START + 10, provider: "local", model: "qwen-3" });
    await call(agentId, { timestamp: START + 20, provider: "local", model: "big" });

    expect(rows().map((row) => [row.model, row.local])).toEqual([
      ["qwen-3", 1],
      ["big", 0],
    ]);
  });

  it("stores calls as not local when the settings file is bad, and logs each distinct error once", async () => {
    await setup({ FAKE_PI_CALL: callFile() });
    const { agentId } = await chat();
    const settings = join(server.paths.root, "settings.json");
    const files = ["{ not json", JSON.stringify({ tiers: 5 }), "{ not json"];
    for (const [index, file] of files.entries()) {
      writeFileSync(settings, file);
      await call(agentId, { timestamp: START + index, provider: "local", model: "qwen-3" });
    }

    expect(rows().map((row) => row.local)).toEqual([0, 0, 0]);
    const warned = log.warn.mock.calls.filter(([message]) =>
      String(message).startsWith("Model calls are stored as not local"),
    );
    expect(warned).toHaveLength(2);
    expect(errorsLogged("A model call was not stored")).toEqual([]);
  });

  it("stores a call with null fields when its lookups fail, logs only their names, and the chat goes on", async () => {
    const marker = "LOOKUP-MARKER-7e21";
    await setup();
    const { workspaceId, projectId } = await workspace();
    // A directory in place of the routing file fails its read; `runsOf` throws.
    mkdirSync(routingFile());
    const agent = stage(workspaceId, { model: "spore/auto" });
    pipelines.setRuns(workspaceId, new Error(`runs failed ${marker}`));
    agentsApi.deliver(agent.id, "go");
    const [row] = await untilRows(1);
    await until(() => runsEnded(agent.id) === 1);

    expect(row).toMatchObject({
      agent_id: agent.id,
      project_id: projectId,
      requested_model: "spore/auto",
      rung: null,
      run_id: null,
      stage: null,
      turn_id: null,
      turn_kind: null,
      stop_reason: "stop",
    });
    expect(errorsLogged("A model call field was not filled")).toEqual([
      { agent: agent.id, field: "rung", error: "Error" },
      { agent: agent.id, field: "turn", error: "Error" },
    ]);
    expect(JSON.stringify(log.error.mock.calls)).not.toContain(marker);
    expect(agentsApi.get(agent.id).status).toBe("idle");
  });

  it("stores a null project when the workspace is gone at write time", async () => {
    await setup();
    const { agentId, workspaceId, folder } = await chat();
    const gate = join(folder, ".fake-pi-hold-end");
    writeFileSync(gate, "");
    await prompt(agentId, "hello");
    server.store.run("DELETE FROM workspaces_workspaces WHERE id = ?", workspaceId);
    rmSync(gate);
    const [row] = await untilRows(1);

    expect(row).toMatchObject({ agent_id: agentId, workspace_id: workspaceId, project_id: null });
    expect(errorsLogged("A model call field was not filled")).toEqual([]);
  });

  it("logs a failed write with the agent and the error's name only, and stores the next call", async () => {
    const marker = "INSERT-MARKER-0c3f";
    await setup({ FAKE_PI_CALL: callFile() });
    server.store.run(
      `CREATE TRIGGER usage_model_calls_fail BEFORE INSERT ON usage_model_calls WHEN NEW.model = 'boom'
       BEGIN SELECT RAISE(ABORT, 'refused ${marker}'); END`,
    );
    const { agentId } = await chat();
    await call(agentId, { timestamp: START + 10, model: "boom" }, false);
    await call(agentId, { timestamp: START + 20 });

    expect(rows().map((row) => row.started_at)).toEqual([START + 20]);
    const failed = errorsLogged("A model call was not stored");
    expect(failed).toHaveLength(1);
    expect(Object.keys(failed[0] ?? {})).toEqual(["agent", "error"]);
    expect(failed[0]?.agent).toBe(agentId);
    expect(typeof failed[0]?.error).toBe("string");
    expect(JSON.stringify(log.error.mock.calls)).not.toContain(marker);
    expect(agentsApi.get(agentId).status).toBe("idle");
  });

  it("stores a null project when the workspace lookup fails, logs only its name, and stores the call", async () => {
    const marker = "WORKSPACE-MARKER-5b8e";
    await setup();
    const { agentId, workspaceId } = await chat();
    const get = workspacesApi.get.bind(workspacesApi);
    vi.spyOn(workspacesApi, "get").mockImplementation((id) => {
      if (fromModelCalls()) throw new Error(`database said ${marker}`);
      return get(id);
    });
    await prompt(agentId, "hello");
    const [row] = await untilRows(1);
    await until(() => runsEnded(agentId) === 1);

    expect(row).toMatchObject({ agent_id: agentId, workspace_id: workspaceId, project_id: null });
    expect(errorsLogged("A model call field was not filled")).toEqual([
      { agent: agentId, field: "project", error: "Error" },
    ]);
    expect(JSON.stringify(log.error.mock.calls)).not.toContain(marker);
    expect(agentsApi.get(agentId).status).toBe("idle");
  });

  it.each([
    { name: "a FIFO", make: (path: string) => execFileSync("mkfifo", [path]) },
    // stat fails with ENOTDIR, not ENOENT.
    {
      name: "under a file in place of the usage folder",
      make: (path: string) => {
        const folder = dirname(path);
        rmSync(folder, { recursive: true });
        writeFileSync(folder, "");
      },
    },
  ])("stores no rung and keeps storing calls when the routing file is $name", async ({ make }) => {
    await setup();
    const routed = await chat("spore/auto");
    const fixed = await chat();
    const path = routingFile();
    make(path);
    try {
      await prompt(routed.agentId, "first");
      await untilRows(1);
      await prompt(fixed.agentId, "second");
      await untilRows(2);
    } finally {
      // Lets a read that waits on the FIFO end, so no thread stays blocked after a failure.
      try {
        closeSync(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK));
      } catch {}
    }

    expect(rows(routed.agentId)).toMatchObject([{ requested_model: "spore/auto", rung: null }]);
    expect(rows(fixed.agentId)).toHaveLength(1);
    expect(errorsLogged("A model call field was not filled")).toEqual([
      { agent: routed.agentId, field: "rung", error: "Error" },
    ]);
  });

  it("stores rows in call order while an earlier write still waits", async () => {
    await setup({ FAKE_PI_CALL: callFile() });
    const first = await chat();
    const second = await chat();
    settingsGate.hold = new Promise((resolve) => {
      settingsGate.release = () => resolve();
    });
    await call(first.agentId, { timestamp: START + 10 }, false);
    expect(settingsGate.calls).toBe(1);
    await call(second.agentId, { timestamp: START + 20 }, false);
    // The listener ran at the second call's message_end, before its run ended. A write that did not wait its turn
    // would have read the settings by now.
    expect(settingsGate.calls).toBe(1);
    expect(rows()).toEqual([]);
    settingsGate.release();
    await untilRows(2);

    expect(
      server.store
        .all<{ agent_id: string }>("SELECT agent_id FROM usage_model_calls ORDER BY rowid")
        .map((row) => row.agent_id),
    ).toEqual([first.agentId, second.agentId]);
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
    await call(agentId, { timestamp: START + 10 }, false);
    // The row of the third call means the second was handled.
    await call(agentId, { timestamp: START + 30 });

    expect(rows().map((row) => row.started_at)).toEqual([START + 10, START + 30]);
    expect(errorsLogged("A model call was not stored")).toEqual([]);
  });

  it("stores calls of two sessions with the same start as two rows", async () => {
    await setup({ FAKE_PI_CALL: callFile() });
    const one = await chat();
    const two = await chat();
    await call(one.agentId, { timestamp: START + 10 });
    await call(two.agentId, { timestamp: START + 10 });
    const stored = rows();

    expect(stored.map((row) => row.agent_id).sort()).toEqual([one.agentId, two.agentId].sort());
    expect(new Set(stored.map((row) => row.session_file)).size).toBe(2);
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

  it("gives the speed of the valid span when the other is empty", () => {
    expect(
      speeds({
        startedAt: 1000,
        firstTokenAt: 1000,
        endedAt: 3000,
        input: 10,
        cacheWrite: 0,
        output: 100,
      }),
    ).toEqual({ durationMs: 2000, prefillTps: null, decodeTps: 50 });
    expect(
      speeds({
        startedAt: 1000,
        firstTokenAt: 3000,
        endedAt: 3000,
        input: 90,
        cacheWrite: 10,
        output: 10,
      }),
    ).toEqual({ durationMs: 2000, prefillTps: 50, decodeTps: null });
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
