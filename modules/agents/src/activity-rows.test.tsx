// @vitest-environment happy-dom
import { type ApiClient, ApiContext } from "@pi-spore/module-api";
import type { ChatMessage } from "@pi-spore/shared";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { MessageList } from "./messages.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const api = { getBlob: async () => new Blob() } as unknown as ApiClient;
function show(messages: ChatMessage[], props: Partial<ComponentProps<typeof MessageList>> = {}) {
  return act(async () => {
    root.render(
      <ApiContext value={api}>
        <MessageList agentId="a" workspaceId="w" messages={messages} running={[]} {...props} />
      </ApiContext>,
    );
  });
}

const call = (id: string, name = "read") => ({
  type: "toolCall",
  id,
  name,
  arguments: { path: id },
});
const batch = (...content: unknown[]) => ({ role: "assistant", stopReason: "toolUse", content });
const result = (toolCallId: string, status?: string) => ({
  role: "toolResult",
  toolCallId,
  isError: false,
  details: { status },
  content: `output ${toolCallId}`,
});
const summaries = () =>
  [...container.querySelectorAll("summary")].filter(
    (node) => !node.parentElement?.parentElement?.closest("details"),
  );

it("folds twenty reads and searches across messages without crossing prose, Thinking or reply endings", async () => {
  const work = Array.from({ length: 20 }, (_, i) => call(`file-${i}`, i < 12 ? "read" : "grep"));
  await show([
    ...work.flatMap((item) => [batch(item), result(item.id)]),
    batch(
      { type: "text", text: "Next step" },
      call("one"),
      { type: "thinking", thinking: "why" },
      call("two"),
    ),
    result("two"),
    result("one"),
    { ...batch(), stopReason: "stop" },
    batch(call("three")),
    result("three"),
    batch(call(""), call("")),
    { role: "toolResult", toolCallId: "", content: "orphan" },
    batch(call("four")),
    result("four"),
  ]);
  const [summary] = summaries();
  expect(summary?.textContent).toBe("20 actions · 12 reads · 8 searches");
  const group = summary?.closest("details");
  expect(group?.open).toBe(false);
  expect(container.querySelector("[aria-live]")).toBeNull();
  summary?.click();
  expect(group?.open).toBe(true);
  const calls = [...(group?.querySelectorAll("details") ?? [])];
  expect(calls.map((item) => item.querySelector("summary span")?.textContent)).toEqual(
    work.map(({ id }) => id),
  );
  expect(calls.map((item) => item.querySelector("pre:last-child")?.textContent)).toEqual(
    work.map(({ id }) => `output ${id}`),
  );
  expect(container.textContent).toMatch(/Next step.*one.*Thinking.*two.*three.*orphan.*four/s);
  expect(summaries()).toHaveLength(8);
});

it("keeps open calls through parallel streaming, partial output, settlement and a fresh snapshot", async () => {
  const first = call("first");
  const parallel = [call("second", "bash"), call("third", "grep"), call("fourth")];
  const history = [batch(first), result(first.id)];
  await show(history);
  summaries()[0]?.click();
  const streaming = batch(first, ...parallel);
  const running = parallel
    .slice(0, 2)
    .map(({ id, name }) => ({ toolCallId: id, toolName: name, args: {} }));
  await show(history, { streaming, running, busy: true });
  expect(container.querySelectorAll("details[open]")).toHaveLength(2);
  const [summary] = summaries();
  expect(summary?.textContent).toBe("4 actions · 2 running · 1 queued");
  const status = container.querySelector('[aria-live="polite"]');
  expect(status?.closest("details")).toBeNull();
  expect(status?.textContent).toBe("2 running, 1 queued");
  container.querySelectorAll<HTMLElement>("details details summary")[1]?.click();
  await show(history, {
    streaming,
    running: running.map((tool) => ({
      ...tool,
      partial: { content: [{ type: "text", text: "in progress" }] },
    })),
    busy: true,
  });
  expect(container.querySelectorAll("details[open] details[open]")[1]?.textContent).toContain(
    "in progress",
  );
  const settled = [...history, batch(...parallel), ...parallel.map(({ id }) => result(id))];
  await show(settled);
  await show(structuredClone(settled));
  expect(container.querySelectorAll("details details")).toHaveLength(4);
  expect(container.querySelectorAll("details[open] details[open]")).toHaveLength(2);
  expect(summaries()[0]?.textContent).toBe("4 actions · 2 reads · 1 command · 1 search");
  expect(container.textContent).not.toContain("in progress");
  await show([...settled, batch(call("interrupted"))], { busy: true });
  expect(container.textContent).not.toContain("queued");
});

it("leaves action failures, launches, questions and image output outside routine work", async () => {
  const image = { type: "image", mimeType: "image/png", ref: "image", bytes: 1 };
  await show(
    [
      batch(
        call("a"),
        call("b"),
        call("lint", "check"),
        call("server", "run_action"),
        call("ask", "request_human_input"),
        call("photo"),
        call("preview"),
        call("c"),
        call("d"),
      ),
      result("a"),
      result("b"),
      result("lint", "failed"),
      result("server", "running"),
      result("ask"),
      { ...result("photo"), content: [image] },
      result("c"),
      result("d"),
    ],
    {
      busy: true,
      running: [
        { toolName: "read", toolCallId: "preview", args: {}, partial: { content: [image] } },
      ],
    },
  );
  expect(summaries().map((node) => node.textContent)).toEqual([
    "2 actions · 2 reads",
    "checklintfailed",
    "run_actionserverlaunched",
    "request_human_inputaskdone",
    "readphotodone",
    "readpreviewrunning",
    "2 actions · 2 reads",
  ]);
  const images = container.querySelectorAll("img");
  expect(images).toHaveLength(2);
  for (const img of images) expect(img.closest("details")).toBeNull();
});
