// @vitest-environment happy-dom
import { type ApiClient, ApiContext } from "@pi-spore/module-api";
import { applyPiEvent, type ChatMessage, emptyChat } from "@pi-spore/shared";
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

it("times settled work across parallel results and never spans a project question", async () => {
  await show([
    { ...batch(call("a"), call("b")), timestamp: 1000 },
    { ...result("b"), timestamp: 139000 },
    { ...result("a"), timestamp: 22000 },
    batch(call("ask", "ask_project_agent")),
    result("ask"),
    batch(call("c"), call("d")),
    result("c"),
    result("d"),
  ]);
  expect(summaries().map((node) => node.textContent)).toEqual([
    "Worked for 2m 18s · 2 actions",
    "ask_project_agentaskdone",
    "2 actions · 2 reads",
  ]);
  summaries()[0]?.click();
  expect(container.querySelector("details[open]")?.textContent).toContain("output b");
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

it("keeps one live summary across execution gaps and breaks out errors before results", async () => {
  let chat = emptyChat();
  async function step(event: { type: string; [key: string]: unknown }, ...expected: string[]) {
    chat = applyPiEvent(chat, event);
    await show(chat.messages, chat);
    const visible = summaries().map((node) => node.textContent);
    expect.soft(visible, event.type).toEqual(expected);
  }
  const delta = (contentIndex: number, toolCall?: ReturnType<typeof call>) => ({
    type: "message_update",
    assistantMessageEvent: {
      type: toolCall ? "toolcall_end" : "toolcall_start",
      contentIndex,
      toolCall,
    },
  });
  const start = (toolCallId: string) => ({
    type: "tool_execution_start",
    toolCallId,
    toolName: "read",
  });
  const end = (toolCallId: string, isError = false) => ({
    type: "tool_execution_end",
    toolCallId,
    isError,
  });
  const message = { ...batch(call("a"), call("b"), call("c")), timestamp: 1 };
  await step({ type: "agent_start" });
  await step({ type: "message_start", message: { ...message, content: [] } });
  await step(delta(0));
  await step(delta(0, call("a")), "readaqueued");
  await step(delta(1), "readaqueued");
  summaries()[0]?.focus();
  await step(delta(1, call("b")), "2 actions · 2 queued");
  expect(summaries()[0]?.closest("details")?.open).toBe(false);
  expect(document.activeElement).toBe(summaries()[0]);
  await step(delta(2), "2 actions · 2 queued");
  await step(delta(2, call("c")), "3 actions · 3 queued");
  await step({ type: "message_end", message }, "3 actions · 3 queued");
  await step(start("a"), "3 actions · 1 running · 2 queued");
  await step(start("b"), "3 actions · 2 running · 1 queued");
  await step(start("c"), "3 actions · 3 running");
  await step(end("b"), "3 actions · 2 running · 1 finishing");
  const failure = "readcerror";
  await step(end("c", true), "2 actions · 1 running · 1 finishing", failure);
  await step(end("a"), "2 actions · 2 finishing", failure);
  expect.soft(container.querySelector('[aria-live="polite"]')?.textContent).toBe("2 finishing");
  chat = structuredClone(chat);
  for (const [id, before, after] of [
    ["a", "2 finishing", "1 finishing"],
    ["b", "1 finishing", "2 reads"],
    ["c", "2 reads", "2 reads"],
  ] as const) {
    const message = { ...result(id), isError: id === "c", timestamp: 2 };
    await step({ type: "message_start", message }, `2 actions · ${before}`, failure);
    await step({ type: "message_end", message }, `2 actions · ${after}`, failure);
  }
  await step({ type: "agent_settled" }, "2 actions · 2 reads", failure);
});

it("leaves missing results separate after interruption, history replay and a new turn", async () => {
  const message = { ...batch(call("a"), call("b")), timestamp: 1 };
  const commit = { type: "message_end", message };
  const waiting = ["readawaiting", "readbwaiting"];
  const live = applyPiEvent(applyPiEvent(emptyChat(), { type: "agent_start" }), commit);
  const running = applyPiEvent(live, {
    type: "tool_execution_start",
    toolCallId: "a",
    toolName: "read",
  });
  const interrupted = applyPiEvent(running, { type: "tool_execution_end", toolCallId: "a" });
  await show(interrupted.messages, interrupted);
  expect(summaries().map((node) => node.textContent)).toEqual([
    "2 actions · 1 queued · 1 finishing",
  ]);
  const settled = applyPiEvent(interrupted, { type: "agent_settled", aborted: true });
  const replayed = applyPiEvent(emptyChat(), commit);
  for (const chat of [
    settled,
    applyPiEvent(settled, { type: "agent_start" }),
    replayed,
    applyPiEvent(replayed, { type: "agent_start" }),
    applyPiEvent(interrupted, { type: "turn_start" }),
  ]) {
    await show(chat.messages, chat);
    expect(summaries().map((node) => node.textContent)).toEqual(waiting);
  }
});

it("keeps open calls and Thinking through parallel streaming, settlement and a fresh snapshot", async () => {
  const first = call("first", "kanban_list_cards");
  const parallel = [call("second", "bash"), call("third", "grep"), call("fourth")];
  const start = [batch(first), result(first.id)];
  await show(start);
  summaries()[0]?.focus();
  summaries()[0]?.click();
  const history = [...start, batch(call("a"), call("b")), result("a"), result("b")];
  await show(history, { streaming: batch(first, thought), busy: true });
  expect(container.querySelectorAll("details[open]")).toHaveLength(2);
  expect(document.activeElement).toBe(container.querySelector("details details summary"));
  summaries()[0]?.click();
  summaries()[1]?.focus();
  summaries()[1]?.click();
  const streaming = batch(first, thought, ...parallel);
  const running = parallel
    .slice(0, 1)
    .map(({ id, name }) => ({ toolCallId: id, toolName: name, args: {} }));
  await show(history, { streaming, running, busy: true });
  expect(container.querySelectorAll("details[open] details[open]")[1]?.textContent).toContain(
    thought.thinking,
  );
  expect(document.activeElement?.textContent).toBe("Thinking");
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
  expect(document.activeElement?.textContent).toBe("Thinking");
  expect(container.querySelectorAll("details details")).toHaveLength(7);
  expect(container.querySelectorAll("details[open] details[open]")).toHaveLength(3);
  expect(summaries()[0]?.textContent).toBe(
    "6 actions · 1 listing · 3 reads · 1 command · 1 search",
  );
  expect(container.textContent).not.toContain("in progress");
  await show([...settled, batch(call("interrupted"))], { busy: true });
  expect(container.textContent).not.toContain("queued");
});

const proposal = { approvalId: "proposal", version: "a".repeat(64) };
const inspect = (id: string, offset: number, identity = proposal) => ({
  ...call(id, "read_task_pr"),
  arguments: { ...identity, offset },
});
function page(read: ReturnType<typeof inspect>) {
  const nextOffset = read.arguments.offset + 8192;
  const text = `${"x".repeat(4096)}middle${"y".repeat(4090)}`;
  return {
    ...result(read.id),
    toolName: read.name,
    details: { ...read.arguments, total: 24576, text, ...(nextOffset < 24576 && { nextOffset }) },
    content: [{ type: "text", text: `Final page\n${text}` }],
  };
}

it("shows privacy handoff to Home without counting an inspection page", async () => {
  const read = inspect("private", 0);
  await show([
    batch(read),
    {
      ...result(read.id),
      toolName: read.name,
      isError: true,
      details: { ...read.arguments, code: "task_pr_privacy" },
    },
  ]);
  expect(summaries()[0]?.textContent).toMatch(/privacy.*Home.*0 pages read/i);
});

it("tracks inspection attempts through execution, retry and replay apart from a failed decision", async () => {
  let chat = emptyChat();
  async function step(type: string, event = {}) {
    chat = applyPiEvent(chat, { type, ...event });
    await show(chat.messages, chat);
    return summaries()[0]?.textContent;
  }
  const read = inspect("first", 0);
  const tool = { toolCallId: read.id, toolName: read.name, args: read.arguments };
  await step("agent_start");
  await step("message_start", { message: batch() });
  expect(
    await step("message_update", {
      assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: read },
    }),
  ).toContain("Inspecting task PR · 0 pages read · 1 queued");
  await step("message_end", { message: batch(read) });
  await step("tool_execution_start", tool);
  const status = container.querySelector('[role="status"][aria-live="polite"]');
  expect(status?.closest("details")).toBeNull();
  expect(status?.textContent).toContain("0 pages read, 1 running");
  await step("tool_execution_end", { ...tool, result: page(read), isError: false });
  expect(status?.textContent).toContain("0 pages read, 1 finishing");
  expect(await step("message_end", { message: page(read) })).toContain(
    "Inspecting task PR · 1 page read",
  );
  const second = inspect("second", 8192);
  await step("message_end", { message: batch(thought, second) });
  expect(await step("tool_execution_end", { toolCallId: second.id, isError: true })).toContain(
    "inspection failed · 1 page read · 1 failed attempt",
  );
  await step("message_end", { message: { ...result(second.id), isError: true, details: {} } });
  expect(container.querySelector("details")?.open).toBe(false);
  summaries()[0]?.click();
  const error = container.querySelector<HTMLElement>('[data-call="call:second"] summary');
  error?.focus();
  error?.click();
  const retry = inspect("retry", 8192);
  expect(await step("message_end", { message: batch(retry) })).toContain(
    "1 failed attempt · 1 queued",
  );
  await step("message_end", { message: page(retry) });
  const repeat = inspect("repeat", 0);
  const last = inspect("last", 16384);
  await step("message_end", { message: batch(repeat, last) });
  await step("message_end", { message: page(last) });
  await step("message_end", { message: page(repeat) });
  await step("message_end", { message: batch(call("decision", "decide_task_pr")) });
  await step("message_end", { message: { ...result("decision"), isError: true } });
  await step("agent_settled");
  await show(JSON.parse(JSON.stringify(chat.messages)));
  expect(summaries().map((node) => node.textContent)).toEqual([
    "Task PR inspection complete · 3 pages read · 1 failed attempt",
    "decide_task_prdecisionerror",
  ]);
  expect(document.activeElement).toBe(error);
  expect(container.querySelector("details[open] details[open]")?.textContent).toContain(
    "output second",
  );
  expect(container.querySelector('[data-call="call:first"]')?.textContent).toContain("middle");
  expect(
    [...container.querySelectorAll("details details summary")].map((node) => node.textContent),
  ).toEqual([
    "read_task_proffset 0done",
    "Thinking",
    "read_task_proffset 8192error",
    "read_task_proffset 8192done",
    "read_task_proffset 0done",
    "read_task_proffset 16384done",
  ]);
});

it("keeps queued inspection reads together when results are missing at settlement and replay", async () => {
  const second = inspect("second", 8192);
  const commit = { type: "message_end", message: batch(inspect("first", 0), second) };
  const live = applyPiEvent(applyPiEvent(emptyChat(), { type: "agent_start" }), commit);
  await show(live.messages, live);
  expect(summaries().map((node) => node.textContent)).toEqual([
    "Inspecting task PR · 0 pages read · 2 queued",
  ]);
  const settled = applyPiEvent(live, { type: "agent_settled", aborted: true });
  const replayed = applyPiEvent(emptyChat(), commit);
  for (const chat of [settled, replayed]) {
    await show(chat.messages, chat);
    expect(summaries().map((node) => node.textContent)).toEqual([
      "Task PR inspection interrupted · 0 pages read",
    ]);
  }
  summaries()[0]?.click();
  expect(
    [...container.querySelectorAll("details[open] details summary")].map(
      (node) => node.textContent,
    ),
  ).toEqual(["read_task_proffset 0waiting", "read_task_proffset 8192waiting"]);
  await show([...replayed.messages, page(second)]);
  expect(summaries().map((node) => node.textContent)).toEqual([
    "Task PR inspection interrupted · 1 page read",
  ]);
});

it("requires a complete inspection chain and keeps open pages when earlier history joins", async () => {
  const first = inspect("a", 0);
  const second = inspect("b", 8192);
  const last = inspect("c", 16384);
  const messages = [first, second, last].flatMap((read) => [batch(read), page(read)]);
  const history = { start: 4, total: 6, revision: "r", turnCount: 1, markerCount: 1 };
  await show(messages.slice(4), { history });
  expect(summaries()[0]?.textContent).toContain("inspection partial · 1 page read");
  summaries()[0]?.click();
  const final = container.querySelector<HTMLElement>("details details summary");
  final?.focus();
  final?.click();
  await show(messages, { history: { ...history, start: 0 } });
  expect(summaries()[0]?.textContent).toContain("inspection complete · 3 pages read");
  expect(container.querySelector("details[open] details[open] summary")).toBe(
    document.activeElement,
  );
  expect(document.activeElement?.textContent).toContain("offset 16384");
  const changed = { ...page(last), details: { ...page(last).details, total: 30000 } };
  await show([...messages.slice(0, -1), changed]);
  expect(summaries()[0]?.textContent).toContain("inspection partial · 3 pages read");
  await show([batch(first), page(first), batch(last), page(last)]);
  expect(summaries()[0]?.textContent).toContain("inspection partial · 2 pages read");
  await show([
    ...messages.slice(0, 3),
    { ...batch(), stopReason: "aborted" },
    ...messages.slice(4),
  ]);
  expect(summaries().map((node) => node.textContent)).toEqual([
    "Task PR inspection interrupted · 1 page read",
    "Task PR inspection partial · 1 page read",
  ]);
});

it("splits inspections at uncertain identities, other tools, prose, stops and turns", async () => {
  const mismatch = inspect("mismatch", 0);
  const segment = (id: string, identity = proposal) => {
    const read = inspect(id, 0, identity);
    return [batch(read), page(read)];
  };
  const other = { ...proposal, approvalId: "other" };
  await show(
    [
      ...segment("a"),
      ...segment("b", other),
      ...segment("c", { ...other, version: "b".repeat(64) }),
      batch(call("one"), call("two")),
      result("one"),
      result("two"),
      ...segment("d"),
      batch(call("tasks", "update_tasks")),
      result("tasks"),
      ...segment("e"),
      batch({ type: "text", text: "Now checking" }),
      ...segment("f"),
      { ...batch(), stopReason: "stop" },
      ...segment("g"),
      { role: "user", content: "Continue" },
      ...segment("h"),
      batch(mismatch),
      { ...page(mismatch), details: { ...page(mismatch).details, approvalId: "other" } },
      ...segment("i"),
      batch(call("decision", "decide_task_pr")),
      result("decision"),
      batch(call("three")),
      result("three"),
    ],
    { checklist: true },
  );
  const partial = "Task PR inspection partial · 1 page read";
  expect(summaries().map((node) => node.textContent)).toEqual([
    ...Array(3).fill(partial),
    "2 actions · 2 reads",
    ...Array(5).fill(partial),
    "read_task_prproposalunknown",
    partial,
    "decide_task_prdecisiondone",
    "readthreedone",
  ]);
});

const launch = (id: string) => ({
  ...call(id, "run_action"),
  arguments: { name: "test", background: true },
});

it("counts launches around a failed check and keeps decisions, blockers and images visible", async () => {
  const image = { type: "image", mimeType: "image/png", ref: "image", bytes: 1 };
  await show(
    [
      batch(
        call("plan.md", "artifacts_write"),
        call("first", "edit"),
        launch("test1"),
        call("lint", "check"),
      ),
      result("plan.md"),
      result("first"),
      result("test1", "running"),
      result("lint", "failed"),
      batch(thought, call("src"), call("diff", "bash"), call("fix", "edit"), launch("test2")),
      result("src"),
      result("diff"),
      result("fix"),
      result("test2", "queued"),
      batch(
        call("ask", "request_human_input"),
        call("start", "kanban_start_card"),
        call("info", "new_tool"),
        { ...call("lanes", "run_status"), arguments: {} },
        call("photo"),
        call("preview"),
        call("next"),
      ),
      result("ask"),
      { ...result("start"), details: { approvalId: "pending" } },
      result("info"),
      { ...result("lanes"), details: { lanes: [{ blocked: "missing model" }] } },
      { ...result("photo"), content: [image] },
      result("next"),
    ],
    {
      busy: true,
      running: [
        { toolName: "read", toolCallId: "preview", args: {}, partial: { content: [image] } },
      ],
    },
  );
  expect(summaries().map((node) => node.textContent)).toEqual([
    "3 actions · 1 launched · 1 other · 1 edit · 1 run",
    "checklintfailed",
    "Thinking",
    "4 actions · 1 launched · 1 read · 1 command · 1 edit · 1 run",
    "request_human_inputaskdone",
    "kanban_start_cardstartdone",
    "new_toolinfodone",
    "run_statuslane blockeddone",
    "readphotodone",
    "readpreviewrunning",
    "readnextdone",
  ]);
  const images = container.querySelectorAll("img");
  expect(images).toHaveLength(2);
  for (const img of images) expect(img.closest("details")).toBeNull();
});

it("opens a lone artifact write directly and keeps it open alongside a launch and live work", async () => {
  const write = {
    ...call("notes", "artifacts_write"),
    arguments: { scope: "workspace", path: "notes.md", content: "Test launched." },
  };
  const start = [batch(write), result("notes")];
  await show(start);
  const [summary] = summaries();
  expect(summary?.textContent).toBe("artifacts_writenotes.mddone");
  summary?.click();
  expect(container.querySelectorAll("details")).toHaveLength(1);
  expect(container.querySelector("details[open]")?.textContent).toMatch(
    /Test launched.*output notes/s,
  );

  container.tabIndex = -1;
  container.focus();
  const helper = { ...call("helper", "start_helper"), arguments: { agent: "scout" } };
  const started = { ...result("helper"), details: { runId: "run-1" } };
  await show([...start, batch(helper), started], {
    streaming: batch(call("new", "new_tool")),
    busy: true,
  });
  expect(document.activeElement).toBe(container);
  expect(summaries()[0]?.textContent).toBe("3 actions · 1 launched · 1 queued");
  expect(container.querySelector("details[open] details[open]")?.textContent).toContain(
    "output notes",
  );
  expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe("1 queued");
});

it("counts pipeline launches alongside an artifact write", async () => {
  await show([
    batch(
      call("brief.md", "artifacts_write"),
      call("pipeline", "start_pipeline"),
      call("review", "review_task_pr"),
    ),
    result("brief.md"),
    { ...result("pipeline"), details: { runId: "run-2" } },
    { ...result("review"), details: { runId: "run-3" } },
  ]);
  expect(summaries()[0]?.textContent).toContain("3 actions · 2 launched");
});
