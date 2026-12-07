import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agents, AgentsKey, type ModelCall } from "@pi-spore/mod-agents/server";
import { type Pipelines, PipelinesKey } from "@pi-spore/mod-pipelines/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { type Workspaces, WorkspacesKey, workspacesModule } from "@pi-spore/mod-workspaces/server";
import type { JobTimer, ServerHost, ServerModule } from "@pi-spore/module-api";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backfillModelCalls } from "./backfill.js";
import { fakeAttention } from "./fake-attention.js";
import { fakePipelines } from "./fake-pipelines.js";
import { DAY_MS } from "./model-calls.js";
import { createUsageModule } from "./server.js";

/** Noon UTC, so the clock's few ticks never cross a day. */
const START = Date.UTC(2026, 5, 15, 12, 0, 0);
const TODAY = Math.floor(START / DAY_MS) * DAY_MS;
/** A start time well inside the default keep window. */
const T = START - 3 * 60 * 60_000;

/**
 * Test hooks. `settingsReads` counts the backfill's settings reads. `holdBackfill` and `holdLive` hold the next
 * settings read of the backfill or of a live write, so a test can stop either half way.
 */
const hooks = vi.hoisted(() => ({
  settingsReads: 0,
  holdBackfill: undefined as Promise<void> | undefined,
  holdLive: undefined as Promise<void> | undefined,
}));
vi.mock("@pi-spore/router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@pi-spore/router")>();
  const from = (file: string) => new Error().stack?.includes(`/usage/src/${file}`) === true;
  return {
    ...actual,
    loadSettings: async (home: string) => {
      const backfill = from("backfill.ts");
      const live = from("model-calls.ts");
      if (backfill) hooks.settingsReads++;
      const hold = backfill ? hooks.holdBackfill : live ? hooks.holdLive : undefined;
      if (backfill) hooks.holdBackfill = undefined;
      if (live) hooks.holdLive = undefined;
      if (hold) await hold;
      return actual.loadSettings(home);
    },
  };
});

