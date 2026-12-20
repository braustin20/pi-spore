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

const thought = { type: "thinking", thinking: "Trace the update" };

it("folds mixed calls around independent Thinking and leaves a failed read visible", async () => {
  const work = [
    call("C-104", "kanban_read_card"),
    call("update", "grep"),
    call("chat.ts"),
    call("manager.ts"),
    call("src/", "ls"),
    call("git status", "bash"),
  ];
  await show([
    batch(call("legacy.ts"), ...work.slice(0, 2)),
    { ...result("legacy.ts"), isError: true },
    result("C-104"),
    result("update"),
    batch(thought, ...work.slice(2, 4)),
    result("manager.ts"),
    result("chat.ts"),
    ...work.slice(4).flatMap((item) => [batch(item), result(item.id)]),
  ]);
  expect(summaries().map((node) => node.textContent)).toEqual([
    "readlegacy.tserror",
    "6 actions · 1 card · 1 search · 2 reads · 1 listing · 1 command",
  ]);
  const [, summary] = summaries();
  const group = summary?.closest("details");
  expect(group?.open).toBe(false);
  expect(container.querySelector("[aria-live]")).toBeNull();
  summary?.click();
  expect(group?.open).toBe(true);
  const calls = [...(group?.querySelectorAll("details") ?? [])];
  const [thinking] = calls.splice(2, 1);
  expect(thinking?.querySelector("summary")?.textContent).toBe("Thinking");
  thinking?.querySelector("summary")?.click();
  expect(thinking?.open).toBe(true);
  expect(calls.every((item) => !item.open)).toBe(true);
  expect(calls.map((item) => item.querySelector("summary span")?.textContent)).toEqual(
    work.map(({ id }) => id),
  );
  expect(calls.map((item) => item.querySelector("pre:last-child")?.textContent)).toEqual(
    work.map(({ id }) => `output ${id}`),
  );
});

it("keeps edge Thinking standalone and splits groups at prose, reply endings and orphan output", async () => {
  const work = Array.from({ length: 20 }, (_, i) => call(`file-${i}`, i < 12 ? "read" : "grep"));
  await show([
    batch(thought),
    ...work.flatMap((item) => [batch(item), result(item.id)]),
    batch(thought, { type: "text", text: "Next step" }, call("one")),
    result("one"),
    { ...batch(), stopReason: "stop" },
    batch(call("two")),
    result("two"),
    { role: "toolResult", toolCallId: "", content: "orphan" },
    batch(call("three"), call(""), call("")),
    result("three"),
  ]);
  expect(summaries().map((node) => node.textContent)).toEqual([
    "Thinking",
    "20 actions · 12 reads · 8 searches",
    "Thinking",
    "readonedone",
    "readtwodone",
    "readthreedone",
    "readwaiting",
    "readwaiting",
  ]);
  expect(container.textContent).toMatch(/Next step.*one.*two.*orphan.*three/s);
});

it("keeps open calls and Thinking through parallel streaming, settlement and a fresh snapshot", async () => {
  const first = call("first", "kanban_list_cards");
  const parallel = [call("second", "bash"), call("third", "grep"), call("fourth")];
  const start = [batch(first), result(first.id)];
  await show(start);
  summaries()[0]?.click();
  const history = [...start, batch(call("a"), call("b")), result("a"), result("b")];
  await show(history, { streaming: batch(first, thought), busy: true });
  expect(container.querySelectorAll("details[open]")).toHaveLength(2);
  summaries()[0]?.click();
  summaries()[1]?.click();
  const streaming = batch(first, thought, ...parallel);
  const running = parallel
    .slice(0, 1)
    .map(({ id, name }) => ({ toolCallId: id, toolName: name, args: {} }));
  await show(history, { streaming, running, busy: true });
  expect(container.querySelectorAll("details[open] details[open]")[1]?.textContent).toContain(
    thought.thinking,
  );
  const [summary] = summaries();
  expect(summary?.textContent).toBe("6 actions · 1 running · 2 queued");
  const status = container.querySelector('[aria-live="polite"]');
  expect(status?.closest("details")).toBeNull();
  expect(status?.textContent).toBe("1 running, 2 queued");
  container.querySelectorAll<HTMLElement>("details details summary")[4]?.click();
  await show(history, {
    streaming,
    running: running.map((tool) => ({
      ...tool,
      partial: { content: [{ type: "text", text: "in progress" }] },
    })),
    busy: true,
  });
  expect(container.querySelectorAll("details[open] details[open]")[2]?.textContent).toContain(
    "in progress",
  );
  const settled = [...history, streaming, ...parallel.map(({ id }) => result(id))];
  await show(settled);
  await show(structuredClone(settled));
  expect(container.querySelectorAll("details details")).toHaveLength(7);
  expect(container.querySelectorAll("details[open] details[open]")).toHaveLength(3);
  expect(summaries()[0]?.textContent).toBe(
    "6 actions · 1 listing · 3 reads · 1 command · 1 search",
  );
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
