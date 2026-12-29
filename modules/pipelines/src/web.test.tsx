// @vitest-environment happy-dom
import {
  readWorkspaceTarget,
  type WorkspaceTarget,
  workspaceDestinationHref,
} from "@pi-spore/mod-workspaces/web";
import { type ApiClient, ApiContext, type WebHost } from "@pi-spore/module-api";
import {
  type Agent,
  GATE_LOG_HEADING,
  type PipelineRun,
  type PipelineTurn,
  type Workspace,
} from "@pi-spore/shared";
import type { ComponentType } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pipelinesWeb } from "./web.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MIN = 60_000;
const workspace = { id: "W1", state: "active" } as Workspace;

const turn = (more: Partial<PipelineTurn>): PipelineTurn => ({
  id: "t1",
  runId: "r1",
  stageIndex: 0,
  stage: "implement",
  round: 1,
  kind: "task",
  role: "worker",
  agentId: "a1",
  createdAt: 0,
  ...more,
});

const run = (more: Partial<PipelineRun>): PipelineRun => ({
  id: "r1",
  workspaceId: "W1",
  pipelineId: "default",
  source: "built-in",
  hash: "h",
  stages: [
    { name: "implement", role: "worker" },
    { name: "review", role: "reviewer", rounds: 2 },
    { name: "verify", gates: ["check", "test"] },
  ],
  brief: "b",
  askingAgentId: "chat",
  state: "running",
  stageIndex: 0,
  tests: [],
  turns: [],
  gateRuns: [],
  createdAt: 0,
  ...more,
});

const TASK = turn({
  id: "t-task",
  createdAt: 10 * MIN,
  reportedAt: 10 * MIN + 45_000,
  report: { turn: "t-task", summary: "Built it" },
});
const REVIEW = turn({
  id: "t-review",
  stageIndex: 1,
  stage: "review",
  kind: "review",
  role: "reviewer",
  createdAt: 11 * MIN,
  reportedAt: 12 * MIN,
  report: { turn: "t-review", summary: "Looks fine", verdict: "approve" },
});

const DeclineNote = () => null;

let container: HTMLElement | undefined;
let reactRoot: ReturnType<typeof createRoot> | undefined;

beforeEach(() => {
  // Only the clock: a faked promise queue would stall `act`.
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  // A fixed start, so no test depends on the real date. A test may set its own time.
  vi.setSystemTime(0);
});
afterEach(() => {
  act(() => reactRoot?.unmount());
  container?.remove();
  vi.useRealTimers();
});

/** The tab and the chat panel the module adds in `setup`. */
function setUp() {
  let tab:
    | ComponentType<{
        workspace: Workspace;
        target?: WorkspaceTarget | undefined;
        chatId?: string | undefined;
      }>
    | undefined;
  let chatPanel: ComponentType<{ chatId: string }> | undefined;
  const view = {
    addTab: (added: { component: typeof tab }) => (tab = added.component),
    addPanel: () => {},
    addApprovalView: () => {},
    addChatPanel: (_id: string, panel: typeof chatPanel) => (chatPanel = panel),
    DeclineNote,
  };
  pipelinesWeb.setup({ use: () => view } as unknown as WebHost);
  if (!tab) throw new Error("the pipelines module did not add its tab");
  return { Tab: tab, ChatPanel: chatPanel };
}

