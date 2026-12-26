// @vitest-environment happy-dom
import { type AgentsWeb, agentsWeb } from "@pi-spore/mod-agents/web";
import { type WorkspaceView, workspacesWeb } from "@pi-spore/mod-workspaces/web";
import { type ApiClient, ApiContext, type WebHost } from "@pi-spore/module-api";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished } from "vitest";
import { runsWeb } from "./web.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let view: WorkspaceView;
let groups: ReturnType<WorkspaceView["useNavigation"]>;
function Probe() {
  groups = view.useNavigation();
  return null;
}

it("nests only linked lanes under active coordinators and separates user and agent waits", async () => {
  workspacesWeb.setup({
    provide: (_: unknown, value: WorkspaceView) => {
      view = value;
    },
    addPage: () => {},
  } as unknown as WebHost);
  agentsWeb.setup({
    provide: (_: unknown, agents: AgentsWeb) =>
      agents.setUserWaits(
        () =>
          new Map([
            ["a", "question"],
            ["b", "approval"],
          ]),
      ),
    use: () => ({ ...view, addSection: () => {} }),
  } as unknown as WebHost);
  runsWeb.setup({
    provide: () => {},
    addPage: () => {},
    use: () => ({ ...view, addApprovalView: () => {} }),
  } as unknown as WebHost);

  const project = {
    name: "Maps",
    slug: "maps",
    vcs: "git",
    path: "/maps",
    traits: [],
    createdAt: 0,
  };
  const workspaces = ["plan", "work", "run", "child"].map((id) => ({
    id,
    name: "Same name",
    slug: id,
    projectId: "p",
    path: `/${id}`,
    isolation: "new",
    planner: id === "plan",
    state: "active",
    createdAt: 0,
    updatedAt: 0,
  }));
  const worker = {
    role: "orchestrator",
    kind: "worker",
    active: true,
    statusSince: 0,
    createdAt: 0,
  };
  const run = {
    id: "r",
    projectId: "p",
    workspaceId: "run",
    coordinatorAgentId: "boss",
    line: "run/maps",
    state: "running",
    base: "main",
    gates: [],
    questions: [],
    createdAt: 0,
    lanes: [
      {
        id: "l",
        runId: "r",
        name: "Tiles",
        workspaceId: "child",
        wave: 1,
        dependsOn: [],
        brief: "tiles",
        pipeline: "default",
        state: "running",
        createdAt: 0,
      },
    ],
  };
  const topics = new Map<string, (event: unknown) => void>();
  const api = {
    get: async () => ({
      projects: [
        { ...project, id: "q" },
        { ...project, id: "p" },
      ],
    }),
    subscribe(topic: string, push: (event: unknown) => void) {
      topics.set(topic, push);
      return () => topics.delete(topic);
    },
  } as unknown as ApiClient;
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => {
    act(() => root.unmount());
    localStorage.clear();
  });
  localStorage.setItem("pi-spore.project-agents.visits", '["p"]');
  await act(async () =>
    root.render(
      <ApiContext value={api}>
        <Probe />
      </ApiContext>,
    ),
  );
  act(() => {
    topics.get("workspaces:list")?.({ type: "snapshot", workspaces });
    topics.get("agents:list")?.({
      type: "snapshot",
      agents: [
        { ...worker, role: "planner", id: "p1", workspaceId: "plan", status: "busy" },
        { ...worker, id: "a", workspaceId: "work", status: "idle" },
        { ...worker, id: "b", workspaceId: "child", status: "waiting" },
      ],
    });
    topics.get("runs:list")?.({ type: "runs", runs: [run] });
  });
  expect(groups?.map((group) => group.project.id)).toEqual(["p", "q"]);
  expect(groups?.[0]?.status?.tone).toBe("run");
  expect(groups?.[0]?.workspaces).toMatchObject([
    { href: "#/workspaces/work", status: { wait: "user" }, lanes: [] },
    {
      href: "#/workspaces/run",
      run: { id: "r" },
      lanes: [{ href: "#/workspaces/child", lane: { id: "l" }, status: { wait: "agent" } }],
    },
  ]);
  act(() => {
    const lanes = run.lanes.map((lane) => ({ ...lane, state: "passed" }));
    topics.get("runs:list")?.({ type: "runs", runs: [{ ...run, lanes }] });
    topics.get("agents:list")?.({
      type: "agent",
      agent: { ...worker, id: "b", workspaceId: "child", status: "idle" },
    });
  });
  expect(groups?.[0]?.workspaces[1]?.lanes).toMatchObject([
    { lane: { state: "passed" }, status: { wait: "user" } },
  ]);
  act(() => topics.get("workspaces:list")?.({ type: "removed", id: "run" }));
  expect(groups?.[0]?.workspaces.map((row) => row.workspace.id)).toEqual(["work", "child"]);
});
