import type { Agent } from "@pi-spore/shared";
import { describe, expect, it } from "vitest";
import { activity, emptyPage, reducePage, routedModel } from "./page-state.js";

const agent: Agent = {
  id: "A",
  workspaceId: "W",
  role: "orchestrator",
  kind: "worker",
  active: true,
  status: "idle",
  statusSince: 0,
  createdAt: 1,
};
const snapshot = {
  type: "snapshot",
  agent,
  model: { provider: "p", id: "m" },
  thinkingLevel: "high",
  dialogs: [],
  chat: {
    messages: [{ role: "user", content: "hi", timestamp: 1 }],
    running: [],
    queue: { steering: [], followUp: [] },
    busy: false,
  },
};

describe("reducePage", () => {
  it("takes a snapshot whole, then applies Pi events to the chat", () => {
    let state = reducePage(emptyPage(), snapshot);
    state = reducePage(state, { type: "pi", event: { type: "agent_start" } });
    expect(state.agent).toEqual(agent);
    expect(state.model).toEqual({ provider: "p", id: "m" });
    expect(state.chat.messages).toHaveLength(1);
    expect(state.chat.busy).toBe(true);
  });

  it("takes helper runs from a snapshot and from children events", () => {
    const run = { id: "r1", label: "scout", state: "running", steps: [] };
    let state = reducePage(emptyPage(), { ...snapshot, children: [run] });
    expect(state.children).toEqual([run]);
    state = reducePage(state, { type: "children", children: [] });
    expect(state.children).toEqual([]);
    // A snapshot from an older server has none.
    expect(reducePage(state, snapshot).children).toEqual([]);
  });

  it("takes a changed title or active flag from an agent event", () => {
    let state = reducePage(emptyPage(), snapshot);
    state = reducePage(state, { type: "agent", agent: { ...agent, active: false, title: "Old" } });
    expect(state.agent).toMatchObject({ active: false, title: "Old" });
    expect(state.chat.messages).toHaveLength(1);
  });

  it("sets and clears the error with the status", () => {
    let state = reducePage(emptyPage(), snapshot);
    state = reducePage(state, { type: "status", status: "failed", error: "boom" });
    expect(state.agent).toMatchObject({ status: "failed", error: "boom" });
    state = reducePage(state, { type: "status", status: "idle" });
    expect(state.agent?.status).toBe("idle");
    expect(state.agent?.error).toBeUndefined();
  });

  it("keeps the time of the status change, so the working count survives a reload", () => {
    const state = reducePage(reducePage(emptyPage(), snapshot), {
      type: "status",
      status: "busy",
      since: 1_234,
    });
    expect(state.agent).toMatchObject({ status: "busy", statusSince: 1_234 });
  });

  it("opens and closes dialogs, keeps the latest notices, and updates model and stats", () => {
    let state = reducePage(emptyPage(), snapshot);
    state = reducePage(state, {
      type: "dialog",
      dialog: { id: "d1", method: "confirm", title: "Go?" },
    });
    expect(state.dialogs.map((dialog) => dialog.id)).toEqual(["d1"]);
    state = reducePage(state, { type: "dialog_closed", dialogId: "d1" });
    expect(state.dialogs).toEqual([]);

    for (let i = 0; i < 7; i++)
      state = reducePage(state, { type: "notice", level: "warning", message: `n${i}` });
    expect(state.notices.map((notice) => notice.message)).toEqual(["n2", "n3", "n4", "n5", "n6"]);

    state = reducePage(state, {
      type: "model",
      model: { provider: "p", id: "m2" },
      thinkingLevel: "low",
    });
    expect(state).toMatchObject({ model: { id: "m2" }, thinkingLevel: "low" });
    state = reducePage(state, {
      type: "stats",
      contextUsage: { tokens: 10, contextWindow: 100, percent: 10 },
    });
    expect(state.contextUsage?.percent).toBe(10);
  });

  it("keeps only the newest info notice, and keeps warnings and errors", () => {
    let state = reducePage(emptyPage(), snapshot);
    state = reducePage(state, { type: "notice", level: "info", message: "tps 1" });
    state = reducePage(state, { type: "notice", level: "warning", message: "careful" });
    state = reducePage(state, { type: "notice", level: "info", message: "tps 2" });
    state = reducePage(state, { type: "notice", level: "info", message: "tps 3" });
    expect(state.notices.map((notice) => notice.message)).toEqual(["careful", "tps 3"]);
    const ids = state.notices.map((notice) => notice.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("shows a repeated notice once, at the newest place", () => {
    let state = reducePage(emptyPage(), snapshot);
    const limit = "rate limit reached — billed to Extra Usage until 7:00:00 PM";
    state = reducePage(state, { type: "notice", level: "warning", message: limit });
    state = reducePage(state, { type: "notice", level: "warning", message: "other" });
    state = reducePage(state, { type: "notice", level: "warning", message: limit });
    state = reducePage(state, { type: "notice", level: "error", message: limit });
    state = reducePage(state, {
      type: "notice",
      level: "warning",
      message: "rate limit reached — billed to Extra Usage until 8:00:00 PM",
    });
    expect(state.notices.map((notice) => [notice.level, notice.message])).toEqual([
      ["warning", "other"],
      ["warning", limit],
      ["error", limit],
      ["warning", "rate limit reached — billed to Extra Usage until 8:00:00 PM"],
    ]);
    const ids = state.notices.map((notice) => notice.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("ignores status changes before the snapshot, and garbage", () => {
    expect(reducePage(emptyPage(), { type: "status", status: "busy" }).agent).toBeUndefined();
    expect(reducePage(emptyPage(), 42)).toEqual(emptyPage());
  });
});

describe("activity", () => {
  const base = reducePage(emptyPage(), snapshot);
  const busy = reducePage(reducePage(base, { type: "status", status: "busy" }), {
    type: "pi",
    event: { type: "agent_start" },
  });
  const stream = (content: unknown[]) =>
    reducePage(busy, {
      type: "pi",
      event: { type: "message_start", message: { role: "assistant", content, timestamp: 9 } },
    });

  it("shows compaction across reconnects even before a turn starts, then restores activity", () => {
    for (const state of [base, busy]) {
      const compacting = reducePage(state, {
        type: "pi",
        event: { type: "compaction_start", since: 123 },
      });
      expect(activity(compacting)).toBe("Compacting conversation…");
      const restored = reducePage(emptyPage(), { ...snapshot, chat: compacting.chat });
      expect(restored.chat.compactingSince).toBe(123);
      expect(activity(restored)).toBe("Compacting conversation…");
      expect(
        activity(reducePage(restored, { type: "pi", event: { type: "compaction_end" } })),
      ).toBe(activity(state));
    }
  });

  it("names waiting and starting", () => {
    expect(activity(reducePage(base, { type: "status", status: "waiting" }))).toBe(
      "Waiting for a free agent slot",
    );
    expect(activity(reducePage(base, { type: "status", status: "starting" }))).toBe(
      "Starting the agent",
    );
  });

  it("says Thinking before any output and while thinking, then Writing", () => {
    expect(activity(busy)).toBe("Thinking");
    expect(activity(stream([{ type: "thinking", thinking: "hm" }]))).toBe("Thinking");
    expect(
      activity(
        stream([
          { type: "thinking", thinking: "hm" },
          { type: "text", text: "Hi" },
        ]),
      ),
    ).toBe("Writing");
  });

  it("names the tool being prepared or run", () => {
    expect(activity(stream([{ type: "toolCall", name: "bash" }]))).toBe("Preparing bash");
    const running = reducePage(busy, {
      type: "pi",
      event: { type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: {} },
    });
    expect(activity(running)).toBe("Running read");
  });

  it("names the newest running tool with the argument a row shows", () => {
    let running = reducePage(busy, {
      type: "pi",
      event: { type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: {} },
    });
    running = reducePage(running, {
      type: "pi",
      event: {
        type: "tool_execution_start",
        toolCallId: "c2",
        toolName: "bash",
        args: { command: "npm test" },
      },
    });
    expect(activity(running)).toBe("Running bash: npm test");
    running = reducePage(running, {
      type: "pi",
      event: { type: "tool_execution_end", toolCallId: "c2" },
    });
    expect(activity(running)).toBe("Running read");
  });
});

describe("routedModel", () => {
  const answered = (provider: string, model: string) => ({
    role: "assistant",
    content: [],
    provider,
    model,
  });
  const withMessages = (messages: unknown[]) =>
    reducePage(emptyPage(), {
      ...snapshot,
      chat: { ...snapshot.chat, messages },
    });

  it("is the model of the latest assistant message", () => {
    const state = withMessages([
      { role: "user", content: "hi" },
      answered("a", "first"),
      { role: "toolResult", content: [] },
      answered("b", "second"),
    ]);
    expect(routedModel(state)).toEqual({ provider: "b", id: "second" });
  });

  it("uses the streaming message first", () => {
    let state = withMessages([answered("a", "first")]);
    state = reducePage(state, {
      type: "pi",
      event: { type: "message_start", message: answered("b", "second") },
    });
    expect(routedModel(state)).toEqual({ provider: "b", id: "second" });
  });
});