async function mount(
  first: PipelineRun[],
  startable: unknown[] = [],
  target?: WorkspaceTarget,
  selectedWorkspace = workspace,
  selectedChatId = "chat",
) {
  const { Tab } = setUp();
  let listener: ((raw: unknown) => void) | undefined;
  const sent: { method: string; path: string; body?: unknown }[] = [];
  const api = {
    get: async () => ({ pipelines: startable }),
    send: async (method: string, path: string, body?: unknown) => {
      sent.push({ method, path, body });
    },
    subscribe: (_topic: string, onEvent: (raw: unknown) => void) => {
      listener = onEvent;
      onEvent({ type: "runs", runs: first });
      return () => {};
    },
  } as unknown as ApiClient;
  container = document.body.appendChild(document.createElement("div"));
  const root = container;
  reactRoot = createRoot(root);
  const render = (nextTarget: WorkspaceTarget | undefined) =>
    act(async () =>
      reactRoot?.render(
        <ApiContext value={api}>
          <Tab
            workspace={selectedWorkspace}
            chatId={selectedChatId}
            {...(nextTarget ? { target: nextTarget } : {})}
          />
        </ApiContext>,
      ),
    );
  await render(target);
  const send = (runs: PipelineRun[]) => act(async () => listener?.({ type: "runs", runs }));
  return { root, send, sent, update: render };
}

const card = (root: HTMLElement, id: string) =>
  root.querySelector(`section[aria-label="Run of ${id}"]`) as HTMLElement;
const rows = (root: HTMLElement) => [...root.querySelectorAll("li > button[aria-expanded]")];
const expanded = (root: HTMLElement) => rows(root).map((row) => row.getAttribute("aria-expanded"));
const header = (section: HTMLElement) => section.firstElementChild as HTMLElement;
const toggle = (section: HTMLElement) => header(section).querySelector("button") as HTMLElement;

const button = (root: HTMLElement, text: string) =>
  [...root.querySelectorAll("button")].find((b) => b.textContent === text);
const click = (root: HTMLElement, text: string) =>
  act(async () => (button(root, text) as HTMLButtonElement).click());
