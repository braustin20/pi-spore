import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentsModule } from "@pi-spore/mod-agents/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import type { Store } from "@pi-spore/module-api";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import {
  ModelsPerformanceResponse,
  ModelTrendResponse,
  parse,
  RunsPerformanceResponse,
} from "@pi-spore/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fakeAttention } from "./fake-attention.js";
import { fakeKanban } from "./fake-kanban.js";
import { fakePipelines } from "./fake-pipelines.js";
import { modelsPerformance, modelTrend } from "./performance.js";
import { createUsageModule } from "./server.js";

/** A Wednesday noon, UTC. */
const START = Date.UTC(2026, 5, 17, 12, 0, 0);
const DAY = 86_400_000;
const MONDAY = Date.UTC(2026, 5, 15);
const SONNET = "anthropic/sonnet";

let server: TestServer;
let home: string;
let pipelines: ReturnType<typeof fakePipelines>;
let kanban: ReturnType<typeof fakeKanban>;

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-performance-")));
  pipelines = fakePipelines();
  kanban = fakeKanban();
  server = await createTestServer(
    [
      pipelines.module,
      kanban.module,
      projectsModule,
      vcsGitModule,
      vcsFolderModule,
      workspacesModule,
      agentsModule,
      fakeAttention,
      createUsageModule({ codexHome: join(home, "no-codex"), agentDir: join(home, "pi-agent") }),
    ],
    { home, startAt: START },
  );
});
afterEach(() => {
  server.close();
  rmSync(home, { recursive: true, force: true });
});

interface Call {
  provider: string;
  model: string;
  agentId: string | null;
  workspaceId: string | null;
  projectId: string | null;
  role: string | null;
  stage: string | null;
  runId: string | null;
  turnId: string | null;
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
  local: number;
  backfilled: number;
  cost: number | null;
}

