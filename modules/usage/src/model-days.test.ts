import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentsModule } from "@pi-spore/mod-agents/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import type { JobTimer } from "@pi-spore/module-api";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeAttention } from "./fake-attention.js";
import { fakeKanban } from "./fake-kanban.js";
import { fakePipelines } from "./fake-pipelines.js";
import { DAY_MS } from "./model-calls.js";
import { createUsageModule } from "./server.js";

/** Noon UTC, so the clock's few ticks never cross a day. */
const START = Date.UTC(2026, 5, 15, 12, 0, 0);
const TODAY = Math.floor(START / DAY_MS) * DAY_MS;

let server: TestServer | undefined;
let home: string;
let timers: { run: () => Promise<void>; ms: number; cancelled: boolean }[];
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

const store = () => (server as TestServer).store;

const timer: JobTimer = (run, ms) => {
  const entry = { run, ms, cancelled: false };
  timers.push(entry);
  return () => {
    entry.cancelled = true;
  };
};

// The test clock ticks once per call, so a delay is a few ms short of the one the module asked for.
const delays = () => pruneTimers().map((entry) => Math.round(entry.ms / 1000) * 1000);
/** The prune job's timers: the Codex poll's are a minute long. */
const pruneTimers = () => timers.filter((entry) => !entry.cancelled && entry.ms > 60 * 60_000);

