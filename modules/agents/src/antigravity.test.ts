import { afterEach, expect, it, vi } from "vitest";
import { antigravity } from "./antigravity.js";
import * as transport from "./review-process.js";
import type { Launch, SessionEvent } from "./runtime.js";

const model = "gemini-helium";
const turn = "review-1";
const report = { turn, summary: "checked", verdict: "approve", findings: [] };
const json = (message: object) => JSON.stringify({ jsonrpc: "2.0", ...message });
const configOptions = Object.entries({ model, thought_level: "low", mode: "default" }).map(
  ([id, currentValue]) => ({ id, currentValue }),
);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each(["startup", "commit"])(
  "bounds stalled native %s and rejects late completion",
  async (phase) => {
    vi.useFakeTimers();
    const start = Promise.withResolvers<void>();
    const prepared = Promise.withResolvers<() => void>();
    const commit = vi.fn();
    const dispose = vi.fn(async () => {});
    const events: SessionEvent[] = [];
    const review = { turn, requireCurrent: vi.fn(), prepare: vi.fn(() => prepared.promise) };
    const wire = Object.assign(async () => json({ id: 1, result: {} }), { submission: review });
    vi.spyOn(transport, "reviewProcess").mockImplementation(async (_root, _command, callbacks) => {
      await start.promise;
      return {
        cwd: "/review",
        containsCredential: () => false,
        dispose,
        mcpServer: { name: "spore", command: "node", args: [], env: [] },
        beginClose: async () => {},
        end: async () => callbacks.exit(true),
        async send(message: unknown) {
          const { id, method } = message as { id: number; method?: string };
          const reply = (result: unknown) => callbacks.acp(json({ id, result }));
          if (method === "initialize") reply({ protocolVersion: 1 });
          if (method === "session/new") reply({ sessionId: "s" });
          if (method === "session/set_config_option") reply({ configOptions });
          if (method === "session/close") reply({});
          if (method !== "session/prompt") return;
          const toolCall = {
            toolCallId: "t",
            kind: "execute",
            rawInput: { ServerName: "spore", ToolName: "report", Arguments: report },
          };
          const update = (sessionUpdate: string, status: string) =>
            callbacks.acp(
              json({
                method: "session/update",
                params: { sessionId: "s", update: { ...toolCall, sessionUpdate, status } },
              }),
            );
          update("tool_call", "pending");
          callbacks.acp(
            json({
              id: 1,
              method: "session/request_permission",
              params: {
                sessionId: "s",
                toolCall,
                options: [{ kind: "allow_once", optionId: "once" }],
              },
            }),
          );
          await callbacks.mcp(
            json({ id: 1, method: "tools/call", params: { name: "report", arguments: report } }),
          );
          update("tool_call_update", "completed");
          reply({ stopReason: "end_turn" });
        },
      };
    });
    const session = await antigravity("unused").launch(
      { defaults: { provider: "antigravity", modelId: model, thinking: "low" } } as Launch,
      (event) => events.push(event),
    );
    let result = "pending";
    const ready = session.ready(wire).then(
      () => {
        result = "ready";
      },
      (error) => {
        result = error.message;
      },
    );
    if (phase === "commit") {
      await vi.advanceTimersByTimeAsync(120_000);
      start.resolve();
      await ready;
      await session.prompt({ text: `Turn: ${turn}\n`, images: [], whileBusy: "steer" });
      await vi.advanceTimersByTimeAsync(0);
      expect(review.prepare).toHaveBeenCalledOnce();
    }
    await vi.advanceTimersByTimeAsync(phase === "commit" ? 60_000 : 180_000);
    const atDeadline = {
      ready: result,
      exit: events.find((event) => event.kind === "exit")?.reason,
    };
    start.resolve();
    prepared.resolve(commit);
    await ready;
    await vi.advanceTimersByTimeAsync(0);
    expect(atDeadline).toEqual({
      ready: phase === "startup" ? "Antigravity review timed out" : "ready",
      exit: "Antigravity review timed out",
    });
    expect(session.signal?.aborted).toBe(true);
    expect(commit).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
    expect(events.filter((event) => event.kind === "exit")).toHaveLength(1);
    expect(events.some((event) => event.kind === "finished")).toBe(false);
  },
);
