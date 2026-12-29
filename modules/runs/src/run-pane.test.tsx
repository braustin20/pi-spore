// @vitest-environment happy-dom
import type { WorkspaceTab } from "@pi-spore/mod-workspaces/web";
import { type ApiClient, ApiContext, type WebHost } from "@pi-spore/module-api";
import {
  GATE_LOG_HEADING,
  type Lane,
  type PipelineRun,
  type PipelineTurn,
  type Run,
  type Workspace,
} from "@pi-spore/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { runsWeb } from "./web.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const minute = (n: number) => (600 + n) * 60000;
const lane = (name: string, id: string, state: Lane["state"]): Lane => ({
  name,
  id,
  state,
  wave: 1,
  runId: "7C3XP9",
  dependsOn: [],
  brief: "brief",
  pipeline: "default",
  workspaceId: id,
  pipelineRunId: `${id}1`,
  createdAt: minute(id === "csv" ? 2 : 3),
});
const csv = lane("CSV writer", "csv", "running");
const parent: Run = {
  id: "7C3XP9",
  projectId: "project",
  workspaceId: "export",
  line: "run/export-orders",
  base: "main",
  gates: ["test"],
  state: "running",
  coordinatorAgentId: "coordinator",
  createdAt: minute(1),
  lanes: [csv, lane("Download", "button", "failed")],
  questions: [],
};
const asked: Run = {
  ...parent,
  questions: [
    {
      id: "q",
      laneId: csv.id,
      agentId: "lane-worker",
      runId: parent.id,
      state: "open",
      createdAt: minute(6),
      question: "Headers?",
    },
  ],
};
const task: PipelineTurn = {
  id: "write",
  agentId: "worker",
  stage: "implement",
  stageIndex: 0,
  kind: "task",
  role: "worker",
  round: 1,
  runId: "csv1",
  model: "provider/astra",
  createdAt: minute(5),
  reportedAt: minute(11),
  report: { turn: "write", summary: "Added escaping for quotes." },
};
const openReview: PipelineTurn = {
  id: "review1",
  agentId: "reader",
  stage: "review",
  stageIndex: 1,
  kind: "review",
  role: "reviewer",
  round: 1,
  runId: "csv1",
  model: "provider/sonnet",
  createdAt: minute(12),
};
const review: PipelineTurn = {
  ...openReview,
  reportedAt: minute(13),
  report: {
    turn: "review1",
    summary: "Revise",
    verdict: "revise",
    findings: [
      { severity: "minor", title: "Spelling" },
      { severity: "blocking", title: "Empty rows lose a column." },
    ],
  },
};
const base: PipelineRun = {
  id: "csv1",
  workspaceId: "csv",
  pipelineId: "default",
  name: "CSV writer",
  source: "built-in",
  hash: "h",
  brief: "b",
  askingAgentId: "coordinator",
  stageIndex: 1,
  state: "running",
  stages: [
    { name: "implement", role: "worker" },
    { name: "review", role: "reviewer" },
    { name: "verify", gates: ["test"], with_previous: true },
  ],
  createdAt: minute(4),
  tests: [],
  turns: [],
  gateRuns: [],
};
const writer: PipelineRun = {
  ...base,
  blocked: "Review interrupted. Retry in Pipeline.",
  turns: [
    task,
    review,
    {
      ...task,
      kind: "fix",
      id: "fix",
      createdAt: minute(14),
      reportedAt: minute(15),
      report: { turn: "fix", summary: "Fixed empty rows." },
    },
    {
      ...openReview,
      id: "review2",
      agentId: "second",
      round: 2,
      createdAt: minute(16),
    },
  ],
  gateRuns: [{ stage: "verify", round: 2, state: "passed" }],
};
const download: PipelineRun = {
  ...base,
  id: "button1",
  workspaceId: "button",
  name: "Download",
  pipelineId: "light",
  state: "failed",
  stages: [
    { name: "implement", role: "worker" },
    { name: "verify", gates: ["test"] },
  ],
  message: `gate test failed\n${GATE_LOG_HEADING}\nexpected 3`,
  endedAt: minute(18),
  turns: [
    {
      ...task,
      id: "button-task",
      runId: "button1",
      agentId: "builder",
      reportedAt: minute(13),
      report: { turn: "button-task", summary: "Added the export button." },
    },
  ],
  gateRuns: [
    { stage: "verify", round: 1, state: "passed" },
    { stage: "verify", round: 2, state: "failed" },
  ],
};
const single: PipelineRun = {
  ...base,
  pipelineId: "light",
  stages: download.stages,
  id: "8HK2W4",
  workspaceId: "labels",
  name: "Export labels",
  state: "passed",
  endedAt: minute(18),
  turns: [
    {
      ...task,
      runId: "8HK2W4",
      report: { turn: "write", summary: "Added column labels to the CSV file." },
    },
  ],
  gateRuns: [{ stage: "verify", round: 1, state: "passed" }],
};