/** A promise and the function that settles it. */
function gate(): { promise: Promise<void>; release: () => void } {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

let server: TestServer | undefined;
let home: string;
let timers: { run: () => Promise<void>; ms: number; cancelled: boolean }[];
let pipelines: ReturnType<typeof fakePipelines>;
let roles: Map<string, ReturnType<Agents["sessionRoles"]>>;
let modelCall: ((call: ModelCall) => void) | undefined;
let probe: {
  host: ServerHost;
  deps: { agents: Agents; pipelines: Pipelines; workspaces: Workspaces };
};
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

const store = () => (server as TestServer).store;

const timer: JobTimer = (run, ms) => {
  const entry = { run, ms, cancelled: false };
  timers.push(entry);
  return () => {
    entry.cancelled = true;
  };
};
/** The prune job's timers: the Codex poll's are a minute long. */
const pruneTimers = () => timers.filter((entry) => !entry.cancelled && entry.ms > 60 * 60_000);

async function waitFor(done: () => boolean, what: string) {
  const end = Date.now() + 5_000;
  while (!done()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The agents module's three calls the usage module makes here: session roles, model calls, chat deletes. */
const fakeAgents: ServerModule = {
  id: "agents",
  requires: [],
  core: false,
  setup(host) {
    // SAFETY: the usage module calls only these three methods of the agents interface, and no test of this file
    // deletes a chat.
    host.provide(AgentsKey, {
      sessionRoles: (workspaceId: string) => roles.get(workspaceId) ?? [],
      onModelCall: (listener: (call: ModelCall) => void) => {
        modelCall = listener;
      },
      beforeDeleteChat: () => {},
    } as unknown as Agents);
  },
};

/** Gives the test a host and the interfaces, to call the backfill as the job does. */
const probeModule: ServerModule = {
  id: "probe",
  requires: ["agents", "pipelines", "workspaces"],
  core: false,
  setup(host) {
    probe = {
      host,
      deps: {
        agents: host.use(AgentsKey),
        pipelines: host.use(PipelinesKey),
        workspaces: host.use(WorkspacesKey),
      },
    };
  },
};

interface StartOptions {
  /** A second boot on the same home needs its own ids, as a real restart has. */
  firstId?: number;
  /** Default: the backfill job ended and the prune ran. */
  until?: () => boolean;
}

async function start(options: StartOptions = {}) {
  server = await createTestServer(
    [
      pipelines.module,
      projectsModule,
      vcsGitModule,
      vcsFolderModule,
      workspacesModule,
      fakeAgents,
      fakeAttention,
      createUsageModule({ codexHome: join(home, "no-codex"), agentDir: join(home, "pi-agent") }),
      probeModule,
    ],
    {
      home,
      startAt: START,
      ...(options.firstId === undefined ? {} : { firstId: options.firstId }),
      timer,
      log,
    },
  );
  await waitFor(
    options.until ?? (() => backfillJobs()[0]?.state === "done" && pruneTimers().length > 0),
    "the backfill and the first prune",
  );
}

function stop() {
  (server as TestServer).close();
  server = undefined;
  timers = [];
}

const post = async <T>(path: string, body: unknown): Promise<T> =>
  (await (await (server as TestServer).request("POST", path, body)).json()) as T;

/** A folder project with one in-place workspace, for a session folder that names a real workspace. */
async function realWorkspace(): Promise<{ workspaceId: string; projectId: string }> {
  const folder = join(home, "project");
  mkdirSync(folder);
  const { project } = await post<{ project: { id: string } }>("/api/projects", { path: folder });
  const { workspace } = await post<{ workspace: { id: string } }>("/api/workspaces", {
    projectId: project.id,
    name: "W",
    isolation: "in-place",
  });
  return { workspaceId: workspace.id, projectId: project.id };
}

const settingsFile = (value: unknown) =>
  writeFileSync(join(home, "settings.json"), JSON.stringify(value));

/** Writes a session file in `<home>/sessions/<workspace>/` and returns its path. */
function session(workspaceId: string, name: string, lines: string[]): string {
  const dir = join(home, "sessions", workspaceId);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, `${lines.join("\n")}\n`);
  return path;
}

const iso = (ms: number) => new Date(ms).toISOString();
const header = (at = T - 60_000, parentSession?: string) =>
  JSON.stringify({
    type: "session",
    id: "s",
    timestamp: iso(at),
    cwd: "/w",
    ...(parentSession ? { parentSession } : {}),
  });
const user = (text: string, at: number) =>
  JSON.stringify({
    type: "message",
    timestamp: iso(at),
    message: { role: "user", content: [{ type: "text", text }], timestamp: at },
  });
const toolResult = (text: string, at: number) =>
  JSON.stringify({
    type: "message",
    timestamp: iso(at),
    message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text }] },
  });

interface Assistant {
  provider?: string;
  model?: string;
  /** The message's start; the entry is written at its end. */
  at?: number;
  durationMs?: number;
  thinkingLevel?: string;
  stopReason?: string;
  errorMessage?: string;
  usage?: Record<string, unknown>;
  content?: unknown[];
}

/** A session line for an assistant message, as Pi writes it. */
function assistant(over: Assistant = {}): string {
  const at = over.at ?? T;
  const message: Record<string, unknown> = {
    role: "assistant",
    provider: over.provider ?? "anthropic",
    model: over.model ?? "sonnet",
    timestamp: at,
    stopReason: over.stopReason ?? "stop",
    content: over.content ?? [{ type: "text", text: "ok" }],
    usage: over.usage ?? {
      input: 10,
      output: 5,
      cacheRead: 100,
      cacheWrite: 2,
      cost: { total: 0.01 },
    },
    ...(over.durationMs === undefined ? {} : { durationMs: over.durationMs }),
    ...(over.thinkingLevel === undefined ? {} : { thinkingLevel: over.thinkingLevel }),
    ...(over.errorMessage === undefined ? {} : { errorMessage: over.errorMessage }),
  };
  return JSON.stringify({
    type: "message",
    id: `a-${at}`,
    timestamp: iso(at + (over.durationMs ?? 0)),
    message,
  });
}

type Row = Record<string, unknown>;
const rows = (): Row[] =>
  store().all<Row>("SELECT * FROM usage_model_calls ORDER BY started_at, session_file");

const backfillLogs = () =>
  log.info.mock.calls.filter(([message]) => message === "Model calls backfilled").map(([, f]) => f);
