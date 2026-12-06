// @vitest-environment happy-dom
import { type ApiClient, ApiContext } from "@pi-spore/module-api";
import type { CallStats, CallStatsEvent, ChatMessage } from "@pi-spore/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { useReplyStats } from "./reply-stats.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const call = (over: Partial<CallStats> = {}): CallStats => ({
  startedAt: 1_000,
  provider: "local",
  model: "qwen3.8-flash-next-80b-a3b-instruct-ud-q4_k_xl",
  firstTokenAt: 2_900,
  durationMs: 5_400,
  input: 100,
  cacheRead: 75_300,
  cacheWrite: 0,
  output: 209,
  reasoning: 0,
  prefillTps: 820.4,
  decodeTps: 38.6,
  stopReason: "stop",
  backfilled: false,
  ...over,
});

const reply = (timestamp: number): ChatMessage => ({ role: "assistant", timestamp });

function Lines({ messages }: { messages: ChatMessage[] }) {
  const footer = useReplyStats("a1");
  return (
    <>
      {messages.map((message) => (
        <div key={message.timestamp} data-reply={message.timestamp}>
          {footer?.(message)}
        </div>
      ))}
    </>
  );
}

let root: Root | undefined;
let container: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
});

async function render(messages: ChatMessage[]) {
  const listeners = new Map<string, (event: unknown) => void>();
  const api = {
    subscribe: (topic: string, onEvent: (event: unknown) => void) => {
      listeners.set(topic, onEvent);
      return () => listeners.delete(topic);
    },
  } as unknown as ApiClient;
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () =>
    root?.render(
      <ApiContext value={api}>
        <Lines messages={messages} />
      </ApiContext>,
    ),
  );
  return {
    send: (event: CallStatsEvent) => act(async () => listeners.get("usage:calls:a1")?.(event)),
    line: (timestamp: number) =>
      container?.querySelector(`[data-reply="${timestamp}"]`)?.textContent ?? "",
  };
}

describe("the stats line under a reply", () => {
  it("shows the call whose start matches the reply, and nothing for a reply without one", async () => {
    const chat = await render([reply(1_000), reply(9_000)]);
    await chat.send({ type: "snapshot", show: true, calls: [call()] });
    expect(chat.line(1_000)).toBe(
      "qwen3.8-flash-ne…ruct-ud-q4_k_xl · 39 tok/s · prefill 820 tok/s · first token 1.9 s · 75.4k in (75.3k cached) · 209 out · 5.4 s",
    );
    expect(container?.querySelector("[title]")?.getAttribute("title")).toBe(
      "local/qwen3.8-flash-next-80b-a3b-instruct-ud-q4_k_xl",
    );
    expect(chat.line(9_000)).toBe("");
  });

  it("adds a live call after an empty snapshot", async () => {
    const chat = await render([reply(1_000)]);
    await chat.send({ type: "snapshot", show: true, calls: [] });
    expect(chat.line(1_000)).toBe("");
    await chat.send({ type: "call", call: call({ model: "small" }) });
    expect(chat.line(1_000)).toContain("small · 39 tok/s");
  });

  it("shows only tokens and time for a backfilled call, and leaves out a sum that overflows", async () => {
    const chat = await render([reply(1_000), reply(2_000)]);
    const backfilled = call({
      model: "m",
      firstTokenAt: null,
      prefillTps: null,
      decodeTps: null,
      backfilled: true,
    });
    const huge = { ...backfilled, startedAt: 2_000, input: 1e308, cacheRead: 1e308 };
    await chat.send({ type: "snapshot", show: true, calls: [backfilled, huge] });
    expect(chat.line(1_000)).toBe("m · 75.4k in (75.3k cached) · 209 out · 5.4 s");
    expect(chat.line(2_000)).toBe("m · 209 out · 5.4 s");
  });

  it("shows no line when the setting turns it off", async () => {
    const chat = await render([reply(1_000)]);
    await chat.send({ type: "snapshot", show: false, calls: [call()] });
    expect(chat.line(1_000)).toBe("");
  });
});