async function waitFor(done: () => boolean, what: string) {
  const end = Date.now() + 5_000;
  while (!done()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface StartOptions {
  startAt?: number;
  /** A second boot on the same home needs its own ids, as a real restart has. */
  firstId?: number;
  /** Default: the run at start has a delay of 0 and has scheduled the next one. */
  until?: () => boolean;
}

async function start(options: StartOptions = {}) {
  server = await createTestServer(
    [
      fakePipelines().module,
      fakeKanban().module,
      projectsModule,
      vcsGitModule,
      vcsFolderModule,
      workspacesModule,
      agentsModule,
      fakeAttention,
      createUsageModule({ codexHome: join(home, "no-codex"), agentDir: join(home, "pi-agent") }),
    ],
    {
      home,
      startAt: options.startAt ?? START,
      ...(options.firstId === undefined ? {} : { firstId: options.firstId }),
      timer,
      log,
    },
  );
  await waitFor(options.until ?? (() => pruneTimers().length > 0), "the first prune");
}

/** Closes the server as a stop does; the timers it scheduled are gone with it. */
function stop() {
  (server as TestServer).close();
  server = undefined;
  timers = [];
}

/** Runs the scheduled prune and returns the delays it asked for next. */
async function runPrune(): Promise<number[]> {
  const due = pruneTimers();
  for (const entry of due) {
    timers.splice(timers.indexOf(entry), 1);
    await entry.run();
  }
  return delays();
}

const settingsFile = (value: unknown) =>
  writeFileSync(join(home, "settings.json"), JSON.stringify(value));

interface Call {
  provider: string;
  model: string;
  role: string | null;
  local: number;
  at: number;
  firstTokenMs: number | null;
  durationMs: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  prefill: number | null;
  decode: number | null;
  stop: string;
  cost: number | null;
}

let nextId = 0;
function insertCall(over: Partial<Call> & { at: number }) {
  const call: Call = {
    provider: "anthropic",
    model: "sonnet",
    role: "worker",
    local: 0,
    firstTokenMs: 100,
    durationMs: 1000,
    input: 10,
    cacheRead: 1,
    cacheWrite: 2,
    output: 5,
    reasoning: 0,
    prefill: null,
    decode: null,
    stop: "stop",
    cost: null,
    ...over,
  };
  nextId += 1;
  store().run(
    `INSERT INTO usage_model_calls (id, session_file, role, provider, model, started_at, first_token_at, ended_at,
      duration_ms, input, cache_read, cache_write, output, reasoning, prefill_tps, decode_tps, stop_reason, local,
      cost)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    `call-${nextId}`,
    `session-${nextId}`,
    call.role,
    call.provider,
    call.model,
    call.at,
    call.firstTokenMs === null ? null : call.at + call.firstTokenMs,
    call.at + call.durationMs,
    call.durationMs,
    call.input,
    call.cacheRead,
    call.cacheWrite,
    call.output,
    call.reasoning,
    call.prefill,
    call.decode,
    call.stop,
    call.local,
    call.cost,
  );
}

const insertRollup = (day: string, calls = 1, cost: number | null = null) =>
  store().run(
    `INSERT INTO usage_model_days (day, provider, model, role, local, calls, errors, input, cache_read,
      cache_write, output, reasoning, duration_ms, timed_calls, cost)
     VALUES (?, 'anthropic', 'sonnet', 'worker', 0, ?, 0, 1, 0, 0, 1, 0, 1, 0, ?)`,
    day,
    calls,
    cost,
  );

/** Makes SQLite refuse a delete, so a test can break one step of a prune. */
const blockDelete = (name: string, table: string, when: string) =>
  store().run(
    `CREATE TRIGGER ${name} BEFORE DELETE ON ${table} FOR EACH ROW WHEN ${when} BEGIN SELECT RAISE(ABORT, 'blocked'); END`,
  );
const unblock = (name: string) => store().run(`DROP TRIGGER ${name}`);

const rawCount = () =>
  store().all<{ n: number }>("SELECT COUNT(*) AS n FROM usage_model_calls")[0]?.n;
const days = () =>
  store().all<Record<string, string | number | null>>(
    "SELECT * FROM usage_model_days ORDER BY day, provider, model, role, local",
  );
const rawAt = () =>
  store()
    .all<{ started_at: number }>("SELECT started_at FROM usage_model_calls ORDER BY started_at")
    .map((row) => row.started_at);

/** A day's start, `n` days before today, plus an offset in ms. */
const dayAt = (n: number, offset = 0) => TODAY - n * DAY_MS + offset;
const dateOf = (n: number) => new Date(dayAt(n)).toISOString().slice(0, 10);
/** The middle of a day, so a row on the hour before it is still the day before. */
const NOON = 12 * 3600_000;

/**
 * Rows for the rollup test: two days, two models, two roles, local and cloud, errors, no first token. Each day's
 * first row is its noon, so a test adds a row at a day's edge around it.
 */
function insertFixture() {
  for (const n of [3, 4]) {
    // sonnet / worker / cloud: four calls, one error, one without first token, one without a cost.
    insertCall({
      at: dayAt(n, NOON),
      decode: 40,
      prefill: 1000,
      firstTokenMs: 300,
      input: 100,
      cost: 0.25,
    });
    insertCall({
      at: dayAt(n, NOON + 1000),
      decode: 10,
      prefill: 3000,
      firstTokenMs: 100,
      stop: "error",
      cost: 0.5,
    });
    insertCall({
      at: dayAt(n, NOON + 2000),
      decode: 30,
      prefill: 2000,
      firstTokenMs: 200,
      durationMs: 500,
    });
    insertCall({
      at: dayAt(n, NOON + 3000),
      decode: null,
      prefill: null,
      firstTokenMs: null,
      cost: 0.125,
    });
    // qwen / no role / local: one call.
    insertCall({
      at: dayAt(n, NOON + 4000),
      model: "qwen",
      provider: "lmstudio",
      role: null,
      local: 1,
      decode: 70,
      prefill: 500,
      firstTokenMs: 50,
      reasoning: 7,
      cost: 0.5,
    });
  }
  // Inside the window: stay.
  insertCall({ at: dayAt(2, NOON) });
  insertCall({ at: dayAt(0, NOON) });
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-model-days-")));
  timers = [];
  nextId = 0;
  for (const fn of Object.values(log)) fn.mockClear();
});
afterEach(() => {
  server?.close();
  server = undefined;
  rmSync(home, { recursive: true, force: true });
});

describe("model call rollup", () => {
  it("sums rows older than keepDays into daily rows, deletes them, and changes nothing on a second run", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
    await start();
    insertFixture();
    // Each row is a group of its own: it differs from the fixture's first row in the one key field it gives, so a
    // group keyed on fewer fields would merge them and report one row for two sets of metrics.
    insertCall({ at: dayAt(3, NOON - 30_000), model: "haiku" });
    insertCall({ at: dayAt(3, NOON - 29_000), provider: "openai" });
    insertCall({ at: dayAt(3, NOON - 28_000), role: "reviewer" });
    insertCall({ at: dayAt(3, NOON - 27_000), local: 1 });
    // The cutoff itself stays raw; the hour before it is the last hour of the day before.
    insertCall({ at: dayAt(2), provider: "cutoff" });
    insertCall({ at: dayAt(2, -3600_000), provider: "edge" });
    expect(await runPrune()).toEqual([DAY_MS]);

    expect(rawAt()).toEqual([dayAt(2), dayAt(2, NOON), dayAt(0, NOON)]);
    // Percentiles are the nearest rank of the day's samples: a one-call group has no speed to rank, so its speed
    // percentiles are null, and its one first token is both of its first-token percentiles.
    const common = {
      calls: 4,
      errors: 1,
      input: 130,
      cache_read: 4,
      cache_write: 8,
      output: 20,
      reasoning: 0,
      duration_ms: 3500,
      timed_calls: 3,
      cost: 0.875,
      aborted: 0,
      priced_calls: 3,
      decode_p50: 30,
      decode_p90: 40,
      prefill_p50: 2000,
      prefill_p90: 3000,
      first_token_p50: 200,
      first_token_p90: 300,
    };
    const local = {
      calls: 1,
      errors: 0,
      input: 10,
      cache_read: 1,
      cache_write: 2,
      output: 5,
      reasoning: 7,
      duration_ms: 1000,
      timed_calls: 1,
      cost: 0.5,
      aborted: 0,
      priced_calls: 1,
      decode_p50: 70,
      decode_p90: 70,
      prefill_p50: 500,
      prefill_p90: 500,
      first_token_p50: 50,
      first_token_p90: 50,
    };
    // A group of one call with the default tokens: a first token, and no speed to take a percentile of.
    const one = (day: string, over: Record<string, unknown>) => ({
      provider: "anthropic",
      model: "sonnet",
      role: "worker",
      local: 0,
      calls: 1,
      errors: 0,
      input: 10,
      cache_read: 1,
      cache_write: 2,
      output: 5,
      reasoning: 0,
      duration_ms: 1000,
      timed_calls: 1,
      cost: null,
      aborted: 0,
      priced_calls: 0,
      decode_p50: null,
      decode_p90: null,
      prefill_p50: null,
      prefill_p90: null,
      first_token_p50: 100,
      first_token_p90: 100,
      ...over,
      day,
    });
    const cloud = (n: number) => ({
      day: dateOf(n),
      provider: "anthropic",
      model: "sonnet",
      role: "worker",
      local: 0,
      ...common,
    });
    const qwen = (n: number) => ({
      day: dateOf(n),
      provider: "lmstudio",
      model: "qwen",
      role: "",
      local: 1,
      ...local,
    });
    expect(days()).toEqual([
      cloud(4),
      qwen(4),
      one(dateOf(3), { model: "haiku" }),
      one(dateOf(3), { role: "reviewer" }),
      cloud(3),
      one(dateOf(3), { local: 1, priced_calls: 1 }),
      one(dateOf(3), { provider: "edge" }),
      qwen(3),
      one(dateOf(3), { provider: "openai" }),
    ]);

    const rollups = days();
    await runPrune();
    expect(days()).toEqual(rollups);
    expect(rawAt()).toEqual([dayAt(2), dayAt(2, NOON), dayAt(0, NOON)]);
  });

  it("counts aborted and priced calls in a day row, and leaves a day row from before those counts unknown", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
    await start();
    insertCall({ at: dayAt(3, NOON), stop: "aborted", cost: 0.5 });
    insertCall({ at: dayAt(3, NOON + 1000), stop: "error" });
    insertCall({ at: dayAt(3, NOON + 2000), local: 1 });
    // A day row summed before the counts existed, and a late call on its day.
    insertRollup(dateOf(4));
    insertCall({ at: dayAt(4, NOON), stop: "aborted", cost: 0.5 });
    await runPrune();

    expect(days().map((row) => [row.day, row.local, row.aborted, row.priced_calls])).toEqual([
      [dateOf(4), 0, null, null],
      [dateOf(3), 0, 1, 1],
      [dateOf(3), 1, 0, 1],
    ]);
  });

  it("keeps every raw row at keepDays 0, and deletes rollup rows older than modelDays.keepDays", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 0 }, modelDays: { keepDays: 30 } } });
    await start();
    insertFixture();
    insertRollup(dateOf(31));
    insertRollup(dateOf(30));
    await runPrune();

    expect(rawCount()).toBe(12);
    expect(days().map((row) => row.day)).toEqual([dateOf(30)]);
  });

  it("undoes the day whose raw delete fails, keeps an earlier rollup row, and counts it once on retry", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
    await start();
    insertFixture();
    insertRollup(dateOf(4), 7, 0.25);
    const raw = rawAt();
    const id = "block_oldest";
    blockDelete(id, "usage_model_calls", `OLD.started_at < ${dayAt(3)}`);

    expect(await runPrune()).toEqual([DAY_MS]);
    expect(rawAt()).toEqual(raw);
    expect(days().map((row) => [row.day, row.calls])).toEqual([[dateOf(4), 7]]);
    // The undone attempt left the dollars the day row held.
    expect(days()[0]?.cost).toBe(0.25);
    expect(log.error).toHaveBeenCalledWith(
      "Pruning model calls failed",
      expect.objectContaining({ message: expect.stringContaining("blocked") }),
    );

    unblock(id);
    await runPrune();
    expect(days().find((row) => row.day === dateOf(4) && row.model === "sonnet")?.calls).toBe(11);
    // The retry adds the raw rows' cost to what the day row held, once.
    expect(days().find((row) => row.day === dateOf(4) && row.model === "sonnet")?.cost).toBe(1.125);
    expect(days().find((row) => row.day === dateOf(3) && row.model === "sonnet")?.calls).toBe(4);
    expect(rawCount()).toBe(2);
  });

  it("deletes nothing when a keepDays setting is bad, and schedules the next run a day later", async () => {
    const SECRET = "secret-value-123";
    settingsFile({ usage: { modelCalls: { keepDays: 2 }, modelDays: { keepDays: 30 } } });
    await start();
    insertFixture();
    insertRollup(dateOf(400));
    settingsFile({ usage: { modelCalls: { keepDays: SECRET }, modelDays: { keepDays: 30 } } });

    expect(await runPrune()).toEqual([DAY_MS]);
    expect(rawCount()).toBe(12);
    expect(days().map((row) => row.day)).toEqual([dateOf(400)]);
    const [, details] =
      log.error.mock.calls.find(([text]) => text === "Pruning model calls failed") ?? [];
    const message = (details as { message: string }).message;
    expect(message).toContain("usage.modelCalls.keepDays");
    expect(message).toContain(join(home, "settings.json"));
    expect(message).not.toContain(SECRET);
  });

  it("is not touched by retention.days", async () => {
    settingsFile({ retention: { days: 1 }, usage: { modelCalls: { keepDays: 0 } } });
    await start();
    insertCall({ at: dayAt(100, 1000) });
    // Proves the sweep runs at the restart: this outcome row is as old as the others and goes.
    store().run(
      "INSERT INTO usage_outcomes (run_id, workspace_id, agent_id, state, review_rounds, fix_passes, ended_at) VALUES ('old', 'w', 'a', 'done', 0, 0, ?)",
      dayAt(100),
    );
    store().run(
      `INSERT INTO usage_model_days (day, provider, model, role, local, calls, errors, input, cache_read,
        cache_write, output, reasoning, duration_ms, timed_calls)
       VALUES (?, 'p', 'm', '', 0, 1, 0, 1, 0, 0, 1, 0, 1, 0)`,
      dateOf(100),
    );
    stop();
    await start({ firstId: 1000 });
    await waitFor(
      () => store().all("SELECT 1 FROM usage_outcomes").length === 0,
      "the retention sweep",
    );
    expect(store().all("SELECT 1 FROM usage_outcomes")).toEqual([]);
    expect(rawCount()).toBe(1);
    expect(days()).toHaveLength(1);
  });
});