const backfillJobs = () =>
  store().all<{ state: string }>(
    "SELECT state FROM core_jobs WHERE kind = 'usage.model-calls-backfill' ORDER BY created_at",
  );
const marker = () => store().all("SELECT key FROM usage_state");
const pruneJobs = () =>
  store().all<{ state: string }>(
    "SELECT state FROM core_jobs WHERE kind = 'usage.model-calls-prune' AND state NOT IN ('done', 'cancelled')",
  );
const runAgain = () => backfillModelCalls(probe.host, probe.deps, 180);
const days = () =>
  store().all<{ day: string; calls: number }>(
    "SELECT day, calls FROM usage_model_days ORDER BY day",
  );
const dayCosts = () =>
  store().all<{ day: string; cost: number | null }>(
    "SELECT day, cost FROM usage_model_days ORDER BY day",
  );

/** Sends a model call as the agents module does at a message's end, so the live path writes its row. */
const liveCall = (sessionFile: string, startedAt: number) =>
  (modelCall as (call: ModelCall) => void)({
    agentId: "agent-1",
    workspaceId: "ws-a",
    role: "worker",
    kind: "worker",
    sessionFile,
    requestedModel: "anthropic/sonnet",
    provider: "anthropic",
    model: "sonnet",
    startedAt,
    firstTokenAt: startedAt + 200,
    endedAt: startedAt + 1500,
    usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 2, reasoning: 0 },
    stopReason: "stop",
  });

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-backfill-")));
  timers = [];
  pipelines = fakePipelines();
  roles = new Map();
  modelCall = undefined;
  hooks.settingsReads = 0;
  hooks.holdBackfill = undefined;
  hooks.holdLive = undefined;
  for (const fn of Object.values(log)) fn.mockClear();
});
afterEach(() => {
  server?.close();
  server = undefined;
  rmSync(home, { recursive: true, force: true });
});

