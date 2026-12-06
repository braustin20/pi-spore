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

/** Counts the backfill's settings and routing reads. Other callers go straight through. */
const reads = vi.hoisted(() => ({ settings: 0, routing: 0 }));
vi.mock("@pi-spore/router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@pi-spore/router")>();
  const fromBackfill = () => new Error().stack?.includes("/usage/src/backfill.ts") === true;
  return {
    ...actual,
    loadSettings: async (home: string) => {
      if (fromBackfill()) reads.settings++;
      return actual.loadSettings(home);
    },
    readRecords: async (home: string, limit: number) => {
      if (fromBackfill()) reads.routing++;
      return actual.readRecords(home, limit);
    },
  };
});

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

/** The agents module's two calls the usage module makes here: session roles and model calls. */
const fakeAgents: ServerModule = {
  id: "agents",
  requires: [],
  core: false,
  setup(host) {
    // SAFETY: the usage module calls only these two methods of the agents interface.
    host.provide(AgentsKey, {
      sessionRoles: (workspaceId: string) => roles.get(workspaceId) ?? [],
      onModelCall: (listener: (call: ModelCall) => void) => {
        modelCall = listener;
      },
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
  usage?: Record<string, unknown> | null;
  content?: unknown[];
  /** The entry's time; default: the message's end. */
  writtenAt?: number;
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
    ...(over.durationMs === undefined ? {} : { durationMs: over.durationMs }),
    ...(over.thinkingLevel === undefined ? {} : { thinkingLevel: over.thinkingLevel }),
    ...(over.errorMessage === undefined ? {} : { errorMessage: over.errorMessage }),
  };
  if (over.usage !== null) {
    message.usage = over.usage ?? {
      input: 10,
      output: 5,
      cacheRead: 100,
      cacheWrite: 2,
      cost: { total: 0.01 },
    };
  }
  return JSON.stringify({
    type: "message",
    id: `a-${at}`,
    timestamp: iso(over.writtenAt ?? at + (over.durationMs ?? 0)),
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
const runAgain = () => backfillModelCalls(probe.host, probe.deps, 180);

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-backfill-")));
  timers = [];
  pipelines = fakePipelines();
  roles = new Map();
  modelCall = undefined;
  reads.settings = 0;
  reads.routing = 0;
  for (const fn of Object.values(log)) fn.mockClear();
});
afterEach(() => {
  server?.close();
  server = undefined;
  rmSync(home, { recursive: true, force: true });
});

describe("model call backfill (ADR 0207)", () => {
  it("adds one row per assistant message of every workspace's session files", async () => {
    const long = `${"e".repeat(199)}😀${"x".repeat(100)}`;
    const a = session("ws-a", "one.jsonl", [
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
      // No durationMs: the end is when Pi wrote the entry.
      assistant({
        at: T + 3000,
        provider: "openai",
        model: "gpt",
        stopReason: "error",
        errorMessage: long,
        writtenAt: T + 7000,
      }),
    ]);
    const b = session("ws-b", "two.jsonl", [
      header(),
      // Token fields that are missing count as 0.
      assistant({ at: T + 5000, durationMs: 400, usage: { input: 7 } }),
    ]);
    await start();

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
    };
    expect(rows()).toEqual([
      {
        ...common,
        id: expect.any(String),
        workspace_id: "ws-a",
        session_file: a,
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
      },
      {
        ...common,
        id: expect.any(String),
        workspace_id: "ws-a",
        session_file: a,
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
      },
      {
        ...common,
        id: expect.any(String),
        workspace_id: "ws-b",
        session_file: b,
        provider: "anthropic",
        model: "sonnet",
        thinking_level: null,
        started_at: T + 5000,
        ended_at: T + 5400,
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
    expect(backfillLogs()).toEqual([{ files: 2, rows: 3, skipped: 0, bytes: expect.any(Number) }]);
    expect((backfillLogs()[0] as { bytes: number }).bytes).toBeGreaterThan(0);
  });

  it("ends a message without durationMs or an entry time at its start", async () => {
    const line = JSON.parse(assistant({ at: T })) as Record<string, unknown>;
    delete line.timestamp;
    session("ws-a", "one.jsonl", [header(), JSON.stringify(line)]);
    await start();
    expect(rows()).toMatchObject([{ started_at: T, ended_at: T, duration_ms: 0 }]);
  });

  it("skips the entries a forked session copied from its parent", async () => {
    const forkedAt = T + 10_000;
    session("ws-a", "fork.jsonl", [
      header(forkedAt, "/parent.jsonl"),
      assistant({ at: T, durationMs: 100 }),
      assistant({ at: T + 1000, durationMs: 100 }),
      assistant({ at: forkedAt + 1000, durationMs: 100 }),
    ]);
    await start();
    expect(rows().map((row) => row.started_at)).toEqual([forkedAt + 1000]);
  });

  it("runs once: a second run adds nothing, and the marker keeps a restart from starting it", async () => {
    session("ws-a", "one.jsonl", [header(), assistant({ at: T }), assistant({ at: T + 1000 })]);
    await start();
    expect(rows()).toHaveLength(2);
    expect(marker()).toEqual([{ key: "model-calls-backfill" }]);

    expect(await runAgain()).toMatchObject({ files: 1, rows: 0 });
    expect(backfillLogs()).toMatchObject([{ rows: 2 }, { rows: 0 }]);

    stop();
    log.info.mockClear();
    await start({ firstId: 1000 });
    expect(backfillLogs()).toEqual([]);
    expect(backfillJobs()).toEqual([{ state: "done" }]);
    expect(rows()).toHaveLength(2);
  });

  it("keeps the live row of a message and adds the others", async () => {
    await start();
    const path = join(home, "sessions", "ws-a", "live.jsonl");
    (modelCall as (call: ModelCall) => void)({
      agentId: "agent-1",
      workspaceId: "ws-a",
      role: "worker",
      kind: "worker",
      sessionFile: path,
      provider: "anthropic",
      model: "sonnet",
      startedAt: T,
      firstTokenAt: T + 200,
      endedAt: T + 1500,
      usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 2, reasoning: 0 },
      stopReason: "stop",
    });
    await waitFor(() => rows().length === 1, "the live row");
    session("ws-a", "live.jsonl", [
      header(),
      assistant({ at: T, durationMs: 1500 }),
      assistant({ at: T + 5000, durationMs: 100 }),
    ]);

    expect(await runAgain()).toMatchObject({ rows: 1 });
    expect(rows()).toMatchObject([
      { session_file: path, started_at: T, backfilled: 0, first_token_at: T + 200 },
      { session_file: path, started_at: T + 5000, backfilled: 1, first_token_at: null },
    ]);
  });

  it("fills agent, role, kind, project, pipeline turn, and rung from the same lookups as live rows", async () => {
    await start();
    const folder = join(home, "project");
    mkdirSync(folder);
    const { project } = (await (
      await (server as TestServer).request("POST", "/api/projects", { path: folder })
    ).json()) as { project: { id: string } };
    const { workspace } = (await (
      await (server as TestServer).request("POST", "/api/workspaces", {
        projectId: project.id,
        name: "W",
        isolation: "in-place",
      })
    ).json()) as { workspace: { id: string } };
    const ws = workspace.id;
    const lines = [header(), assistant({ at: T, durationMs: 10 })];
    const stageFile = session(ws, "stage.jsonl", lines);
    const routedFile = session(ws, "routed.jsonl", lines);
    const unknownFile = session(ws, "deleted.jsonl", lines);
    roles.set(ws, [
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
    pipelines.setRuns(ws, [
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
    mkdirSync(join(home, "usage"), { recursive: true });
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
      `${[record("chat-1", T - 5000, 1), record("chat-1", T - 1000, 2), record("chat-1", T + 100, 3), record("other", T - 10, 4)].join("\n")}\n`,
    );

    await runAgain();
    const byFile = new Map(rows().map((row) => [row.session_file, row]));
    expect(byFile.get(stageFile)).toMatchObject({
      agent_id: "stage-1",
      role: "worker",
      chat_kind: "stage",
      project_id: project.id,
      run_id: "run-1",
      stage: "implement",
      turn_id: "t-mid",
      turn_kind: "task",
      rung: null,
      requested_model: null,
    });
    expect(byFile.get(routedFile)).toMatchObject({
      agent_id: "chat-1",
      role: "planner",
      chat_kind: "worker",
      project_id: project.id,
      run_id: null,
      turn_id: null,
      rung: 2,
      requested_model: null,
    });
    expect(byFile.get(unknownFile)).toMatchObject({
      agent_id: null,
      role: null,
      chat_kind: null,
      project_id: project.id,
      run_id: null,
      rung: null,
    });
  });

  it("marks a model local by the router tiers", async () => {
    settingsFile({ tiers: { "lmstudio/qwen": "local" } });
    session("ws-a", "one.jsonl", [
      header(),
      assistant({ at: T, provider: "lmstudio", model: "qwen" }),
      assistant({ at: T + 1000 }),
    ]);
    await start();
    expect(rows().map((row) => row.local)).toEqual([1, 0]);
  });

  it("skips messages older than the keep window and counts them", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
    const lines = [
      header(TODAY - 4 * DAY_MS),
      assistant({ at: TODAY - 2 * DAY_MS - 1 }),
      assistant({ at: TODAY - 2 * DAY_MS }),
      assistant({ at: TODAY + 1000 }),
    ];
    session("ws-a", "one.jsonl", lines);
    await start();
    expect(rows().map((row) => row.started_at)).toEqual([TODAY - 2 * DAY_MS, TODAY + 1000]);
    expect(backfillLogs()).toMatchObject([{ rows: 2, skipped: 1 }]);
  });

  it("keeps every message when keepDays is 0", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 0 } } });
    session("ws-a", "one.jsonl", [
      header(TODAY - 400 * DAY_MS),
      assistant({ at: TODAY - 300 * DAY_MS }),
      assistant({ at: TODAY + 1000 }),
    ]);
    await start();
    expect(rows()).toHaveLength(2);
    expect(backfillLogs()).toMatchObject([{ rows: 2, skipped: 0 }]);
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

  it("skips and counts lines that are not JSON and assistant messages without usage or times", async () => {
    const noStart = JSON.parse(assistant({ at: T + 3000 })) as { message: Record<string, unknown> };
    delete noStart.message.timestamp;
    const textStart = JSON.parse(assistant({ at: T + 4000 })) as {
      message: Record<string, unknown>;
    };
    textStart.message.timestamp = iso(T + 4000);
    session("ws-a", "one.jsonl", [
      header(),
      "not json {",
      assistant({ at: T + 1000, usage: null }),
      JSON.stringify(noStart),
      JSON.stringify(textStart),
      assistant({ at: T + 5000 }),
      '{"type":"message","message":{"role":"assistant"',
    ]);
    await start();
    expect(rows().map((row) => row.started_at)).toEqual([T + 5000]);
    expect(backfillLogs()).toMatchObject([{ files: 1, rows: 1, skipped: 5 }]);
    expect(marker()).toHaveLength(1);
  });

  it("reads the settings and the routing file once per run and the runs once per workspace", async () => {
    for (const ws of ["ws-a", "ws-b"]) {
      for (const name of ["one.jsonl", "two.jsonl"]) {
        session(ws, name, [
          header(),
          assistant({ at: T }),
          assistant({ at: T + 1000 }),
          assistant({ at: T + 2000 }),
        ]);
      }
      roles.set(ws, [
        {
          sessionFile: join(home, "sessions", ws, "one.jsonl"),
          role: "worker",
          agentId: `stage-${ws}`,
          kind: "stage",
        },
      ]);
    }
    await start();
    expect(rows()).toHaveLength(12);
    expect(reads).toEqual({ settings: 1, routing: 1 });
    expect(pipelines.runsOfCalls).toEqual(["ws-a", "ws-b"]);
  });

  it("leaves the daily prune running", async () => {
    session("ws-a", "one.jsonl", [header(), assistant({ at: T })]);
    await start();
    expect(backfillJobs()).toEqual([{ state: "done" }]);
    expect(pruneTimers().map((entry) => Math.round(entry.ms / 1000) * 1000)).toEqual([DAY_MS]);
  });

  it("keeps one job across a restart after a failed run, and writes no marker until it passes", async () => {
    session("ws-a", "one.jsonl", [header(), assistant({ at: T })]);
    // A routing path that is not a file makes the backfill throw.
    mkdirSync(join(home, "usage", "routing.jsonl"), { recursive: true });
    await start({
      until: () => backfillJobs()[0]?.state === "waiting",
    });
    expect(log.error).toHaveBeenCalledWith("Backfilling model calls failed", {
      message: "The routing file is not a regular file",
    });
    expect(backfillJobs()).toEqual([{ state: "waiting" }]);
    expect(marker()).toEqual([]);
    expect(rows()).toEqual([]);
    // The prune does not wait for it.
    await waitFor(() => pruneTimers().length > 0, "the prune");

    stop();
    rmSync(join(home, "usage", "routing.jsonl"), { recursive: true });
    await start({ firstId: 1000 });
    expect(backfillJobs()).toEqual([{ state: "done" }]);
    expect(marker()).toHaveLength(1);
    expect(rows()).toHaveLength(1);
    expect(pruneTimers()).toHaveLength(1);
  });
});