let nextId = 0;
function insertCall(at: number, over: Partial<Call> = {}) {
  const call: Call = {
    provider: "anthropic",
    model: "sonnet",
    agentId: null,
    workspaceId: null,
    projectId: "p1",
    role: "worker",
    stage: null,
    runId: null,
    turnId: null,
    at,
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
    local: 0,
    backfilled: 0,
    cost: null,
    ...over,
  };
  nextId += 1;
  server.store.run(
    `INSERT INTO usage_model_calls (id, agent_id, workspace_id, project_id, session_file, role, run_id, stage,
      turn_id, turn_kind, provider, model, started_at, first_token_at, ended_at, duration_ms, input, cache_read,
      cache_write, output, reasoning, prefill_tps, decode_tps, stop_reason, local, backfilled, cost)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    `call-${nextId}`,
    call.agentId,
    call.workspaceId,
    call.projectId,
    `session-${nextId}`,
    call.role,
    call.runId,
    call.stage,
    call.turnId,
    call.stage,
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
    call.backfilled,
    call.cost,
  );
}

async function get<T>(path: string, status = 200): Promise<T> {
  const response = await server.request("GET", `/api/usage${path}`);
  expect(response.status).toBe(status);
  return (await response.json()) as T;
}

const models = async (query = "") =>
  parse(ModelsPerformanceResponse, await get(`/models${query}`), "models");

const trend = async (query = "") =>
  parse(
    ModelTrendResponse,
    await get(`/models/${encodeURIComponent(SONNET)}/trend${query}`),
    "trend",
  );

const runs = async (query = "") =>
  parse(RunsPerformanceResponse, await get(`/runs${query}`), "runs");

/** sonnet: three timed calls (one local), one backfilled, one failed before a first token. */
function seedSonnet() {
  const at = START - 5 * DAY;
  insertCall(at, {
    stage: "implement",
    decode: 40,
    prefill: 1000,
    firstTokenMs: 100,
    input: 100,
    cacheRead: 50,
    cacheWrite: 10,
    output: 20,
    reasoning: 5,
    cost: 0.25,
  });
  insertCall(at + 1000, {
    stage: "implement",
    decode: 20,
    prefill: 3000,
    firstTokenMs: 300,
    input: 100,
    cacheRead: 100,
    cacheWrite: 0,
    output: 30,
    reasoning: 0,
    stop: "aborted",
    cost: 0.5,
  });
  insertCall(at + 2000, {
    role: "reviewer",
    stage: "review",
    decode: 30,
    prefill: 2000,
    firstTokenMs: 200,
    input: 10,
    cacheRead: 0,
    cacheWrite: 0,
    output: 10,
    reasoning: 0,
    local: 1,
    cost: 0.9,
  });
  insertCall(at + 3000, {
    role: null,
    firstTokenMs: null,
    backfilled: 1,
    input: 50,
    cacheRead: 0,
    cacheWrite: 0,
    output: 5,
    reasoning: 0,
    cost: 0.125,
  });
  insertCall(at + 4000, {
    role: "reviewer",
    // A name every object already has.
    stage: "constructor",
    firstTokenMs: null,
    input: 10,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    stop: "error",
  });
}

describe("GET /api/usage/models", () => {
  it("sums, ranks, and counts each model's calls, and a filter narrows them", async () => {
    seedSonnet();
    for (let i = 0; i < 3; i++) insertCall(START - DAY, { provider: "openai", model: "gpt" });
    insertCall(START - DAY, { model: "opus" });

    const body = await models();
    expect(body.models.map((m) => `${m.provider}/${m.model}`)).toEqual([
      SONNET,
      "openai/gpt",
      "anthropic/opus",
    ]);
    expect(body.minSample).toBe(10);
    expect(body.oldestRawAt).toBe(START - 5 * DAY);
    expect(body.table.rows).toBe(9);
    expect(body.table.bytes).toBeGreaterThan(0);
    expect(body.models[0]).toEqual({
      provider: "anthropic",
      model: "sonnet",
      local: true,
      calls: 5,
      backfilledCalls: 1,
      timedCalls: 3,
      decodeTps: { p50: 30, p90: 40, n: 3 },
      prefillTps: { p50: 2000, p90: 3000, n: 3 },
      firstTokenMs: { p50: 200, p90: 300, n: 3 },
      tokens: { input: 270, cacheRead: 150, cacheWrite: 10, output: 65, reasoning: 5 },
      cacheShare: 150 / 430,
      stopReasons: { stop: 3, aborted: 1, error: 1 },
      failures: 2,
      // The local row's price does not count; the failed call has none.
      cost: 0.875,
      pricedCalls: 4,
      mix: {
        roles: { worker: 2, reviewer: 2, "(none)": 1 },
        stages: { implement: 2, review: 1, constructor: 1, "(none)": 1 },
      },
    });

    const reviewers = (await models("?role=reviewer")).models;
    expect(reviewers).toHaveLength(1);
    expect(reviewers[0]).toMatchObject({
      calls: 2,
      timedCalls: 1,
      failures: 1,
      mix: { roles: { reviewer: 2 }, stages: { review: 1, constructor: 1 } },
    });
    const sinceLast = await models(`?since=${START - DAY / 2}`);
    expect(sinceLast.models).toHaveLength(0);
    expect(sinceLast.oldestRawAt).toBe(START - 5 * DAY);
  });
});

describe("GET /api/usage/models/:model/trend", () => {
  function seedDays() {
    // Sunday and Monday exist only as rollup rows, as after a prune. Sunday was summed with the aborted and priced
    // counts; Monday before them.
    server.store.run(
      `INSERT INTO usage_model_days (day, provider, model, role, local, calls, errors, input, cache_read,
        cache_write, output, reasoning, duration_ms, timed_calls, cost, aborted, priced_calls)
       VALUES ('2026-06-14', 'anthropic', 'sonnet', 'worker', 0, 5, 1, 10, 0, 0, 5, 0, 5000, 0, 0.5, 2, 4)`,
    );
    server.store.run(
      `INSERT INTO usage_model_days (day, provider, model, role, local, calls, errors, input, cache_read,
        cache_write, output, reasoning, duration_ms, timed_calls, decode_p50, decode_p90, first_token_p50,
        first_token_p90, cost)
       VALUES ('2026-06-15', 'anthropic', 'sonnet', 'worker', 0, 4, 1, 100, 100, 0, 50, 0, 4000, 3, 10, 20,
        200, 400, 1)`,
    );
    // A second Monday row with 1 timed call: the day's percentiles are weighted by timed calls, not averaged.
    server.store.run(
      `INSERT INTO usage_model_days (day, provider, model, role, local, calls, errors, input, cache_read,
        cache_write, output, reasoning, duration_ms, timed_calls, decode_p50, decode_p90)
       VALUES ('2026-06-15', 'anthropic', 'sonnet', 'reviewer', 0, 1, 0, 0, 0, 0, 0, 0, 1000, 1, 48, 58)`,
    );
    insertCall(MONDAY + DAY + 1000, { decode: 20, firstTokenMs: 100, cost: 0.25 });
    insertCall(MONDAY + DAY + 2000, { decode: 40, firstTokenMs: 300, cost: 0.25 });
    insertCall(MONDAY + 2 * DAY + 1000, { decode: 30, firstTokenMs: 200 });
  }

  it("gives a point per day with the rollup's day approximate, and merges them by week", async () => {
    seedDays();

    const days = (await trend()).points;
    expect(days.map((p) => [p.start, p.calls, p.approximate])).toEqual([
      [MONDAY - DAY, 5, true],
      [MONDAY, 5, true],
      [MONDAY + DAY, 2, false],
      [MONDAY + 2 * DAY, 1, false],
    ]);
    // Errors and aborted calls both count; Monday's row has no aborted count, so its failures may be short.
    expect(days[0]).toMatchObject({ failures: 3, failuresExact: true, pricedCalls: 4 });
    expect(days[1]).toMatchObject({
      failures: 1,
      failuresExact: false,
      pricedCalls: 0,
      output: 50,
      cost: 1,
      cacheShare: 0.5,
      // (10 * 3 + 48) / 4 and (20 * 3 + 58) / 4: the plain means would be 29 and 39.
      decodeTps: { p50: 19.5, p90: 29.5, n: 4 },
      prefillTps: { p50: null, p90: null, n: 0 },
      firstTokenMs: { p50: 200, p90: 400, n: 3 },
    });
    expect(days[2]).toMatchObject({
      failuresExact: true,
      pricedCalls: 2,
      output: 10,
      cost: 0.5,
      cacheShare: 2 / 26,
      decodeTps: { p50: 20, p90: 40, n: 2 },
    });

    const weeks = await trend("?bucket=week");
    expect(weeks.bucket).toBe("week");
    // The raw days' decode values (20, 30, 40) weigh 3, the rollup rows 3 and 1: (30 * 3 + 10 * 3 + 48) / 7.
    expect(weeks.points).toEqual([
      expect.objectContaining({ start: MONDAY - 7 * DAY, calls: 5, approximate: true }),
      expect.objectContaining({
        start: MONDAY,
        calls: 8,
        approximate: true,
        decodeTps: { p50: 24, p90: 34, n: 7 },
        firstTokenMs: { p50: 200, p90: 350, n: 6 },
      }),
    ]);

    // The rollup has no project column, so a project filter reads raw rows only.
    expect((await trend("?projectId=p1")).points.map((p) => p.approximate)).toEqual([false, false]);
    expect((await trend("?role=reviewer")).points).toEqual([
      expect.objectContaining({ start: MONDAY, calls: 1, approximate: true }),
    ]);
  });

  it("counts a day once when a prune rolls it up between the raw read and the rollup read", async () => {
    insertCall(MONDAY + DAY + 1000, { cost: 0.25 });
    insertCall(MONDAY + DAY + 2000, { cost: 0.25 });
    const prune = () => {
      const day = [MONDAY + DAY, MONDAY + 2 * DAY];
      server.store.run(
        `INSERT INTO usage_model_days (day, provider, model, role, local, calls, errors, input, cache_read,
          cache_write, output, reasoning, duration_ms, timed_calls, cost)
         SELECT '2026-06-16', provider, model, role, local, COUNT(*), 0, SUM(input), SUM(cache_read),
          SUM(cache_write), SUM(output), SUM(reasoning), SUM(duration_ms), COUNT(first_token_at), SUM(cost)
         FROM usage_model_calls WHERE started_at >= ? AND started_at < ? GROUP BY provider, model, role, local`,
        ...day,
      );
      server.store.run(
        "DELETE FROM usage_model_calls WHERE started_at >= ? AND started_at < ?",
        ...day,
      );
    };
    // The prune lands as the rollup is read: the scan has already counted the day's raw rows.
    const store: Store = {
      migrate: (id, migrations) => server.store.migrate(id, migrations),
      run: (sql, ...params) => server.store.run(sql, ...params),
      get: (sql, ...params) => server.store.get(sql, ...params),
      transaction: (fn) => server.store.transaction(fn),
      all: (sql, ...params) => {
        if (sql.includes("FROM usage_model_days")) prune();
        return server.store.all(sql, ...params);
      },
    };

    const { points } = await modelTrend(
      store,
      { provider: "anthropic", model: "sonnet" },
      {},
      "day",
    );

    expect(points.map((p) => [p.start, p.calls, p.cost, p.approximate])).toEqual([
      [MONDAY + DAY, 2, 0.5, false],
    ]);
  });

  it("fails when a start time is too large for the scan to step past", async () => {
    insertCall(DAY * 2 ** 54);

    await expect(modelsPerformance(server.store, {})).rejects.toThrow("out of range");
  });
});

describe("GET /api/usage/runs", () => {
  it("joins a run's calls to its wall time, worker time, retries, outcome, card, and turns", async () => {
    const RUN = START - DAY;
    const turn = { workspaceId: "ws-1", projectId: "p1", runId: "run-1" };
    insertCall(RUN, {
      ...turn,
      provider: "openai",
      model: "gpt",
      agentId: "worker-1",
      stage: "implement",
      turnId: "t-impl",
      durationMs: 4000,
      input: 100,
      cacheRead: 100,
      cacheWrite: 0,
      output: 50,
      cost: 1,
    });
    insertCall(RUN + 5000, {
      ...turn,
      provider: "openai",
      model: "gpt",
      agentId: "worker-1",
      stage: "implement",
      turnId: "t-impl",
      durationMs: 2000,
      input: 100,
      cacheRead: 0,
      cacheWrite: 100,
      output: 20,
      cost: 0.5,
    });
    insertCall(RUN + 10_000, {
      ...turn,
      model: "opus",
      role: "reviewer",
      agentId: "reviewer-1",
      stage: "review",
      turnId: "t-review",
      durationMs: 3000,
      input: 200,
      cacheRead: 0,
      cacheWrite: 0,
      output: 10,
      cost: 2,
    });
    // A run the pipelines module no longer has.
    insertCall(RUN - DAY, {
      workspaceId: "ws-2",
      runId: "run-2",
      provider: "openai",
      model: "gpt",
      stage: "implement",
      turnId: "t-old",
    });
    // A call outside any run is not a run.
    insertCall(RUN);
    const createdAt = RUN - 1000;
    pipelines.setRun({
      id: "run-1",
      workspaceId: "ws-1",
      pipelineId: "implement",
      name: "slice",
      state: "passed",
      createdAt,
      endedAt: createdAt + 20_000,
      workerAgentId: "worker-1",
      turns: [
        {
          id: "t-review",
          stage: "review",
          round: 1,
          kind: "review",
          agentId: "reviewer-1",
          createdAt: RUN + 10_000,
        },
        {
          id: "t-impl",
          stage: "implement",
          round: 1,
          kind: "task",
          agentId: "worker-1",
          createdAt: RUN,
          attempts: 3,
        },
        {
          id: "t-fix",
          stage: "fix",
          round: 2,
          kind: "fix",
          agentId: "worker-1",
          createdAt: RUN + 15_000,
          attempts: 2,
        },
      ],
    });
    kanban.setCards("ws-1", [{ id: "card-1", title: "Add thing" }]);
    server.store.run(
      `INSERT INTO usage_outcomes (run_id, workspace_id, agent_id, state, verdict, review_rounds, fix_passes,
        ended_at) VALUES ('run-1', 'ws-1', 'worker-1', 'passed', 'approve', 1, 0, ?)`,
      createdAt + 20_000,
    );

    const body = await runs();
    expect(body.runs.map((r) => r.runId)).toEqual(["run-1", "run-2"]);
    expect(body.runs[0]).toEqual({
      runId: "run-1",
      workspaceId: "ws-1",
      projectId: "p1",
      name: "slice",
      pipelineId: "implement",
      state: "passed",
      createdAt,
      endedAt: createdAt + 20_000,
      wallMs: 20_000,
      retries: 3,
      card: { id: "card-1", title: "Add thing" },
      outcome: { state: "passed", verdict: "approve", reviewRounds: 1, fixPasses: 0 },
      calls: 3,
      tokens: { input: 400, cacheRead: 100, cacheWrite: 100, output: 80, reasoning: 0 },
      cacheShare: 1 / 6,
      cost: 3.5,
      pricedCalls: 3,
      models: ["openai/gpt", "anthropic/opus"],
      modelMs: 9000,
      workerModelMs: 6000,
      workerWaitMs: 14_000,
      turns: [
        {
          turnId: "t-impl",
          stage: "implement",
          kind: "task",
          agentId: "worker-1",
          round: 1,
          attempts: 3,
          calls: 2,
          modelMs: 6000,
          tokens: { input: 200, cacheRead: 100, cacheWrite: 100, output: 70, reasoning: 0 },
          cacheShare: 0.25,
          cost: 1.5,
          pricedCalls: 2,
          models: ["openai/gpt"],
        },
        {
          turnId: "t-review",
          stage: "review",
          kind: "review",
          agentId: "reviewer-1",
          round: 1,
          attempts: 1,
          calls: 1,
          modelMs: 3000,
          tokens: { input: 200, cacheRead: 0, cacheWrite: 0, output: 10, reasoning: 0 },
          cacheShare: 0,
          cost: 2,
          pricedCalls: 1,
          models: ["anthropic/opus"],
        },
      ],
    });
    // The entry of a run that is gone keeps its calls and has no run, card, or outcome fields.
    // Its one call has no price: the cost is 0 and `pricedCalls` says why.
    expect(body.runs[1]).toMatchObject({
      runId: "run-2",
      workspaceId: "ws-2",
      calls: 1,
      cost: 0,
      pricedCalls: 0,
    });
    expect(body.runs[1]).not.toHaveProperty("wallMs");
    expect(body.runs[1]).not.toHaveProperty("card");
    expect(body.runs[1]).not.toHaveProperty("outcome");

    expect((await runs("?model=anthropic%2Fopus")).runs.map((r) => r.runId)).toEqual(["run-1"]);
    // The run's other calls stay in the sums of a run found through one model, and no run has this one.
    expect((await runs("?model=anthropic%2Fopus")).runs[0]).toMatchObject({ calls: 3, cost: 3.5 });
    expect((await runs("?model=anthropic%2Fnone")).runs).toEqual([]);
  });
});

describe("filters", () => {
  it("answer 400 naming the bad filter", async () => {
    const bad = async (path: string, code: string, field: string) => {
      const body = await get<{ error: { code: string; message: string } }>(path, 400);
      expect(body.error.code).toBe(code);
      expect(body.error.message).toContain(field);
    };
    await bad("/models?place=moon", "bad_filter", "place");
    await bad("/models?since=-1", "bad_filter", "since");
    await bad("/models/anthropic%2Fsonnet/trend?bucket=hour", "bad_filter", "bucket");
    await bad("/models/sonnet/trend", "bad_model", "provider/model");
    await bad("/runs?model=sonnet", "bad_filter", "model");
    // A filter the route cannot apply is refused, not ignored.
    await bad("/runs?place=local", "bad_filter", "place");
    await bad("/runs?role=worker", "bad_filter", "role");
    await bad("/runs?stage=review", "bad_filter", "stage");
  });
});

describe("a long history", () => {
  it("reads every call, one day at a time, with no cap", async () => {
    const calls = 25_000;
    // Three days; the decode speed of call i is i, so the nearest ranks are known.
    server.store.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO usage_model_calls (id, session_file, provider, model, started_at, first_token_at, ended_at,
        duration_ms, input, cache_read, cache_write, output, reasoning, decode_tps, stop_reason, local)
       SELECT 'big-' || i, 'big-' || i, 'anthropic', 'sonnet', ? - (i % 3) * ? + i, ? - (i % 3) * ? + i + 10,
        ? - (i % 3) * ? + i + 20, 20, 1, 1, 1, 1, 0, i, 'stop', 0 FROM n`,
      calls,
      START,
      DAY,
      START,
      DAY,
      START,
      DAY,
    );

    const [model] = (await models()).models;
    expect(model).toMatchObject({
      calls,
      timedCalls: calls,
      decodeTps: { p50: 12_500, p90: 22_500, n: calls },
      firstTokenMs: { p50: 10, p90: 10, n: calls },
    });
    expect((await trend()).points.map((p) => p.calls)).toEqual([8333, 8334, 8333]);
  });
});
