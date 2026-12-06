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

/** The prune job's timers: the Codex poll's are a minute long. */
// The test clock ticks once per call, so a delay is a few ms short of the one the module asked for.
const delays = () => pruneTimers().map((entry) => Math.round(entry.ms / 1000) * 1000);
const pruneTimers = () => timers.filter((entry) => !entry.cancelled && entry.ms > 60 * 60_000);

async function start() {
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
    { home, startAt: START, timer, log },
  );
  // The run at start has a delay of 0; it schedules the next one.
  const end = Date.now() + 5_000;
  while (pruneTimers().length === 0) {
    if (Date.now() > end) throw new Error("Timed out waiting for the first prune");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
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
    insertCall({ at: dayAt(3, 9000), decode: 99, prefill: 9, firstTokenMs: 999, input: 1000 });
    await runPrune();
    const row = days().find((r) => r.day === dateOf(3) && r.model === "sonnet");
    expect(row).toMatchObject({ calls: 5, input: 1130, timed_calls: 4, decode_p90: 40 });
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

  it.each([-1, "x"])(
    "deletes nothing for a bad value %j and still schedules the next run",
    async (bad) => {
      await start();
      insertFixture();
      settingsFile({ usage: { modelCalls: { keepDays: bad } } });
      expect(await runPrune()).toEqual([DAY_MS]);
      expect(rawCount()).toBe(12);
      expect(days()).toEqual([]);
      expect(log.error).toHaveBeenCalledWith(
        "Pruning model calls failed",
        expect.objectContaining({ message: expect.stringContaining("usage.modelCalls.keepDays") }),
      );
    },
  );

  it("schedules one prune a day, also after a restart", async () => {
    await start();
    expect(delays()).toEqual([DAY_MS]);
    expect(await runPrune()).toEqual([DAY_MS]);
    (server as TestServer).close();
    // The same home: the first server's job is stored and must give way to the new one.
    await start();
    const open = store().all<{ n: number }>(
      "SELECT COUNT(*) AS n FROM core_jobs WHERE kind = 'usage.model-calls-prune' AND state NOT IN ('done', 'cancelled')",
    )[0]?.n;
    expect(open).toBe(1);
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
    (server as TestServer).close();
    await start();
    expect(store().all("SELECT 1 FROM usage_outcomes")).toEqual([]);
    expect(rawCount()).toBe(1);
    expect(days()).toHaveLength(1);
  });
});
