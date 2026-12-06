import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { agentsModule } from "@pi-spore/mod-agents/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import type { JobTimer } from "@pi-spore/module-api";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeAttention } from "./fake-attention.js";
import { fakePipelines } from "./fake-pipelines.js";
import { DAY_MS, keepCutoff } from "./model-calls.js";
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
    ...over,
  };
  nextId += 1;
  store().run(
    `INSERT INTO usage_model_calls (id, session_file, role, provider, model, started_at, first_token_at, ended_at,
      duration_ms, input, cache_read, cache_write, output, reasoning, prefill_tps, decode_tps, stop_reason, local)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
  );
}

const insertRollup = (day: string, over: { calls?: number; model?: string } = {}) =>
  store().run(
    `INSERT INTO usage_model_days (day, provider, model, role, local, calls, errors, input, cache_read,
      cache_write, output, reasoning, duration_ms, timed_calls)
     VALUES (?, 'anthropic', ?, 'worker', 0, ?, 0, 1, 0, 0, 1, 0, 1, 0)`,
    day,
    over.model ?? "sonnet",
    over.calls ?? 1,
  );

/** Makes SQLite refuse a delete, so a test can break one step of a prune. */
const blockDelete = (
  name: string,
  table: string,
  when: string,
  action = "RAISE(ABORT, 'blocked')",
) =>
  store().run(
    `CREATE TRIGGER ${name} BEFORE DELETE ON ${table} FOR EACH ROW WHEN ${when} BEGIN SELECT ${action}; END`,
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

/** Rows for the rollup test: two days, two models, two roles, local and cloud, errors, no first token. */
function insertFixture() {
  for (const n of [3, 4]) {
    // sonnet / worker / cloud: four calls, one error, one without first token.
    insertCall({ at: dayAt(n, 1000), decode: 40, prefill: 1000, firstTokenMs: 300, input: 100 });
    insertCall({ at: dayAt(n, 2000), decode: 10, prefill: 3000, firstTokenMs: 100, stop: "error" });
    insertCall({
      at: dayAt(n, 3000),
      decode: 30,
      prefill: 2000,
      firstTokenMs: 200,
      durationMs: 500,
    });
    insertCall({ at: dayAt(n, 4000), decode: null, prefill: null, firstTokenMs: null });
    // qwen / no role / local: one call.
    insertCall({
      at: dayAt(n, 5000),
      model: "qwen",
      provider: "lmstudio",
      role: null,
      local: 1,
      decode: 70,
      prefill: 500,
      firstTokenMs: 50,
      reasoning: 7,
    });
  }
  // Inside the window: stay.
  insertCall({ at: dayAt(2, 1000) });
  insertCall({ at: dayAt(0, 1000) });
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

describe("keepCutoff", () => {
  it("is undefined for 0 and the UTC midnight keepDays before today otherwise", () => {
    expect(keepCutoff(START, 0)).toBeUndefined();
    expect(keepCutoff(START, 180)).toBe(TODAY - 180 * DAY_MS);
    expect(keepCutoff(TODAY, 1)).toBe(TODAY - DAY_MS);
    expect(keepCutoff(TODAY + DAY_MS - 1, 1)).toBe(TODAY - DAY_MS);
  });
});

describe("model call rollup (ADR 0207)", () => {
  it("sums rows older than keepDays into daily rows and deletes them", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
    await start();
    insertFixture();
    expect(await runPrune()).toEqual([DAY_MS]);

    expect(rawAt()).toEqual([dayAt(2, 1000), dayAt(0, 1000)]);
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
      decode_p50: 70,
      decode_p90: 70,
      prefill_p50: 500,
      prefill_p90: 500,
      first_token_p50: 50,
      first_token_p90: 50,
    };
    const rows = (n: number) => [
      {
        day: dateOf(n),
        provider: "anthropic",
        model: "sonnet",
        role: "worker",
        local: 0,
        ...common,
      },
      { day: dateOf(n), provider: "lmstudio", model: "qwen", role: "", local: 1, ...local },
    ];
    expect(days()).toEqual([...rows(4), ...rows(3)]);
    expect(log.info).toHaveBeenCalledWith("Model calls rolled up", {
      days: 2,
      rows: 10,
      groups: 4,
    });
  });

  it("takes percentiles by nearest rank", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
    await start();
    for (let i = 1; i <= 10; i++)
      insertCall({ at: dayAt(3, i * 1000), decode: i, prefill: 11 - i });
    await runPrune();
    expect(days()[0]).toMatchObject({
      decode_p50: 5,
      decode_p90: 9,
      prefill_p50: 5,
      prefill_p90: 9,
    });
  });

  it("changes nothing on a second run", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
    await start();
    insertFixture();
    await runPrune();
    const rollups = days();
    const raw = rawAt();
    log.info.mockClear();
    await runPrune();
    expect(days()).toEqual(rollups);
    expect(rawAt()).toEqual(raw);
    expect(log.info).not.toHaveBeenCalled();
  });

  it("adds a late row to the day's existing rollup and keeps its percentiles", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
    await start();
    insertFixture();
    await runPrune();
    const percentiles = (row: Record<string, unknown> | undefined) => ({
      decode: [row?.decode_p50, row?.decode_p90],
      prefill: [row?.prefill_p50, row?.prefill_p90],
      firstToken: [row?.first_token_p50, row?.first_token_p90],
    });
    const find = () => days().find((r) => r.day === dateOf(3) && r.model === "sonnet");
    const before = percentiles(find());
    expect(before.decode).toEqual([30, 40]);
    insertCall({
      at: dayAt(3, 9000),
      decode: 999,
      prefill: 9999,
      firstTokenMs: 99_999,
      input: 1000,
    });
    await runPrune();
    const row = find();
    expect(row).toMatchObject({ calls: 5, input: 1130, timed_calls: 4 });
    expect(percentiles(row)).toEqual(before);
    expect(rawCount()).toBe(2);
  });

  it("keeps every raw row and writes no rollup when keepDays is 0", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 0 } } });
    await start();
    insertFixture();
    await runPrune();
    expect(rawCount()).toBe(12);
    expect(days()).toEqual([]);
  });

  it("keeps rows of the last 180 days by default", async () => {
    await start();
    insertCall({ at: dayAt(179, 1000) });
    insertCall({ at: dayAt(181, 1000) });
    await runPrune();
    expect(rawAt()).toEqual([dayAt(179, 1000)]);
    expect(days().map((row) => row.day)).toEqual([dateOf(181)]);
  });

  it("deletes rollup rows older than modelDays.keepDays, and keeps all at 0", async () => {
    const rollup = (day: string) =>
      store().run(
        `INSERT INTO usage_model_days (day, provider, model, role, local, calls, errors, input, cache_read,
          cache_write, output, reasoning, duration_ms, timed_calls)
         VALUES (?, 'p', 'm', '', 0, 1, 0, 1, 0, 0, 1, 0, 1, 0)`,
        day,
      );
    settingsFile({ usage: { modelDays: { keepDays: 30 } } });
    await start();
    for (const n of [31, 30, 29]) rollup(dateOf(n));
    await runPrune();
    expect(days().map((row) => row.day)).toEqual([dateOf(30), dateOf(29)]);
    expect(log.info).toHaveBeenCalledWith("Model day rollups deleted", { rows: 1 });

    settingsFile({ usage: { modelDays: { keepDays: 0 } } });
    rollup(dateOf(400));
    await runPrune();
    expect(days()).toHaveLength(3);
  });

  it("schedules the next prune a day after each run", async () => {
    await start();
    expect(delays()).toEqual([DAY_MS]);
    expect(await runPrune()).toEqual([DAY_MS]);
    expect(await runPrune()).toEqual([DAY_MS]);
  });

  it("replaces the stored job at a restart, prunes at once, and schedules one next run", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
    await start();
    const oldJob = store().all<{ id: string }>(
      "SELECT id FROM core_jobs WHERE kind = 'usage.model-calls-prune'",
    );
    expect(oldJob).toHaveLength(1);
    insertCall({ at: dayAt(3, 1000) });
    stop();

    await start({
      firstId: 1000,
      until: () => rawCount() === 0 && pruneTimers().length > 0,
    });
    expect(days()).toHaveLength(1);
    const jobs = store().all<{ id: string; state: string }>(
      "SELECT id, state FROM core_jobs WHERE kind = 'usage.model-calls-prune'",
    );
    expect(jobs.find((job) => job.id === oldJob[0]?.id)?.state).toBe("cancelled");
    expect(jobs.filter((job) => job.state !== "cancelled" && job.state !== "done")).toHaveLength(1);
    expect(delays()).toEqual([DAY_MS]);
  });

  it("is not touched by retention.days", async () => {
    settingsFile({ retention: { days: 1 }, usage: { modelCalls: { keepDays: 0 } } });
    // Start well past the retention limit of the rows below.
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
  it("keys a group by provider, model, role, and local one at a time", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
    await start();
    const base = { provider: "p1", model: "m1", role: "r1" as string | null, local: 0 };
    const variants = [
      base,
      { ...base, provider: "p2" },
      { ...base, model: "m2" },
      { ...base, role: "r2" },
      { ...base, role: null },
      { ...base, local: 1 },
    ];
    for (const [i, variant] of variants.entries()) {
      insertCall({ at: dayAt(3, 2000 * i + 1000), ...variant });
      insertCall({ at: dayAt(3, 2000 * i + 2000), ...variant });
    }
    await runPrune();
    const keys = days().map((row) => [row.provider, row.model, row.role, row.local, row.calls]);
    expect(keys).toEqual([
      ["p1", "m1", "", 0, 2],
      ["p1", "m1", "r1", 0, 2],
      ["p1", "m1", "r1", 1, 2],
      ["p1", "m1", "r2", 0, 2],
      ["p1", "m2", "r1", 0, 2],
      ["p2", "m1", "r1", 0, 2],
    ]);
  });

  it("leaves a percentile NULL without samples, each of the three on its own", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
    await start();
    const at = (ms: number) => dayAt(3, ms);
    // untimed: no first token, no speeds.
    insertCall({ at: at(1000), model: "untimed", firstTokenMs: null, decode: null, prefill: null });
    insertCall({ at: at(2000), model: "untimed", firstTokenMs: null, decode: null, prefill: null });
    // decode only: prefill has no sample.
    insertCall({ at: at(3000), model: "decode-only", decode: 12, prefill: null });
    // prefill only: decode has no sample, though the call has a first token.
    insertCall({
      at: at(4000),
      model: "prefill-only",
      decode: null,
      prefill: 34,
      firstTokenMs: 40,
    });
    await runPrune();
    const row = (model: string) => days().find((r) => r.model === model);
    expect(row("untimed")).toMatchObject({
      calls: 2,
      timed_calls: 0,
      decode_p50: null,
      decode_p90: null,
      prefill_p50: null,
      prefill_p90: null,
      first_token_p50: null,
      first_token_p90: null,
    });
    expect(row("decode-only")).toMatchObject({
      timed_calls: 1,
      decode_p50: 12,
      prefill_p50: null,
      prefill_p90: null,
      first_token_p50: 100,
    });
    expect(row("prefill-only")).toMatchObject({
      timed_calls: 1,
      decode_p50: null,
      decode_p90: null,
      prefill_p50: 34,
      first_token_p90: 40,
    });
  });

  it("counts only stop reason error as an error", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
    await start();
    for (const [i, stop] of ["stop", "length", "toolUse", "aborted", "error"].entries()) {
      insertCall({ at: dayAt(3, 1000 + i), stop });
    }
    await runPrune();
    expect(days()[0]).toMatchObject({ calls: 5, errors: 1 });
  });

  it("rolls up a row just before the cutoff and keeps one at it", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
    await start();
    const cutoff = dayAt(2);
    insertCall({ at: cutoff - 1 });
    insertCall({ at: cutoff });
    await runPrune();
    expect(rawAt()).toEqual([cutoff]);
    expect(days().map((row) => row.day)).toEqual([dateOf(3)]);
  });

  it("rolls up each populated day across empty ones", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
    await start();
    insertCall({ at: dayAt(40, 1000) });
    insertCall({ at: dayAt(5, 1000) });
    await runPrune();
    expect(days().map((row) => row.day)).toEqual([dateOf(40), dateOf(5)]);
    expect(log.info).toHaveBeenCalledWith("Model calls rolled up", { days: 2, rows: 2, groups: 2 });
  });

  it("rolls up a row at a later run, when the day has aged past the window", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
    await start();
    insertCall({ at: dayAt(2, 1000) });
    await runPrune();
    expect(rawCount()).toBe(1);
    stop();
    // A day later the same row is three days old.
    await start({
      startAt: START + DAY_MS,
      firstId: 1000,
      until: () => rawCount() === 0 && pruneTimers().length > 0,
    });
    expect(days().map((row) => row.day)).toEqual([dateOf(2)]);
  });

  it("keeps a row too old for a Date, and still rolls up the days after it", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
    await start();
    insertCall({ at: -8.65e15 });
    insertCall({ at: dayAt(3, 1000) });
    await runPrune();
    expect(rawAt()).toEqual([-8.65e15]);
    expect(days().map((row) => row.day)).toEqual([dateOf(3)]);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("accepts 100 years of rollups, the most a Date can place, and rejects more", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 36_500 }, modelDays: { keepDays: 36_500 } } });
    await start();
    insertRollup(dateOf(36_501));
    insertRollup(dateOf(36_500), { model: "kept" });
    await runPrune();
    expect(log.error).not.toHaveBeenCalled();
    expect(days().map((row) => row.day)).toEqual([dateOf(36_500)]);

    settingsFile({ usage: { modelDays: { keepDays: 36_501 } } });
    await runPrune();
    expect(log.error).toHaveBeenCalledWith(
      "Pruning model calls failed",
      expect.objectContaining({ message: expect.stringContaining("usage.modelDays.keepDays") }),
    );
  });

  it("starts from a database that has only raw rows and keeps them", async () => {
    settingsFile({ usage: { modelCalls: { keepDays: 0 } } });
    await start();
    insertFixture();
    const raw = rawAt();
    const database = (server as TestServer).paths.database;
    stop();
    // Back to the state before this migration.
    const old = new DatabaseSync(database);
    old.exec(
      "DROP TABLE usage_model_days; DROP INDEX usage_model_calls_started; DELETE FROM core_migrations WHERE module = 'usage' AND version = 3",
    );
    old.close();

    await start({ firstId: 1000 });
    expect(rawAt()).toEqual(raw);
    expect(days()).toEqual([]);
    expect(
      store().all("SELECT 1 FROM sqlite_master WHERE name = 'usage_model_calls_started'"),
    ).toHaveLength(1);
  });

  describe("when a step fails", () => {
    const failed = (text: string) =>
      expect(log.error).toHaveBeenCalledWith(
        "Pruning model calls failed",
        expect.objectContaining({ message: expect.stringContaining(text) }),
      );

    it("undoes the day whose raw delete fails, keeps an earlier rollup row, and counts it once on retry", async () => {
      settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
      await start();
      insertFixture();
      insertRollup(dateOf(4), { calls: 7 });
      const raw = rawAt();
      const id = "block_oldest";
      blockDelete(id, "usage_model_calls", `OLD.started_at < ${dayAt(3)}`);

      expect(await runPrune()).toEqual([DAY_MS]);
      expect(rawAt()).toEqual(raw);
      expect(days().map((row) => [row.day, row.calls])).toEqual([[dateOf(4), 7]]);
      failed("blocked");
      expect(log.info).not.toHaveBeenCalledWith("Model calls rolled up", expect.anything());

      unblock(id);
      await runPrune();
      expect(days().find((row) => row.day === dateOf(4) && row.model === "sonnet")?.calls).toBe(11);
      expect(days().find((row) => row.day === dateOf(3) && row.model === "sonnet")?.calls).toBe(4);
      expect(rawCount()).toBe(2);
    });

    it("keeps the day that committed when the next one fails, and reports it", async () => {
      settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
      await start();
      insertFixture();
      blockDelete("block_second", "usage_model_calls", `OLD.started_at >= ${dayAt(3)}`);

      expect(await runPrune()).toEqual([DAY_MS]);
      expect(days().map((row) => row.day)).toEqual([dateOf(4), dateOf(4)]);
      expect(rawCount()).toBe(5 + 2);
      expect(log.info).toHaveBeenCalledWith("Model calls rolled up", {
        days: 1,
        rows: 5,
        groups: 2,
      });
      failed("blocked");

      unblock("block_second");
      await runPrune();
      expect(days().map((row) => [row.day, row.calls])).toEqual([
        [dateOf(4), 4],
        [dateOf(4), 1],
        [dateOf(3), 4],
        [dateOf(3), 1],
      ]);
    });

    it("undoes the day when the delete removes fewer rows than were summed", async () => {
      settingsFile({ usage: { modelCalls: { keepDays: 2 } } });
      await start();
      insertFixture();
      const raw = rawAt();
      // One row of the oldest day (call-6) survives the delete without an error.
      blockDelete("skip_one", "usage_model_calls", "OLD.id = 'call-6'", "RAISE(IGNORE)");

      await runPrune();
      expect(days()).toEqual([]);
      expect(rawAt()).toEqual(raw);
      failed("read 5 model calls but deleted 4");

      unblock("skip_one");
      await runPrune();
      expect(days().map((row) => row.calls)).toEqual([4, 1, 4, 1]);
    });

    it("keeps the raw rollup it made when the old rollup rows cannot be deleted", async () => {
      settingsFile({ usage: { modelCalls: { keepDays: 2 }, modelDays: { keepDays: 30 } } });
      await start();
      insertFixture();
      insertRollup(dateOf(400));
      blockDelete("block_days", "usage_model_days", "1");

      expect(await runPrune()).toEqual([DAY_MS]);
      expect(rawCount()).toBe(2);
      expect(days()).toHaveLength(5);
      failed("blocked");
      expect(log.info).toHaveBeenCalledWith("Model calls rolled up", {
        days: 2,
        rows: 10,
        groups: 4,
      });
    });
  });

  describe("a bad setting", () => {
    const SECRET = "secret-value-123";
    const good = { modelCalls: { keepDays: 2 }, modelDays: { keepDays: 30 } };
    const cases: [string, object][] = [
      ["usage.modelCalls.keepDays", { ...good, modelCalls: { keepDays: -1 } }],
      ["usage.modelCalls.keepDays", { ...good, modelCalls: { keepDays: SECRET } }],
      ["usage.modelDays.keepDays", { ...good, modelDays: { keepDays: -1 } }],
      ["usage.modelDays.keepDays", { ...good, modelDays: { keepDays: SECRET } }],
      ["usage.modelDays.keepDays", { ...good, modelDays: { keepDays: 1.5 } }],
    ];

    it.each(cases)(
      "for %s deletes nothing from either table, and the next run works once the file is fixed",
      async (key, bad) => {
        await start();
        insertFixture();
        insertRollup(dateOf(400));
        settingsFile({ usage: bad });

        expect(await runPrune()).toEqual([DAY_MS]);
        expect(rawCount()).toBe(12);
        expect(days().map((row) => row.day)).toEqual([dateOf(400)]);
        const [, details] =
          log.error.mock.calls.find(([text]) => text === "Pruning model calls failed") ?? [];
        const message = (details as { message: string }).message;
        expect(message).toContain(key);
        expect(message).toContain(join(home, "settings.json"));
        expect(message).not.toContain(SECRET);

        settingsFile({ usage: good });
        await runPrune();
        expect(rawCount()).toBe(2);
        expect(days().map((row) => row.day)).toEqual([dateOf(4), dateOf(4), dateOf(3), dateOf(3)]);
      },
    );
  });
});
