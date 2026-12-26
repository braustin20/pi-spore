// @vitest-environment happy-dom
import { runsWeb } from "@pi-spore/mod-runs/web";
import type { WorkspaceTab } from "@pi-spore/mod-workspaces/web";
import {
  type ApiClient,
  ApiContext,
  createInterfaceBroker,
  type WebHost,
} from "@pi-spore/module-api";
import type { Lane, PipelineRun, PipelineTurn, Run, Workspace } from "@pi-spore/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished } from "vitest";
import { agentGraphWeb } from "./web.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api: Lane = {
  runId: "4HF62A",
  id: "api",
  name: "Query API",
  state: "merged",
  wave: 1,
  dependsOn: [],
  pipeline: "default",
  brief: "b",
  createdAt: 2,
};
const ui: Lane = {
  ...api,
  id: "ui",
  name: "Search UI",
  state: "running",
  workspaceId: "search",
  pipelineRunId: "current",
};
const smoke: Lane = { ...api, id: "smoke", name: "Smoke tests", state: "waiting", wave: 2 };
const parent: Run = {
  id: api.runId,
  projectId: "p",
  workspaceId: "w",
  line: "run/search",
  base: "main",
  gates: ["test"],
  state: "running",
  coordinatorAgentId: "owner",
  createdAt: 1,
  lanes: [api, ui, smoke],
  questions: [
    {
      id: "q",
      laneId: "ui",
      agentId: "asker",
      runId: api.runId,
      state: "open",
      createdAt: 5,
      question: "Keep filters after reload?",
    },
  ],
};
const worker: PipelineTurn = {
  id: "task",
  runId: "8BR04Q",
  stageIndex: 0,
  stage: "implement",
  kind: "task",
  role: "worker",
  agentId: "writer",
  round: 1,
  createdAt: 2,
  reportedAt: 3,
  report: { turn: "task", summary: "Added filters." },
};
const design: PipelineTurn = {
  id: "design",
  runId: worker.runId,
  stageIndex: 2,
  stage: "design-review",
  kind: "review",
  role: "reviewer",
  agentId: "designer",
  round: 1,
  createdAt: 4,
};
const code: PipelineTurn = {
  ...design,
  id: "code",
  agentId: "reader",
  stageIndex: 1,
  stage: "code-review",
  reportedAt: 5,
  report: { turn: "code", summary: "OK", verdict: "approve" },
};
const paired: PipelineRun = {
  id: worker.runId,
  workspaceId: "w",
  name: "Filter presets",
  pipelineId: "paired",
  source: "project",
  hash: "h",
  brief: "b",
  askingAgentId: "middle",
  stageIndex: 1,
  state: "running",
  createdAt: 1,
  tests: [],
  gateRuns: [],
  turns: [worker, design, code],
  stages: [
    { name: worker.stage, role: "worker" },
    { name: code.stage, role: "reviewer" },
    { name: design.stage, role: "reviewer", with_previous: true, rounds: 2 },
    { name: "gates", gates: ["test"] },
  ],
};

async function mount(run?: Run, ...pipelines: PipelineRun[]) {
  const broker = createInterfaceBroker();
  const tabs: WorkspaceTab[] = [];
  runsWeb.setup({
    ...broker.forModule(runsWeb),
    addPage: () => {},
    use: () => ({
      setRuns: () => {},
      addPanel: () => {},
      addApprovalView: () => {},
      addTab: (tab: WorkspaceTab) => tabs.push(tab),
    }),
  } as unknown as WebHost);
  const graph = broker.forModule(agentGraphWeb);
  agentGraphWeb.setup({
    use: (key) => (key.owner === "runs" ? graph.use(key) : { setLanding: () => {} }),
  } as WebHost);
  const Tab = tabs.find((tab) => tab.id === "run")?.component;
  if (!Tab) throw new Error("Run tab not registered");
  const topics = new Map<string, (event: unknown) => void>();
  const client = {
    subscribe(topic: string, push: (event: unknown) => void) {
      topics.set(topic, push);
      return () => topics.delete(topic);
    },
  } as unknown as ApiClient;
  const page = document.body.appendChild(document.createElement("div"));
  const root = createRoot(page);
  onTestFinished(() => {
    act(() => root.unmount());
    page.remove();
  });
  await act(async () =>
    root.render(
      <ApiContext value={client}>
        <Tab workspace={{ id: "w", name: "Saved searches" } as Workspace} chatId="middle" />
      </ApiContext>,
    ),
  );
  const send = (topic: string, ...runs: (Run | PipelineRun)[]) =>
    act(async () => topics.get(topic)?.({ type: "runs", runs }));
  await send("runs:list", ...(run ? [run] : []));
  await send("pipelines:w", ...pipelines);
  const views = () => [...page.querySelectorAll("[role=tab]")].map((tab) => tab.textContent);
  const show = (view: string) =>
    act(async () => {
      page
        .querySelectorAll("[role=tab]")
        [views().indexOf(view)]?.dispatchEvent(
          new MouseEvent("mousedown", { bubbles: true, button: 0 }),
        );
      if (view === "Graph") await import("./run-graph.js");
    });
  const edges = () =>
    [...page.querySelectorAll("path[data-source]")].map(
      (edge) =>
        `${edge.getAttribute("data-source")}${edge.hasAttribute("stroke-dasharray") ? " owns " : " -> "}${edge.getAttribute("data-target")}`,
    );
  const links = () => [...page.querySelectorAll("a")].map((a) => a.getAttribute("href"));
  return { page, send, views, show, edges, links };
}

