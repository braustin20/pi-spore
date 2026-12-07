import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRouterStats } from "@pi-spore/router";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MODEL_CALLS_MIGRATION } from "./model-calls.js";
import { writeRouterStats } from "./router-stats.js";

/** A Wednesday noon, UTC. */
const START = Date.UTC(2026, 5, 17, 12, 0, 0);
const DAY = 86_400_000;
const LOCAL = { provider: "unraid", model: "qwen-flash" };
/** A local model that runs only small calls. */
const SMALL = { provider: "unraid", model: "qwen-tiny" };
const CLOUD = { provider: "anthropic", model: "sonnet" };

let server: TestServer;
let home: string;

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-router-stats-")));
  server = await createTestServer([], { home, startAt: START });
  server.store.migrate("usage", [MODEL_CALLS_MIGRATION]);
});
afterEach(() => {
  server.close();
  rmSync(home, { recursive: true, force: true });
});

interface Call {
  provider: string;
  model: string;
  at: number;
  firstTokenMs: number | null;
  input: number;
  cacheWrite: number;
  local: number;
  backfilled: number;
}

let nextId = 0;
function insertCall(over: Partial<Call> = {}) {
  const call: Call = {
    provider: LOCAL.provider,
    model: LOCAL.model,
    at: START - DAY,
    firstTokenMs: 4000,
    input: 6000,
    cacheWrite: 0,
    local: 1,
    backfilled: 0,
    ...over,
  };
  nextId += 1;
  server.store.run(
    `INSERT INTO usage_model_calls (id, project_id, session_file, provider, model, started_at, first_token_at,
      ended_at, duration_ms, input, cache_read, cache_write, output, reasoning, stop_reason, local, backfilled)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    `call-${nextId}`,
    "p1",
    `session-${nextId}`,
    call.provider,
    call.model,
    call.at,
    call.firstTokenMs === null ? null : call.at + call.firstTokenMs,
    call.at + 10_000,
    10_000,
    call.input,
    1,
    call.cacheWrite,
    5,
    0,
    "stop",
    call.local,
    call.backfilled,
  );
}

describe("writeRouterStats", () => {
  it("sums the live cold calls of the window, per local model", async () => {
    insertCall({ at: START - 2 * DAY, input: 6000, cacheWrite: 1000, firstTokenMs: 4000 });
    insertCall({ at: START - DAY, input: 5000, cacheWrite: 0, firstTokenMs: 3500 });
    // Under the cold size, so this model has no cold calls and stays out of the file.
    insertCall({ ...SMALL, at: START - 3 * DAY, input: 1000 });
    // Read back from the session files: no first token to measure.
    insertCall({ at: START - 2 * DAY, input: 60_000, firstTokenMs: null, backfilled: 1 });
    insertCall({ at: START - 8 * DAY, input: 40_000, firstTokenMs: 30_000 });
    insertCall({ ...CLOUD, at: START - DAY, input: 40_000, firstTokenMs: 1000, local: 0 });

    await writeRouterStats(server.store, home, START);

    expect(await readRouterStats(home)).toEqual({
      writtenAt: START,
      models: {
        [`${LOCAL.provider}/${LOCAL.model}`]: {
          coldPrefill: { calls: 2, tokens: 12_000, ms: 7_500 },
        },
      },
    });
  });
});