describe("model call backfill", () => {
  it("adds one row per assistant message, with the agent, turn, and rung it belongs to", async () => {
    await start();
    const { workspaceId, projectId } = await realWorkspace();
    const stageFile = session(workspaceId, "stage.jsonl", [
      header(),
      user("hi", T - 1000),
      assistant({
        at: T,
        durationMs: 1500,
        thinkingLevel: "high",
        stopReason: "toolUse",
        usage: { input: 100, output: 20, cacheRead: 1000, cacheWrite: 50, reasoning: 5 },
      }),
      toolResult("done", T + 2000),
    ]);
    // A refused reply: its error is stored, cut to 200 code points, so the emoji stays whole.
    const long = `${"e".repeat(199)}😀tail`;
    const routedFile = session(workspaceId, "routed.jsonl", [
      header(),
      assistant({
        at: T + 3000,
        provider: "openai",
        model: "gpt",
        durationMs: 4000,
        stopReason: "error",
        errorMessage: long,
      }),
    ]);
    // A fork starts with copies of its parent's entries: they were counted in the parent's file.
    const forkedAt = T + 10_000;
    session(workspaceId, "fork.jsonl", [
      header(forkedAt, "/parent.jsonl"),
      assistant({ at: T, durationMs: 100 }),
      assistant({ at: T + 1000, durationMs: 100 }),
      assistant({ at: forkedAt + 1000, durationMs: 100 }),
    ]);
    // A session folder no workspace of this server owns, and a token field that is missing.
    const other = session("ws-other", "one.jsonl", [
      header(),
      assistant({ at: T + 20_000, durationMs: 400, usage: { input: 7 } }),
    ]);
    roles.set(workspaceId, [
      { sessionFile: stageFile, role: "worker", agentId: "stage-1", kind: "stage" },
      { sessionFile: routedFile, role: "planner", agentId: "chat-1", kind: "worker" },
    ]);
    const turn = (id: string, agentId: string, createdAt: number) => ({
      id,
      stage: "implement",
      kind: "task" as const,
      agentId,
      createdAt,
    });
    pipelines.setRuns(workspaceId, [
      {
        id: "run-1",
        turns: [
          turn("t-old", "stage-1", T - 5000),
          turn("t-mid", "stage-1", T - 1000),
          turn("t-other", "chat-1", T - 500),
          turn("t-late", "stage-1", T + 1000),
        ],
      },
    ]);
    // The newest record at or before the call's start gives its rung, and only its own agent's.
    const record = (agentId: string, at: number, rung: number) =>
      JSON.stringify({
        at,
        kind: "initial",
        route: "local",
        rung,
        model: "local/qwen-3",
        reasons: [],
        agentId,
      });
    writeFileSync(
      join(home, "usage", "routing.jsonl"),
      `${[record("chat-1", T - 5000, 1), record("chat-1", T - 1000, 2), record("chat-1", T + 4000, 4), record("other", T + 1000, 9)].join("\n")}\n`,
    );

    const total = await runAgain();
    expect(total).toMatchObject({ files: 4, rows: 4, skipped: 0 });
    const common = {
      agent_id: null,
      project_id: null,
      role: null,
      chat_kind: null,
      run_id: null,
      stage: null,
      turn_id: null,
      turn_kind: null,
      requested_model: null,
      rung: null,
      first_token_at: null,
      prefill_tps: null,
      decode_tps: null,
      local: 0,
      backfilled: 1,
      cost: null,
    };
    expect(rows()).toEqual([
      {
        ...common,
        id: expect.any(String),
        workspace_id: workspaceId,
        session_file: stageFile,
        provider: "anthropic",
        model: "sonnet",
        thinking_level: "high",
        started_at: T,
        ended_at: T + 1500,
        duration_ms: 1500,
        input: 100,
        cache_read: 1000,
        cache_write: 50,
        output: 20,
        reasoning: 5,
        stop_reason: "toolUse",
        error: null,
        agent_id: "stage-1",
        role: "worker",
        chat_kind: "stage",
        project_id: projectId,
        run_id: "run-1",
        stage: "implement",
        turn_id: "t-mid",
        turn_kind: "task",
      },
      {
        ...common,
        id: expect.any(String),
        workspace_id: workspaceId,
        session_file: routedFile,
        provider: "openai",
        model: "gpt",
        thinking_level: null,
        started_at: T + 3000,
        ended_at: T + 7000,
        duration_ms: 4000,
        input: 10,
        cache_read: 100,
        cache_write: 2,
        output: 5,
        reasoning: 0,
        stop_reason: "error",
        error: `${"e".repeat(199)}😀`,
        agent_id: "chat-1",
        role: "planner",
        chat_kind: "worker",
        project_id: projectId,
        rung: 2,
        cost: 0.01,
      },
      {
        ...common,
        id: expect.any(String),
        workspace_id: workspaceId,
        session_file: join(home, "sessions", workspaceId, "fork.jsonl"),
        project_id: projectId,
        cost: 0.01,
        provider: "anthropic",
        model: "sonnet",
        thinking_level: null,
        started_at: forkedAt + 1000,
        ended_at: forkedAt + 1100,
        duration_ms: 100,
        input: 10,
        cache_read: 100,
        cache_write: 2,
        output: 5,
        reasoning: 0,
        stop_reason: "stop",
        error: null,
      },
      {
        ...common,
        id: expect.any(String),
        workspace_id: "ws-other",
        session_file: other,
        provider: "anthropic",
        model: "sonnet",
        thinking_level: null,
        started_at: T + 20_000,
        ended_at: T + 20_400,
        duration_ms: 400,
        input: 7,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        reasoning: 0,
        stop_reason: "stop",
        error: null,
      },
    ]);
  });

  it("runs once: a second run adds nothing, and the marker keeps a restart from starting it", async () => {
    session("ws-a", "one.jsonl", [header(), assistant({ at: T }), assistant({ at: T + 1000 })]);
    await start();
    expect(rows()).toHaveLength(2);
    expect(marker()).toEqual([{ key: "model-calls-backfill-2" }]);
    expect(await runAgain()).toMatchObject({ files: 1, rows: 0 });

    stop();
    log.info.mockClear();
    await start({ firstId: 1000 });
    expect(backfillLogs()).toEqual([]);
    expect(backfillJobs()).toEqual([{ state: "done" }]);
    expect(rows()).toHaveLength(2);
  });

  it("keeps a live row, and a live write that lands after the backfill replaces the backfilled one", async () => {
    await start();
    const path = join(home, "sessions", "ws-a", "live.jsonl");
    liveCall(path, T);
    await waitFor(() => rows().length === 1, "the live row");
    // Pi wrote the third message's entry before its live write got through its settings read.
    const live = gate();
    hooks.holdLive = live.promise;
    liveCall(path, T + 9000);
    session("ws-a", "live.jsonl", [
      header(),
      assistant({ at: T, durationMs: 1500 }),
      assistant({ at: T + 5000, durationMs: 100 }),
      assistant({ at: T + 9000, durationMs: 1500 }),
    ]);

    expect(await runAgain()).toMatchObject({ rows: 2 });
    expect(rows()).toMatchObject([
      { session_file: path, started_at: T, backfilled: 0, first_token_at: T + 200 },
      { session_file: path, started_at: T + 5000, backfilled: 1, first_token_at: null },
      { session_file: path, started_at: T + 9000, backfilled: 1 },
    ]);

    live.release();
    await waitFor(() => rows()[2]?.backfilled === 0, "the live row");
    expect(rows()[2]).toMatchObject({
      started_at: T + 9000,
      first_token_at: T + 9200,
      requested_model: "anthropic/sonnet",
      agent_id: "agent-1",
    });
    // A backfill after it leaves the live row alone.
    expect(await runAgain()).toMatchObject({ rows: 0 });
  });

  it("fills a null cost on rows that exist already, and nothing on a second run", async () => {
    session("ws-a", "one.jsonl", [
      header(),
      assistant({ at: T, durationMs: 1500 }),
      assistant({ at: T + 1000, durationMs: 1500 }),
    ]);
    await start();
    expect(rows()).toHaveLength(2);
    // Rows as they stand on a server that had no cost column, one of them with a price of its own.
    store().run("UPDATE usage_model_calls SET cost = NULL WHERE started_at = ?", T);
    store().run("UPDATE usage_model_calls SET cost = 0.5 WHERE started_at = ?", T + 1000);
    const before = rows();

    expect(await runAgain()).toMatchObject({ files: 1, rows: 0, costs: 1 });
    expect(rows()).toEqual(
      before.map((row) => ({ ...row, cost: row.started_at === T ? 0.01 : 0.5 })),
    );

    const filled = rows();
    expect(await runAgain()).toMatchObject({ files: 1, rows: 0, costs: 0 });
    expect(rows()).toEqual(filled);
  });

  it("adds no row for a day the prune summed up already, though the keep window still holds it", async () => {
    await start();
    const rolled = TODAY - 5 * DAY_MS;
    store().run(
      `INSERT INTO usage_model_days (day, provider, model, role, local, calls, errors, input, cache_read,
        cache_write, output, reasoning, duration_ms, timed_calls, cost)
       VALUES (?, 'anthropic', 'sonnet', 'worker', 0, 1, 0, 10, 100, 2, 5, 0, 1500, 1, 0.01)`,
      iso(rolled).slice(0, 10),
    );
    session("ws-a", "old.jsonl", [
      header(rolled - 60_000),
      assistant({ at: rolled, durationMs: 1500 }),
    ]);

    // The default keep window still holds that day, so only its rollup row keeps it from being counted twice.
    expect(await runAgain()).toMatchObject({ files: 1, rows: 0, costs: 0, skipped: 1 });
    expect(rows()).toEqual([]);
  });

  it("refills an expired row's cost before an upgrade's due prune sums its day up", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
    const longAgo = TODAY - 3 * DAY_MS + 3600_000;
    const path = join(home, "sessions", "ws-a", "old.jsonl");
    session("ws-a", "old.jsonl", [
      header(longAgo - 60_000),
      assistant({
        at: longAgo,
        durationMs: 1500,
        usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 2, cost: { total: 0.02 } },
      }),
    ]);
    await start();
    // The row of that message as a server before the cost column wrote it, and its mark as that server left it.
    liveCall(path, longAgo);
    await waitFor(() => rows().length === 1, "the live row");
    store().run("UPDATE usage_state SET key = 'model-calls-backfill'");
    // Its day came round while the server was off, so the stored prune job is due at the next start.
    store().run(
      "UPDATE core_jobs SET run_at = ? WHERE kind = 'usage.model-calls-prune'",
      START - DAY_MS,
    );

    const held = gate();
    hooks.holdBackfill = held.promise;
    stop();
    await start({ firstId: 1000, until: () => hooks.settingsReads === 1 });
    expect(dayCosts()).toEqual([]);
    expect(rows().map((row) => row.started_at)).toEqual([longAgo]);

    held.release();
    await waitFor(() => dayCosts().length > 0, "the day rollup");
    expect(dayCosts()).toEqual([{ day: iso(longAgo).slice(0, 10), cost: 0.02 }]);
    expect(rows()).toEqual([]);
  });

  it("copies no content, thinking, tool arguments, or user text into a row or a log line", async () => {
    const secret = "CONTENT-MARKER-5e1a";
    session("ws-a", "one.jsonl", [
      header(),
      user(`please ${secret}`, T - 1000),
      assistant({
        at: T,
        durationMs: 100,
        stopReason: "toolUse",
        content: [
          { type: "thinking", thinking: `I think ${secret}` },
          { type: "text", text: `say ${secret}` },
          { type: "toolCall", id: "c1", name: "bash", arguments: { command: `echo ${secret}` } },
        ],
      }),
      toolResult(`out ${secret}`, T + 200),
      `{"broken": "${secret}`,
    ]);
    await start();

    expect(rows()).toHaveLength(1);
    const text = JSON.stringify([
      rows(),
      log.info.mock.calls,
      log.warn.mock.calls,
      log.error.mock.calls,
    ]);
    expect(text).not.toContain(secret);
  });

  it("starts the prune only when the backfill has ended", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
    session("ws-a", "a.jsonl", [header(), assistant({ at: T })]);
    const held = gate();
    hooks.holdBackfill = held.promise;
    await start({ until: () => hooks.settingsReads === 1 });
    // A raw row the prune would roll up at once.
    liveCall(join(home, "sessions", "ws-a", "live.jsonl"), TODAY - 3 * DAY_MS);
    await waitFor(() => rows().length === 1, "the live row");
    expect(pruneJobs()).toEqual([]);
    expect(pruneTimers()).toEqual([]);
    expect(days()).toEqual([]);

    held.release();
    await waitFor(() => pruneTimers().length > 0, "the prune");
    expect(backfillJobs()).toEqual([{ state: "done" }]);
    expect(pruneJobs()).toEqual([{ state: "running" }]);
    expect(days()).toEqual([{ day: iso(TODAY - 3 * DAY_MS).slice(0, 10), calls: 1 }]);
    expect(rows().map((row) => row.started_at)).toEqual([T]);
  });

  it("writes no marker when an insert fails, gives the file back, and finishes on the next start", async () => {
    session("ws-a", "a.jsonl", [header(), assistant({ at: T })]);
    session("ws-a", "b.jsonl", [
      header(),
      assistant({ at: T + 1000 }),
      assistant({ at: T + 2000 }),
    ]);
    // The backfill waits at its settings read, so the trigger is there before it inserts anything: the second
    // message of b.jsonl fails, and the file's first message goes back with it.
    const held = gate();
    hooks.holdBackfill = held.promise;
    await start({ until: () => hooks.settingsReads === 1 });
    store().run(
      `CREATE TRIGGER block BEFORE INSERT ON usage_model_calls FOR EACH ROW WHEN NEW.started_at = ${T + 2000}
       BEGIN SELECT RAISE(ABORT, 'blocked'); END`,
    );
    held.release();
    await waitFor(() => backfillJobs()[0]?.state === "waiting", "the failed run");

    expect(log.error).toHaveBeenCalledWith("Backfilling model calls failed", {
      message: "blocked",
    });
    expect(rows().map((row) => row.started_at)).toEqual([T]);
    expect(marker()).toEqual([]);
    // No prune runs before the backfill ended.
    expect(pruneJobs()).toEqual([]);
    expect(pruneTimers()).toEqual([]);

    store().run("DROP TRIGGER block");
    stop();
    await start({ firstId: 1000 });
    // The same job finishes: the row of a.jsonl is not made twice, and the failed file lands whole.
    expect(backfillJobs()).toEqual([{ state: "done" }]);
    expect(rows().map((row) => row.started_at)).toEqual([T, T + 1000, T + 2000]);
    expect(marker()).toHaveLength(1);
  });
});