const fill = (element: HTMLElement, value: string) =>
  act(async () => {
    const proto = element instanceof HTMLInputElement ? HTMLInputElement : HTMLTextAreaElement;
    Object.getOwnPropertyDescriptor(proto.prototype, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });

describe("Pipeline tab", () => {
  it("groups five linked passes without folding legacy or unrelated results into the task", async () => {
    const earlier = [4, 3, 2, 1].map((i) =>
      run({
        id: `r${i}`,
        name: `Change ${i}`,
        rootId: "r1",
        ...(i > 1 && { previousRunId: `r${i - 1}` }),
        state: "changes_requested",
        turns: [
          TASK,
          {
            ...REVIEW,
            report: {
              turn: REVIEW.id,
              summary: "Needs review",
              verdict: "revise",
              findings: [{ severity: "blocking", title: "Missing guard" }],
            },
          },
        ],
      }),
    );
    const current = run({
      id: "r5",
      rootId: "r1",
      previousRunId: "r4",
      name: "Fix guard",
      turns: [turn({})],
    });
    const legacy = run({ id: "old", state: "failed", name: "Change 1" });
    const { root, send } = await mount([current, ...earlier, legacy]);
    const group = () => root.querySelector('section[aria-label="Change 1"]');
    expect(group()?.querySelectorAll("section")).toHaveLength(5);
    expect(group()?.textContent).toContain("Correction 4 · Fix guard");
    expect(group()?.textContent).toContain("Task, round 5");
    expect(group()?.textContent).toContain("1 outstanding finding");
    expect(root.textContent).toContain("Earlier runs");
    await send([{ ...current, state: "failed" }, ...earlier, legacy]);
    expect(group()?.textContent).toContain("Failed");
    await send([{ ...current, state: "stopped" }, ...earlier, legacy]);
    expect(group()?.textContent).toContain("Stopped");
  });

  it("leads with the active run, then its result before Start and earlier runs", async () => {
    const { root, send } = await mount([]);
    expect(root.querySelector("form")).not.toBeNull();
    const older = run({ id: "r0", pipelineId: "old", state: "passed" });
    const current = run({ turns: [TASK] });
    await send([older, current]);
    expect(root.querySelector("section")).toBe(card(root, "default"));
    expect(rows(root)).toHaveLength(1);
    expect(root.querySelector("form")).toBeNull();
    expect(button(root, "Start another pipeline")).toBeUndefined();

    await send([{ ...current, state: "failed", message: "check failed" }, older]);
    expect(root.textContent).toMatch(
      /Latest result.*check failed.*Start another pipeline.*Earlier runs.*old/,
    );
    expect(button(root, "Start another pipeline")?.getAttribute("aria-expanded")).toBe("false");
    expect(root.querySelector("form")).toBeNull();
    expect(rows(root)).toHaveLength(1);
    expect(button(root, "Retry")).toBeUndefined();
  });

  it("keeps a folded Start draft and explicit timeline choices across updates", async () => {
    const latest = run({ state: "passed", turns: [TASK] });
    const { root, send } = await mount([latest], [{ id: "default", source: "built-in" }]);
    const start = "Start another pipeline";
    await click(root, start);
    await fill(root.querySelector("textarea") as HTMLTextAreaElement, "My draft");
    await send([latest]);
    expect(root.querySelector("textarea")?.value).toBe("My draft");
    await click(root, start);
    await click(root, "default");
    await send([latest]);
    expect(rows(root)).toHaveLength(0);
    await click(root, "default");
    const next = run({ id: "r2", pipelineId: "next", paused: true });
    await send([next, latest]);
    expect(rows(card(root, "default"))).toHaveLength(2);
    expect(button(root, start)).toBeUndefined();
    await send([run({ id: "r2", pipelineId: "next", state: "passed" }), latest]);
    await click(root, start);
    expect(root.querySelector("textarea")?.value).toBe("My draft");
  });

  it("requires a replacement when the draft's pipeline disappears", async () => {
    const catalog = [{ id: "original", source: "project" }];
    const { root, send, sent } = await mount([], catalog);
    await fill(root.querySelector("textarea") as HTMLTextAreaElement, "My draft");
    await send([run({})]);
    catalog[0] = { id: "replacement", source: "project" };
    await send([run({ state: "passed" })]);
    await click(root, "Start another pipeline");
    const select = root.querySelector("select") as HTMLSelectElement;
    expect(select.value).toBe("");
    expect(button(root, "Start")?.disabled).toBe(true);
    await act(async () => {
      select.value = "replacement";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(root, "Start");
    expect(sent[0]?.body).toEqual({ pipeline: "replacement", brief: "My draft" });
  });

  it("opens the newest run only, and opens an older run on a click", async () => {
    const newest = run({ id: "r2", pipelineId: "new", turns: [TASK] });
    const older = run({
      id: "r1",
      pipelineId: "old",
      state: "passed",
      stageIndex: 2,
      turns: [TASK, REVIEW],
    });
    const { root } = await mount([newest, older]);

    expect(rows(card(root, "new"))).toHaveLength(1);
    expect(rows(card(root, "old"))).toHaveLength(0);
    // The older run still shows its header and its step bar.
    expect(header(card(root, "old")).textContent).toContain("Passed");
    expect(card(root, "old").querySelector('button[aria-label="review: done"]')).not.toBeNull();

    await act(async () => toggle(card(root, "old")).click());
    // Two turns and the Gates row.
    expect(rows(card(root, "old"))).toHaveLength(3);
  });

  it("opens a specific earlier execution and finding in another workspace", async () => {
    const olderTask = { ...TASK, id: "old-task", runId: "old-run" };
    const olderReview = turn({
      id: "old-review",
      runId: "old-run",
      stageIndex: 1,
      stage: "review",
      kind: "review",
      role: "reviewer",
      createdAt: 11 * MIN,
      reportedAt: 12 * MIN,
      report: {
        turn: "old-review",
        summary: "Needs a fix",
        verdict: "revise",
        findings: [
          { severity: "blocking", title: "Handle the empty input" },
          { severity: "minor", title: "Name the empty state" },
        ],
      },
    });
    const older = run({
      id: "old-run",
      workspaceId: "W2",
      pipelineId: "old",
      state: "passed",
      stageIndex: 2,
      turns: [olderTask, olderReview],
      gateRuns: [{ stage: "verify", round: 1, state: "passed" }],
    });
    const latest = run({
      id: "new-run",
      workspaceId: "W2",
      pipelineId: "new",
      turns: [{ ...TASK, id: "new-task", runId: "new-run" }],
    });
    const href = workspaceDestinationHref({
      workspaceId: "W2",
      chatId: "chat",
      tab: "pipeline",
      runId: "old-run",
      turnId: "old-review",
      finding: 2,
    });
    expect(href).toBe(
      "#/workspaces/W2/chats/chat?pane=pipeline&run=old-run&turn=old-review&finding=2",
    );
    const route = readWorkspaceTarget(href);
    const { root, update } = await mount([latest, older], [], route.target, {
      ...workspace,
      id: "W2",
    });

    expect(rows(card(root, "old")).map((row) => row.getAttribute("aria-expanded"))).toEqual([
      "false",
      "true",
      "false",
    ]);
    expect(root.textContent).toContain("Handle the empty input");
    expect(root.textContent).toContain("Name the empty state");
    const minor = [...root.querySelectorAll("button")].find(
      (element) => element.textContent?.trim() === "1 minor",
    );
    expect(minor?.getAttribute("data-state")).toBe("open");
    expect(rows(card(root, "new"))).toHaveLength(0);

    await update({ runId: "old-run", gate: "verify" });
    expect(rows(card(root, "old")).map((row) => row.getAttribute("aria-expanded"))).toEqual([
      "false",
      "false",
      "true",
    ]);
    expect(root.textContent).toContain("The gates passed.");
  });

  it("does not show a later gate round for an earlier round target", async () => {
    const gated = run({
      state: "passed",
      stageIndex: 2,
      turns: [TASK],
      gateRuns: [
        { stage: "verify", round: 1, state: "failed" },
        { stage: "verify", round: 2, state: "passed" },
      ],
    });
    const { root, update } = await mount([gated], [], {
      runId: "r1",
      gate: "verify",
      round: 1,
    });

    expect(root.textContent).toContain("requested gate output is not available");
    expect(root.textContent).not.toContain("The gates passed.");
    expect(rows(card(root, "default"))).toHaveLength(0);
    expect(card(root, "default").querySelector("a")?.getAttribute("href")).toBe(
      "#/workspaces/W1/chats/chat?pane=pipeline&run=r1",
    );

    await update({ runId: "r1", gate: "verify", round: 2 });
    expect(rows(card(root, "default")).at(-1)?.getAttribute("aria-expanded")).toBe("true");
    expect(root.textContent).toContain("The gates passed.");
  });

  it("does not open another run or turn for a stale destination", async () => {
    const latest = run({ id: "new-run", pipelineId: "new", state: "passed", turns: [TASK] });
    const older = run({ id: "old-run", pipelineId: "old", state: "passed", turns: [TASK] });
    const { root, update } = await mount([latest, older], [], { runId: "missing" });

    expect(root.textContent).toContain("not available in this workspace");
    expect(rows(card(root, "new"))).toHaveLength(0);
    expect(rows(card(root, "old"))).toHaveLength(0);

    await update({ runId: "old-run", turnId: "missing-turn" });
    expect(root.textContent).toContain("requested pipeline turn is not available");
    expect(rows(card(root, "old"))).toHaveLength(0);
    expect(rows(card(root, "new"))).toHaveLength(0);
    expect(card(root, "old").querySelector('a[href*="run=old-run"]')?.getAttribute("href")).toBe(
      "#/workspaces/W1/chats/chat?pane=pipeline&run=old-run",
    );

    const malformed = readWorkspaceTarget(
      "#/workspaces/W1/chats/chat?pane=pipeline&run=old-run&finding=nope",
    ).target;
    await update(malformed);
    expect(root.textContent).toContain("requested pipeline detail is not available");
    expect(rows(card(root, "old"))).toHaveLength(0);
    expect(rows(card(root, "new"))).toHaveLength(0);
  });

  it("shows the elapsed time of an active run in the header, from the first turn to now", async () => {
    vi.setSystemTime(10 * MIN + 5 * MIN);
    const { root } = await mount([run({ turns: [TASK] })]);
    // Not "15 min": the run itself began at 0, before its first turn.
    const text = header(card(root, "default")).textContent;
    expect(text).toContain("5 min");
    expect(text).not.toContain("15 min");
  });

  it.each([
    [
      "a slice name, with the pipeline id as a chip after it",
      { name: "push_line tool" },
      "push_line tool",
      /^push_line toolRunningdefaultbuilt-in/,
    ],
    ["no name, and no extra chip", {}, "default", /^defaultRunningbuilt-in/],
  ])("shows the header button for a run with %s", async (_what, fields, button, text) => {
    const { root } = await mount([run(fields)]);
    const headerEl = header(card(root, "default"));
    expect(headerEl.querySelector("button")?.textContent).toBe(button);
    expect(headerEl.textContent).toMatch(text);
  });

  it("sends the name from the start form only when the Name field is filled", async () => {
    const pipelines = [{ id: "default", source: "built-in" }];
    const { root, sent } = await mount([], pipelines);
    const input = root.querySelector("input") as HTMLInputElement;
    const brief = root.querySelector("textarea") as HTMLTextAreaElement;
    expect(input.maxLength).toBe(80);
    expect(input.placeholder).toBe("Short name of this slice");

    const submit = async () => {
      await fill(brief, "Do it");
      await act(async () => root.querySelector("form")?.requestSubmit());
    };

    await submit();
    await fill(input, "  push_line tool ");
    await submit();
    await fill(input, "   ");
    await submit();

    const path = "pipelines/workspaces/W1/runs";
    expect(sent.map((request) => request.body)).toEqual([
      { pipeline: "default", brief: "Do it" },
      { pipeline: "default", brief: "Do it", name: "push_line tool" },
      { pipeline: "default", brief: "Do it" },
    ]);
    expect(sent[0]?.path).toBe(path);
  });

  it("keeps the log in a closed block in the Gates row, and the failed tests in the notice", async () => {
    const failed = run({
      state: "failed",
      stageIndex: 2,
      message: [
        "gate test failed",
        "1 test failed:",
        "src/a.test.ts > adds",
        "",
        GATE_LOG_HEADING,
        "RAW LOG LINE",
      ].join("\n"),
      turns: [TASK, REVIEW],
    });
    const { root } = await mount([failed]);

    const notice = root.querySelector('[role="alert"]');
    expect(notice?.textContent).toContain("gate test failed");
    expect(notice?.textContent).toContain("src/a.test.ts > adds");
    expect(notice?.textContent).not.toContain("RAW LOG LINE");
    const log = rows(root)[2]?.closest("li")?.querySelector("details");
    expect(log?.open).toBe(false);
    expect(log?.textContent).toContain("RAW LOG LINE");
    await click(root, "default");
    expect(rows(root)).toHaveLength(0);
    expect(root.textContent).toContain("gate test failed");
    expect(root.textContent).toContain("src/a.test.ts > adds");
    expect(root.textContent).not.toContain("RAW LOG LINE");
  });

  it("keeps an older gate's unmarked log out of the failure notice", async () => {
    const failed = run({
      state: "failed",
      stageIndex: 2,
      message: "gate test failed\nRAW LOG LINE",
    });
    const { root } = await mount([failed]);
    expect(root.querySelector('[role="alert"]')?.textContent).toBe("gate test failed");
    expect(root.querySelector("details")?.textContent).toContain("RAW LOG LINE");
    await click(root, "default");
    expect(root.textContent).toContain("gate test failed");
    expect(root.textContent).not.toContain("RAW LOG LINE");
  });

  it("keeps a row the user opened open when new data arrives", async () => {
    const before = run({ turns: [TASK, REVIEW], stageIndex: 1 });
    const { root, send } = await mount([before]);
    expect(expanded(root)).toEqual(["false", "true"]);

    await act(async () => (rows(root)[0] as HTMLElement).click());
    expect(expanded(root)).toEqual(["true", "true"]);

    const more = turn({ id: "t-fix", kind: "fix", stageIndex: 1, createdAt: 13 * MIN });
    await send([{ ...before, turns: [TASK, REVIEW, more] }]);
    expect(expanded(root)).toEqual(["true", "false", "true"]);

    const next = run({ id: "r2", pipelineId: "next" });
    await send([next, { ...before, state: "passed", turns: [TASK, REVIEW, more] }]);
    expect(rows(card(root, "default"))).toHaveLength(0);
    await click(root, "default");
    expect(expanded(card(root, "default"))[0]).toBe("true");
  });
});

describe("Pause and Resume", () => {
  const buttons = (root: HTMLElement) =>
    [...header(card(root, "default")).querySelectorAll("button")].map((b) => b.textContent);

  it("shows Pause on a running run, and a click posts pause", async () => {
    const { root, sent } = await mount([run({})]);
    expect(buttons(root)).toEqual(["default", "Pause", "Cancel"]);
    await click(root, "Pause");
    expect(sent).toEqual([{ method: "POST", path: "pipelines/runs/r1/pause", body: undefined }]);
  });

  it("shows Paused and Resume on a paused run, and a click posts resume", async () => {
    const { root, sent } = await mount([run({ paused: true })]);
    expect(header(card(root, "default")).textContent).toContain("Paused");
    expect(header(card(root, "default")).textContent).not.toContain("Running");
    expect(buttons(root)).toEqual(["default", "Resume", "Cancel"]);
    await click(root, "Resume");
    expect(sent).toEqual([{ method: "POST", path: "pipelines/runs/r1/resume", body: undefined }]);
  });

  it("keeps the Home decision and Cancel but no Pause when folded", async () => {
    const { root, send } = await mount([run({ turns: [TASK] })]);
    await click(root, "default");
    await send([run({ state: "waiting_user", turns: [TASK], message: "Round limit" })]);
    expect(rows(root)).toHaveLength(0);
    expect(root.textContent).toContain("The decision is on Home. Round limit");
    expect(buttons(root)).toEqual(["default", "Cancel"]);
    expect(button(root, "Start another pipeline")).toBeUndefined();
  });
});

describe("Retry and Fresh agent", () => {
  const buttons = (root: HTMLElement) =>
    [...card(root, "default").querySelectorAll("button")].map((b) => b.textContent);

  it("shows Retry and Fresh agent on a blocked run with an open turn, and posts retry and fresh", async () => {
    const open = turn({ id: "t-open" });
    const { root, sent } = await mount([run({ blocked: "no report", turns: [TASK, open] })]);
    await click(root, "default");
    expect(root.textContent).toContain("no report");
    expect(buttons(root)).toContain("Retry");
    expect(buttons(root)).toContain("Fresh agent");
    await click(root, "Retry");
    expect(sent).toEqual([{ method: "POST", path: "pipelines/runs/r1/retry", body: undefined }]);
    await click(root, "Fresh agent");
    expect(sent[1]).toEqual({ method: "POST", path: "pipelines/runs/r1/fresh", body: undefined });
  });

  it("offers only the shared test recheck and Cancel, then keeps both failures on a pass", async () => {
    const current = { stageIndex: 2, turns: [TASK, REVIEW] };
    const gate = { stage: "verify", round: 1 };
    const test = { action: "test", gate: 1 };
    const first = { ...test, runId: "a1", retry: false, status: "failed" as const, log: "failure" };
    const attempts = [first, { ...first, runId: "a2", retry: true }];
    const { root, sent, send } = await mount([
      run({
        ...current,
        blocked: "Waiting",
        recheck: { ...gate, action: "test", failureId: "a2" },
        gateRuns: [{ ...gate, state: "failed", attempts }],
      }),
    ]);
    expect(root.textContent).toContain("Waiting for recheck");
    expect(buttons(root)).toContain("Cancel");
    for (const name of ["Pause", "Retry", "Fresh agent"]) expect(buttons(root)).not.toContain(name);
    await click(root, "Recheck test");
    expect(sent).toEqual([
      { method: "POST", path: "pipelines/runs/r1/recheck", body: { failureId: "a2" } },
    ]);
    await send([
      run({
        ...current,
        state: "passed",
        gateRuns: [
          {
            ...gate,
            state: "passed",
            attempts: [
              ...attempts,
              { ...test, runId: "a3", retry: true, recheck: true, status: "succeeded" },
            ],
          },
        ],
      }),
    ]);
    expect(buttons(root)).not.toContain("Recheck test");
    expect(root.textContent).toContain("Deliberate recheck · succeeded · Intermittent failure");
    expect(root.querySelectorAll("details:not([open])")).toHaveLength(2);
  });

  it("shows Retry but no Fresh agent on a blocked run whose turns all reported", async () => {
    const { root } = await mount([run({ blocked: "uncommitted files", turns: [TASK] })]);
    await click(root, "default");
    expect(root.textContent).toContain("uncommitted files");
    expect(buttons(root)).toContain("Retry");
    expect(buttons(root)).not.toContain("Fresh agent");
  });
});

describe("Stage chat note", () => {
  const NOTE = "The pipeline goes on after this turn. To stop it, use Pause on the Pipeline tab.";
  const OPEN = turn({ id: "t-open", agentId: "stage" });

  async function mountChat(chatId: string, runs: PipelineRun[]) {
    const { ChatPanel } = setUp();
    if (!ChatPanel) throw new Error("the pipelines module did not add its chat panel");
    const asked: string[] = [];
    const api = {
      get: async (path: string) => {
        asked.push(path);
        const agent: Agent = {
          id: chatId,
          workspaceId: "W1",
          role: "worker",
          kind: "stage",
          active: true,
          status: "busy",
          statusSince: 0,
          createdAt: 0,
        };
        return { agent };
      },
      subscribe: (topic: string, onEvent: (raw: unknown) => void) => {
        asked.push(topic);
        onEvent({ type: "runs", runs });
        return () => {};
      },
    } as unknown as ApiClient;
    container = document.body.appendChild(document.createElement("div"));
    const root = container;
    reactRoot = createRoot(root);
    await act(async () =>
      reactRoot?.render(
        <ApiContext value={api}>
          <ChatPanel chatId={chatId} />
        </ApiContext>,
      ),
    );
    return { root, asked };
  }

  it("shows the note in a stage chat with a live turn on a running run", async () => {
    const { root, asked } = await mountChat("stage", [run({ turns: [TASK, OPEN] })]);
    expect(root.textContent).toBe(NOTE);
    expect(asked).toEqual(["agents/stage", "pipelines:W1"]);
  });

  const reported = { ...OPEN, reportedAt: 5 };
  const failed = { ...OPEN, error: "lost" };
  it.each([
    ["the run is paused", { paused: true as const, turns: [TASK, OPEN] }],
    ["the open turn was reported", { turns: [reported] }],
    ["the open turn failed", { turns: [failed] }],
    ["there is no open turn", { turns: [TASK] }],
  ])("shows nothing when %s", async (_why, fields) => {
    const { root } = await mountChat("stage", [run(fields)]);
    expect(root.textContent).toBe("");
  });
});