let root: Root;
let page: HTMLElement;
afterEach(() => {
  act(() => root.unmount());
  page.remove();
});

async function mount(id: string, tabId = "run") {
  const tabs: WorkspaceTab[] = [];
  runsWeb.setup({
    provide: () => {},
    addPage: () => {},
    use: () => ({
      setRuns: () => {},
      addPanel: () => {},
      addApprovalView: () => {},
      addTab: (tab: WorkspaceTab) => tabs.push(tab),
    }),
  } as unknown as WebHost);
  const Tab = tabs.find((tab) => tab.id === tabId)?.component;
  if (!Tab) throw new Error("Run tab not registered");
  const listeners = new Map<string, (event: unknown) => void>();
  const api = {
    subscribe(topic: string, callback: (event: unknown) => void) {
      listeners.set(topic, callback);
      return () => listeners.delete(topic);
    },
  } as unknown as ApiClient;
  page = document.body.appendChild(document.createElement("div"));
  root = createRoot(page);
  const open = (workspaceId: string) =>
    act(async () =>
      root.render(
        <ApiContext value={api}>
          <Tab
            key={workspaceId}
            workspace={
              { id: workspaceId, projectId: "project", name: "Export orders" } as Workspace
            }
            chatId="middle"
          />
        </ApiContext>,
      ),
    );
  await open(id);
  const send = (topic: string, ...runs: (Run | PipelineRun)[]) =>
    act(async () => listeners.get(topic)?.({ type: "runs", runs }));
  const select = (value: string) =>
    act(async () => {
      const picker = page.querySelector("select") as HTMLSelectElement;
      picker.value = value;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
  const agents = () =>
    act(async () => {
      page
        .querySelectorAll("[role=tab]")[1]
        ?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
  const links = () => [...page.querySelectorAll("a")].map((link) => link.getAttribute("href"));
  return { open, send, listeners, select, agents, links };
}

it("keeps the original Work title, findings and links during a fifth implementation", async () => {
  const { send, links } = await mount("csv", "work");
  await send("runs:list");
  const earlier = [4, 3, 2, 1].map((i) => ({
    ...base,
    id: `r${i}`,
    rootId: "r1",
    ...(i > 1 && { previousRunId: `r${i - 1}` }),
    createdAt: minute(i),
    state: "changes_requested" as const,
    endedAt: minute(i + 1),
    turns: [task, review],
  }));
  const current: PipelineRun = {
    ...base,
    id: "r5",
    rootId: "r1",
    previousRunId: "r4",
    name: "Finish quoting",
    createdAt: minute(5),
    stageIndex: 0,
    turns: [{ ...openReview, kind: "task", role: "worker", stage: "implement", stageIndex: 0 }],
  };
  await send("pipelines:csv", current, ...earlier);
  expect(page.textContent).toContain("CSV writer");
  expect(page.textContent).toContain("4 revisions");
  expect(page.textContent).toContain("Correction 4 · Finish quoting");
  expect(page.textContent).toContain("blockingEmpty rows lose a column.");
  expect(links()).toContain(
    "#/workspaces/csv/chats/middle?pane=pipeline&run=r4&turn=review1&finding=2",
  );
  await send("pipelines:csv", { ...current, state: "passed", endedAt: minute(11) }, ...earlier);
  expect(page.textContent).toContain("10 min elapsed");
  expect(page.textContent).not.toContain("Outstanding findings");
});

it("clears only the approving stage's findings when a correction fails its gate", async () => {
  const { send, links } = await mount("csv", "work");
  await send("runs:list");
  const other: PipelineTurn = {
    ...review,
    id: "second",
    stage: "second",
    agentId: "reader2",
    stageIndex: 2,
    report: {
      turn: "second",
      summary: "Revise",
      verdict: "revise",
      findings: [{ severity: "important", title: "Check quoting" }],
    },
  };
  const first: PipelineRun = {
    ...base,
    rootId: base.id,
    state: "changes_requested",
    endedAt: minute(14),
    stages: [
      ...base.stages.slice(0, 2),
      { name: "second", role: "reviewer" },
      ...base.stages.slice(2),
    ],
    turns: [task, review, other],
  };
  const approve = (turn: PipelineTurn): PipelineTurn => ({
    ...turn,
    runId: "csv2",
    id: `fixed-${turn.id}`,
    report: { turn: `fixed-${turn.id}`, summary: "Fixed", verdict: "approve" },
  });
  const next: PipelineRun = {
    ...base,
    id: "csv2",
    rootId: first.id,
    previousRunId: first.id,
    stages: first.stages,
    stageIndex: 2,
    createdAt: minute(15),
    turns: [approve(review)],
  };
  await send("pipelines:csv", next, first);
  expect.soft(page.textContent).not.toContain("Empty rows lose a column.");
  expect(page.textContent).toContain("Check quoting");
  expect(links()).toContain("#/workspaces/csv/chats/middle?pane=pipeline&run=csv1&turn=review1");
  await send(
    "pipelines:csv",
    {
      ...next,
      state: "failed",
      endedAt: minute(18),
      turns: [...next.turns, approve(other)],
      gateRuns: [{ stage: "verify", round: 1, state: "failed" }],
    },
    first,
  );
  expect(page.textContent).not.toContain("Outstanding findings");
  expect(page.textContent).toContain("Failed");
});

it("shows current Work and the unnamed root title when the lane points to an older pass", async () => {
  const { send, links } = await mount("csv", "work");
  await send("runs:list", parent);
  const { name: _name, ...unnamed } = base;
  const first: PipelineRun = {
    ...unnamed,
    rootId: base.id,
    state: "changes_requested",
    endedAt: minute(14),
    turns: [task, review],
  };
  const next: PipelineRun = {
    ...base,
    id: "csv2",
    rootId: base.id,
    previousRunId: first.id,
    name: "Restore columns",
    stageIndex: 0,
    createdAt: minute(15),
    turns: [
      {
        ...openReview,
        runId: "csv2",
        id: "repair",
        agentId: "fresh",
        kind: "task",
        stage: "implement",
        stageIndex: 0,
        role: "worker",
        createdAt: minute(15),
        model: "provider/new",
      },
    ],
  };
  await send("pipelines:csv", next, first);
  expect(page.querySelector("h2")?.textContent).toBe("default");
  expect(page.textContent).toContain("Correction 1 · Restore columns");
  expect(page.textContent).toContain("Revising · implement");
  expect(page.textContent).toContain("task · Round 2");
  expect(page.textContent).toContain("provider/new");
  expect(page.textContent).not.toContain("provider/sonnet");
  expect(page.textContent).toContain("blockingEmpty rows lose a column.");
  expect(links()).toContain("#/workspaces/csv/chats/middle?pane=pipeline&run=csv1&turn=review1");
  expect(links()).toContain("#/workspaces/csv/chats/middle?pane=pipeline&run=csv2");
  await send("pipelines:csv", { ...next, state: "passed", endedAt: minute(20) }, first);
  expect(page.textContent).toContain("16 min elapsed");
  expect(page.textContent).toContain("All complete");
  expect(page.textContent).not.toContain("Outstanding findings");
});

it("separates lane failure from stage progress and inspects the linked worker in place", async () => {
  const source = "#/workspaces/export/chats/middle";
  window.location.hash = source;
  const { send, open, links } = await mount("export", "work");
  const openHistory = async () => {
    const history = [...page.querySelectorAll("details")].at(-1) as HTMLDetailsElement;
    await act(async () => {
      history.open = true;
      history.dispatchEvent(new Event("toggle"));
    });
    return history;
  };
  await send("runs:list", asked);
  await send("pipelines:export", { ...single, workspaceId: "export" });
  await send("pipelines:csv", writer);
  await send("pipelines:button", { ...single, workspaceId: "button" }, download);
  expect(page.textContent).toContain("0 of 2 merged");
  expect(page.textContent).toContain("Pipeline · Blocked");
  expect(page.querySelector("details:nth-of-type(2) summary")?.textContent).toContain("Failed");
  expect(links()).toContain("#/workspaces/button?pane=pipeline&run=button1");
  const history = await openHistory();
  expect(
    history.querySelector('a[href="#/workspaces/csv/chats/lane-worker"]')?.textContent,
  ).toContain("Transcript");
  const worker = [...page.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("CSV writer"),
  );
  await act(async () => worker?.click());
  expect(window.location.hash).toBe(`${source}?pane=inspect%3Aworker`);
  await act(async () => {
    window.location.hash = "#/workspaces/button/chats/middle";
  });
  await open("button");
  await send("runs:list", parent);
  await send("pipelines:button", { ...single, workspaceId: "button" }, download);
  expect(page.textContent).toContain("Step 2 of 2");
  expect(page.textContent).not.toContain("CSV writer");
  expect(links()).toContain(
    "#/workspaces/button/chats/middle?pane=pipeline&run=button1&gate=verify&round=2",
  );
  await open("labels");
  await send("runs:list", parent);
  await send("pipelines:labels", single);
  expect(page.textContent).toContain("All complete");
  expect((await openHistory()).textContent).toContain("Added column labels");
});

it("orders parallel lane handoffs and targets the blocking finding, stalled turn and latest failed gate", async () => {
  const { send, links, agents, listeners } = await mount("export");
  await send("runs:list", parent);
  await send("pipelines:export", { ...single, workspaceId: "export" });
  await send("pipelines:button", download);
  await send("pipelines:csv", { ...single, workspaceId: "csv", name: csv.name }, writer);
  expect(listeners.size).toBe(4);
  expect(page.textContent).toContain("CSV writer: review blocked");
  expect(page.textContent).toContain("Download: gate failed");
  const rows = [...page.querySelectorAll("li")].map((row) => row.textContent);
  expect(rows.slice(5)).toEqual(
    [
      "Added escaping",
      "Added the export button",
      "Empty rows lose",
      "Fixed empty",
      "Pipeline failed",
    ].map((text) => expect.stringContaining(text)),
  );
  expect(links()).toContain("#/workspaces/csv?pane=pipeline&run=csv1&turn=review1&finding=2");
  await agents();
  expect(page.textContent).toContain("provider/sonnet · Round 2");
  expect(links()).toEqual(
    expect.arrayContaining([
      "#/workspaces/csv?pane=pipeline&run=csv1&turn=review2",
      "#/workspaces/button?pane=pipeline&run=button1&gate=verify&round=2",
      "#/workspaces/button?pane=changes",
    ]),
  );
  await send("runs:list", { ...parent, state: "finished", coordinatorAgentId: "replacement" });
  expect(links()).toContain("#/workspaces/export/chats/replacement");
  expect(links()).not.toContain("#/workspaces/export/chats/coordinator");
});

it("shows a blocked launch rather than the previous stage in the overview and agents", async () => {
  const { send, agents, links } = await mount("export");
  const blocked = "Confirm approval before Retry.";
  const starting = lane("Download", "button", "starting");
  await send("runs:list", {
    ...parent,
    state: "finished",
    lanes: [{ ...starting, blocked, launchJobId: "job" }],
  });
  await send("pipelines:export");
  await send("pipelines:button", download);
  expect(page.textContent).toContain("Launch blocked");
  expect(page.textContent).toContain(blocked);
  await agents();
  expect(page.querySelector("section")?.textContent).toContain(blocked);
  expect(links().some((link) => link?.includes("button1"))).toBe(false);
  await send("runs:list", { ...parent, lanes: [starting] });
  expect(page.textContent).not.toContain(blocked);
  expect(page.textContent).toContain("Starting");
});

it("keeps observed attempts and the reader's row through replay, then isolates context and workspace changes", async () => {
  const { send, select, open, listeners } = await mount("csv");
  await send("pipelines:csv", { ...single, workspaceId: "csv" }, writer);
  await send("runs:list", parent);
  expect(page.querySelector("select")?.value).toBe("pipeline:csv1");
  expect(listeners.has("pipelines:button")).toBe(false);
  await select("run:7C3XP9");
  await send("pipelines:button", download);
  const stale = listeners.get("pipelines:button");
  const list = page.querySelector("ol") as HTMLOListElement;
  Object.defineProperties(list, { clientHeight: { value: 100 }, scrollHeight: { value: 500 } });
  const row = list.children[5] as HTMLElement;
  row.getBoundingClientRect = () =>
    ({ top: Array.from(list.children).indexOf(row) * 50 - list.scrollTop, bottom: 50 }) as DOMRect;
  list.scrollTop = 260;
  list.dispatchEvent(new Event("scroll"));
  await send("runs:list", asked);
  expect(list.scrollTop).toBe(310);
  await send("runs:list", asked);
  await send("runs:list", {
    ...parent,
    lanes: [csv, { ...lane("Download", "button", "running"), pipelineRunId: "retry" }],
  });
  await send("pipelines:button", {
    ...base,
    workspaceId: "button",
    id: "retry",
    createdAt: minute(19),
  });
  expect(list.textContent?.match(/Pipeline failed/g)).toHaveLength(1);
  expect(list.textContent?.match(/Headers\?/g)).toHaveLength(1);
  expect(page.textContent).not.toContain("Download: gate failed");
  await select("pipeline:8HK2W4");
  await send("pipelines:csv", writer);
  expect(listeners.has("pipelines:button")).toBe(false);
  expect(page.querySelector("select")?.value).toBe("pipeline:8HK2W4");
  await select("run:7C3XP9");
  await act(async () =>
    stale?.({ type: "runs", runs: [{ ...download, id: "retry", endedAt: minute(25) }] }),
  );
  expect(page.querySelector("ol")?.textContent?.match(/Pipeline failed/g)).toHaveLength(1);
  await open("button");
  await send("runs:list", parent);
  await send("pipelines:button", download);
  expect(page.querySelector("select")?.value).toBe("pipeline:button1");
  expect(page.querySelector("ol")?.textContent).not.toContain("CSV writer");
});

it("shows a completed single worker without inventing a lane or gate time", async () => {
  const { send, agents, links } = await mount("labels");
  await send("runs:list", parent);
  await send("pipelines:labels");
  expect(page.querySelector("select")).toBeNull();
  await send("pipelines:labels", single);
  await send("pipelines:labels", {
    ...base,
    id: single.id,
    workspaceId: single.workspaceId,
    blocked: "old error",
  });
  expect(page.textContent).toContain("Partial history");
  expect(page.textContent).not.toContain("old error");
  expect(page.querySelectorAll("time")).toHaveLength(3);
  expect(links()).toContain("#/workspaces/labels/chats/middle?pane=pipeline&run=8HK2W4");
  await agents();
  expect(page.textContent).not.toContain("Wave");
  expect(page.textContent).toContain("Gates passed");
  expect(page.textContent).toContain("Added column labels");
  expect(links()).toContain("#/workspaces/labels/chats/worker");
  expect(links()).toContain("#/workspaces/labels/chats/middle?pane=changes");
});