it("distinguishes ownership from a wave join, follows the current lane attempt and opens waiting lane details", async () => {
  const { page, send, views, show, edges, links } = await mount(parent, paired);
  await send(
    "pipelines:search",
    { ...paired, workspaceId: "search", id: "old", blocked: "old block" },
    { ...paired, workspaceId: "search", id: "current" },
  );
  expect(views()).toEqual(["Activity", "Agents", "Graph"]);
  expect(page.querySelector("ol")).not.toBeNull();
  await show("Graph");
  expect(edges()).toEqual(["4HF62A owns api", "4HF62A owns ui", "api -> smoke", "ui -> smoke"]);
  expect(links()).toEqual([
    "#/workspaces/w/chats/owner",
    "#/workspaces/search?pane=pipeline&run=current",
  ]);
  expect(page.textContent).toContain("Search UINeeds answer");
  const waiting = [...page.querySelectorAll<HTMLButtonElement>("button[data-pod]")].find((pod) =>
    pod.textContent?.includes("Smoke tests"),
  );
  expect(waiting?.textContent).toContain("Waiting for Search UI");
  await act(async () => waiting?.click());
  expect(document.activeElement?.textContent).toContain("Smoke tests · Wave 2");
  await show("Graph");
  const contract = { ...api, id: "contract", name: "Contract" };
  await send("runs:list", {
    ...parent,
    lanes: [contract, { ...api, dependsOn: [contract.id] }, { ...ui, dependsOn: [contract.id] }],
  });
  expect(edges()).toEqual(["4HF62A owns contract", "contract -> api", "contract -> ui"]);
  await send("runs:list", { ...parent, lanes: [api, { ...ui, dependsOn: [api.id] }, smoke] });
  expect(views()).toEqual(["Activity", "Agents"]);
  expect(page.querySelector("ol")).not.toBeNull();
  await send("runs:list", { ...parent, lanes: [api, ui] });
  expect(views()).toEqual(["Activity", "Agents"]);
  await send("runs:list", {
    ...parent,
    lanes: [api, ui, { ...smoke, workspaceId: "started", state: "running" }],
  });
  expect(views()).toEqual(["Activity", "Agents"]);
});

it("joins sibling reviews into a later gate and returns to Activity for a serial execution", async () => {
  const serial = {
    ...paired,
    id: "serial",
    stages: paired.stages.map(({ with_previous, ...stage }) => stage),
    state: "passed" as const,
  };
  const { page, show, views, edges, links } = await mount(undefined, paired, serial);
  await show("Graph");
  expect(edges()).toEqual([
    "task -> code",
    "task -> design",
    "code -> 8BR04Q:3",
    "design -> 8BR04Q:3",
  ]);
  expect(page.textContent).toContain("Code reviewApproved");
  expect(page.textContent).toContain("Design reviewRunning");
  expect(page.textContent).toContain("GatesWaiting for reviews");
  expect(links()).toContain("#/workspaces/w/chats/writer");
  expect(links()).toContain("#/workspaces/w/chats/middle?pane=pipeline&run=8BR04Q&turn=code");
  await act(async () => {
    const picker = page.querySelector("select") as HTMLSelectElement;
    picker.value = "pipeline:serial";
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(views()).toEqual(["Activity", "Agents"]);
  expect(page.querySelector("ol")).not.toBeNull();
  await show("Agents");
  expect(page.textContent).toContain("Reviewer");
});

it("keeps early gates beside reviews, joins at the fix and targets only the latest gate round", async () => {
  const { edges, show, links, page } = await mount(undefined, {
    ...paired,
    stages: paired.stages.map((stage) => (stage.gates ? { ...stage, with_previous: true } : stage)),
    turns: [
      worker,
      code,
      {
        ...design,
        reportedAt: 6,
        report: { turn: design.id, summary: "Revise", verdict: "revise" },
      },
      {
        ...worker,
        id: "fix",
        kind: "fix",
        stageIndex: 1,
        stage: code.stage,
        createdAt: 7,
        reportedAt: 8,
        report: { turn: "fix", summary: "Fixed" },
      },
      { ...design, id: "again", round: 2, createdAt: 9 },
    ],
    gateRuns: [
      { stage: "gates", round: 1, state: "passed" },
      { stage: "gates", round: 2, state: "failed" },
    ],
  });
  await show("Graph");
  expect(edges()).toEqual([
    "task -> code",
    "task -> design",
    "task -> 8BR04Q:3:1",
    "code -> fix",
    "design -> fix",
    "8BR04Q:3:1 -> fix",
    "fix -> again",
    "fix -> 8BR04Q:3:2",
  ]);
  expect(page.textContent).toContain("Gates · R2Failed");
  expect(links().filter((href) => href?.includes("gate="))).toEqual([
    "#/workspaces/w/chats/middle?pane=pipeline&run=8BR04Q&gate=gates&round=2",
  ]);
});
