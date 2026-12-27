import {
  type AssistantMessage,
  type Context,
  createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  SessionBeforeCompactResult,
  UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { registerProjectCompaction } from "./compaction.js";

const model = {
  provider: "fixture",
  id: "selected",
  reasoning: true,
  contextWindow: 64_000,
  maxTokens: 8192,
};
const text = `## Current request
Verify test coverage
## Decisions and constraints
None
## Open work and next steps
Await decision; effects unknown
## Records to consult
card-7 / run-3`;
const response: AssistantMessage = {
  role: "assistant",
  api: "fixture",
  provider: model.provider,
  model: model.id,
  timestamp: 1,
  content: [{ type: "text", text }],
  stopReason: "stop",
  usage: {
    input: 5,
    output: 2,
    totalTokens: 7,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
  },
};
const user = (content: string) => ({ role: "user", content, timestamp: 1 });
const preparation = {
  previousSummary: "old ".repeat(10_000),
  messagesToSummarize: [
    user("stale permission"),
    {
      role: "toolResult",
      content: [{ type: "text", text: `${"x".repeat(5000)}hidden suffix` }],
      timestamp: 1,
    },
  ],
  isSplitTurn: true,
  turnPrefixMessages: [user("correction: inspect card-7 / run-3")],
  firstKeptEntryId: "cut",
  tokensBefore: 53_000,
  fileOps: { read: new Set(["a", "b"]), edited: new Set(["b"]), written: new Set(["c"]) },
};

function fixture() {
  type Handler = (event: unknown, ctx: unknown) => Promise<SessionBeforeCompactResult | undefined>;
  const handlers = new Map<string, Handler>();
  const appendUsage = vi.fn<(record: UsageRecord) => void>();
  const notify = vi.fn();
  const controller = new AbortController();
  const results: Partial<AssistantMessage>[] = [];
  const streamSimple = vi.fn((_model: unknown, _context: Context, _options: unknown) => {
    const stream = createAssistantMessageEventStream();
    stream.end({ ...response, ...results.shift() });
    return stream;
  });
  const ctx = {
    model,
    thinkingLevel: "high",
    modelRegistry: { getAvailable: () => [model], streamSimple },
    ui: { notify },
  };
  registerProjectCompaction(
    {
      on: (name: string, handler: Handler) => handlers.set(name, handler),
      getSettings: () => ({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 5 } }),
      appendUsage,
    } as unknown as ExtensionAPI,
    async () => {},
  );
  const emit = (name: string, event = {}) => handlers.get(name)?.(event, ctx);
  const compact = (overrides = {}) =>
    emit("session_before_compact", {
      reason: "manual",
      signal: controller.signal,
      preparation,
      branchEntries: [{ type: "message", id: "cut", message: user("retained tail") }],
      ...overrides,
    });
  return { appendUsage, notify, controller, results, streamSimple, emit, compact };
}

afterEach(() => {
  vi.useRealTimers();
});

it("rewrites a long split history at Pi's cut and bounds the whole handoff in Unicode code points", async () => {
  const { compact, emit, streamSimple, results, notify } = fixture();
  const first = (await compact())?.compaction;
  expect(first).toMatchObject({
    firstKeptEntryId: "cut",
    tokensBefore: 53_000,
    usage: response.usage,
    details: { readFiles: ["a"], modifiedFiles: ["b", "c"] },
  });
  expect(first?.summary).toContain("card-7 / run-3");
  expect(first?.summary).toContain("not permission");
  expect(first?.summary).toContain("project_status");
  const input = JSON.stringify(streamSimple.mock.calls[0]?.[1]);
  expect(input).toContain(preparation.previousSummary);
  expect(input).toContain("stale permission");
  expect(input).toContain("correction: inspect");
  expect(input).not.toMatch(/retained tail|hidden suffix/);
  await emit("session_compact");
  const atLimit = text + "🌐".repeat(12_000 - Array.from(first?.summary ?? "").length);
  results.push(
    { content: [{ type: "text", text: atLimit }] },
    { content: [{ type: "text", text: `${atLimit}🌐` }] },
  );
  const next = await compact({ preparation: { ...preparation, previousSummary: first?.summary } });
  expect(Array.from(next?.compaction?.summary ?? "")).toHaveLength(12_000);
  expect(JSON.stringify(streamSimple.mock.calls[1]?.[1])).not.toContain(
    preparation.previousSummary,
  );
  await emit("session_compact");
  expect(await compact()).toEqual({ cancel: true });
  expect(
    await compact({ preparation: { ...preparation, previousSummary: "x".repeat(300_000) } }),
  ).toBeUndefined();
  expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("native Pi"), "warning");
  expect(streamSimple).toHaveBeenCalledTimes(3);
});

it("cancels incomplete responses once across automatic checks and restart, allowing new work", async () => {
  const f = fixture();
  f.notify.mockImplementation(() => {
    throw new Error("offline");
  });
  const invalid: Partial<AssistantMessage>[] = [
    { content: [] },
    { content: [{ type: "text", text: "## Current request\nOnly" }] },
    { stopReason: "length" },
    { stopReason: "error", errorMessage: "503 partial" },
    { content: [...response.content, { type: "toolCall", name: "read", id: "t", arguments: {} }] },
  ];
  for (const [index, result] of invalid.entries()) {
    f.results.push(result);
    const branchEntries = [{ type: "message", id: `m${index}`, message: user("new work") }];
    expect(await f.compact({ reason: "threshold", branchEntries })).toEqual({ cancel: true });
    expect(await f.compact({ reason: "overflow" })).toEqual({ cancel: true });
    await f.emit("agent_settled");
  }
  expect(f.streamSimple).toHaveBeenCalledTimes(invalid.length);
  expect(f.appendUsage).toHaveBeenCalledTimes(invalid.length);
  const restarted = fixture();
  const branchEntries = [{ type: "usage", ...f.appendUsage.mock.calls.at(-1)?.[0] }];
  expect(await restarted.compact({ reason: "threshold", branchEntries })).toEqual({ cancel: true });
  expect(restarted.streamSimple).not.toHaveBeenCalled();
  const next = await restarted.compact({
    reason: "threshold",
    branchEntries: [...branchEntries, { type: "message", message: user("new work") }],
  });
  expect(next?.compaction).toBeDefined();
  expect(restarted.streamSimple).toHaveBeenCalledTimes(1);
});

it("accounts for transient attempts, late cancellation and abort during backoff without falling through", async () => {
  vi.useFakeTimers();
  const transient: Partial<AssistantMessage> = {
    stopReason: "error",
    errorMessage: "503 busy",
    content: [],
  };
  const f = fixture();
  f.results.push(transient);
  const result = f.compact();
  await vi.runAllTimersAsync();
  expect((await result)?.compaction?.usage).toEqual(response.usage);
  expect(f.streamSimple).toHaveBeenCalledTimes(2);
  expect(f.streamSimple).toHaveBeenCalledWith(
    model,
    expect.anything(),
    expect.objectContaining({ reasoning: "high", signal: f.controller.signal }),
  );
  expect(f.appendUsage).toHaveBeenCalledTimes(1);
  await f.emit("session_compact_failed");
  expect(f.appendUsage).toHaveBeenCalledTimes(2);
  const abort = fixture();
  abort.results.push(transient);
  const cancelled = abort.compact();
  await vi.advanceTimersByTimeAsync(1);
  abort.controller.abort();
  expect(await cancelled).toEqual({ cancel: true });
  expect(abort.streamSimple).toHaveBeenCalledTimes(1);
  expect(abort.appendUsage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ usage: response.usage }),
  );
  f.appendUsage.mockImplementation(() => {
    throw new Error("unavailable");
  });
  f.results.push(transient);
  expect(await f.compact()).toEqual({ cancel: true });
  expect(await f.compact({ reason: "threshold" })).toEqual({ cancel: true });
  expect(f.streamSimple).toHaveBeenCalledTimes(3);
});
