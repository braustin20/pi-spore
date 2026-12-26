// @vitest-environment happy-dom
import { type ApiClient, ApiContext, type WebHost, type WebPage } from "@pi-spore/module-api";
import type { Project, Workspace } from "@pi-spore/shared";
import { TooltipProvider } from "@pi-spore/ui";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { type WorkspaceView, workspacesWeb } from "./web.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project: Project = {
  id: "p1",
  name: "Game",
  slug: "game",
  path: "/tmp/game",
  vcs: "git",
  traits: [],
  createdAt: 0,
};

const projectTwo: Project = {
  ...project,
  id: "p2",
  name: "Tools",
  slug: "tools",
  path: "/tmp/tools",
};

const visitsKey = "pi-spore.project-agents.visits";

const workspace = (id: string, planner = false, projectId = "p1"): Workspace => ({
  id,
  projectId,
  name: planner ? "Plan" : `Work ${id}`,
  slug: id,
  isolation: planner ? "in-place" : "new",
  planner,
  path: `/tmp/${id}`,
  state: "active",
  createdAt: 0,
  updatedAt: 0,
});

const pages: WebPage[] = [];
const main = vi.fn();
let view: WorkspaceView | undefined;
workspacesWeb.setup({
  provide: (_key: unknown, provided: WorkspaceView) => {
    view = provided;
    provided.setMemory(({ project }) => <div>Notes for {project.name}</div>);
    provided.setMain(({ workspace, chatId, projectAgent }) => {
      main(workspace.id, chatId);
      return <div>{projectAgent?.header}</div>;
    });
  },
  addPage: (page: WebPage) => pages.push(page),
} as unknown as WebHost);

function ProjectAgentProbe({
  useHref,
  useData,
}: {
  useHref: () => string | undefined;
  useData: WorkspaceView["useProjectAgentData"];
}) {
  const href = useHref();
  const data = useData();
  return (
    <div
      data-testid="probe"
      data-href={href}
      data-projects={data.projects?.map((each) => each.id).join(",") ?? ""}
      data-workspaces={data.workspaces?.map((each) => each.id).join(",") ?? ""}
    />
  );
}

let container: HTMLElement;
let root: Root;
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.location.hash = "";
  localStorage.clear();
  main.mockClear();
  vi.restoreAllMocks();
});

function setup(workspaces: Workspace[], projects = [project]) {
  const send = vi.fn(async () => ({ workspace: workspace("plan", true) }));
  const api = {
    get: async () => ({ projects }),
    send,
    subscribe: (_topic: string, onEvent: (event: unknown) => void) => {
      onEvent({ type: "snapshot", workspaces });
      return () => {};
    },
  } as unknown as ApiClient;
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  const show = async (path: string, params: Record<string, string> = {}) => {
    const Page = pages.find((each) => each.path === path)?.component;
    if (!Page) throw new Error(`No page for ${path}`);
    await act(async () => {
      root.render(
        <ApiContext value={api}>
          <TooltipProvider>
            <Page params={params} />
          </TooltipProvider>
        </ApiContext>,
      );
    });
  };
  const showProbe = async () => {
    const useHref = pages.find((each) => each.path === "/project-agents")?.rail?.useHref;
    const useData = view?.useProjectAgentData;
    if (!useHref || !useData) throw new Error("No Project Agent rail or data hook");
    await act(async () => {
      root.render(
        <ApiContext value={api}>
          <ProjectAgentProbe useHref={useHref} useData={useData} />
        </ApiContext>,
      );
    });
    return container.querySelector<HTMLElement>('[data-testid="probe"]');
  };
  return { show, showProbe, send };
}

it("lists every project without opening a chat and resolves only the chosen Project Agent", async () => {
  const { show, send } = setup([], [project, { ...project, id: "p2", name: "Tools" }]);
  await show("/project-agents");
  const links = [...container.querySelectorAll("nav a")];
  expect(links.map((link) => link.textContent)).toEqual(["Game0 workspaces", "Tools0 workspaces"]);
  expect(send).not.toHaveBeenCalled();
  expect(main).not.toHaveBeenCalled();
  expect(localStorage.getItem(visitsKey)).toBeNull();
  const href = links[0]?.getAttribute("href");
  expect(href).toBe("#/project-agents/p1");
  await show("/workspaces");
  expect(container.querySelector('section[aria-label="Game"] a')?.getAttribute("href")).toBe(href);
  expect(send).not.toHaveBeenCalled();
  expect(localStorage.getItem(visitsKey)).toBeNull();
  await show("/project-agents/:projectId", { projectId: "p1" });
  expect(send).toHaveBeenCalledExactlyOnceWith("POST", "workspaces/planner", { projectId: "p1" });
  expect(localStorage.getItem(visitsKey)).toBe(JSON.stringify(["p1"]));
  expect(main).toHaveBeenCalledWith("plan", undefined);
  expect(container.querySelector("h1")?.textContent).toContain("Game");
  expect(container.querySelector('a[aria-current="page"]')?.textContent).toBe("Chat");
  expect(container.textContent).not.toContain("Details");
});

it("switches projects in Memory without resolving a planner until Chat opens", async () => {
  const { show, send } = setup([], [project, projectTwo]);
  const memory = "/project-agents/:projectId/memory";
  await show(memory, { projectId: "p2" });
  expect(container.textContent).toContain("Notes for Tools");
  await act(async () => {
    const opened = new Promise<void>((resolve) =>
      window.addEventListener("hashchange", () => resolve(), { once: true }),
    );
    container.querySelector<HTMLButtonElement>('button[aria-label="Agents"]')?.click();
    await opened;
  });
  expect(document.querySelector('a[href="#/project-agents/p1/memory"]')?.textContent).toBe("Game");
  await act(async () => {
    const closed = new Promise<void>((resolve) =>
      window.addEventListener("hashchange", () => resolve(), { once: true }),
    );
    document.querySelector<HTMLButtonElement>('button[aria-label="Close"]')?.click();
    await closed;
  });
  await show(memory, { projectId: "p1" });
  expect(container.textContent).toContain("Notes for Game");
  expect(container.textContent).not.toContain("Notes for Tools");
  expect(main).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(container.querySelector('a[href="#/project-agents/p1"]')?.textContent).toBe("Chat");
  await show("/project-agents/:projectId", { projectId: "p1" });
  expect(main).toHaveBeenCalledWith("plan", undefined);
  expect(container.querySelector('a[href="#/project-agents/p1/memory"]')?.textContent).toBe(
    "Memory",
  );
});

it("does not offer a Project Agent for a removed project", async () => {
  const gone = (id: string, planner = false) => ({ ...workspace(id, planner), projectId: "gone" });
  const { show } = setup([gone("w9"), gone("plan9", true)]);
  await show("/workspaces");
  expect(container.textContent).toContain("Work w9");
  expect(container.querySelectorAll('a[href^="#/project-agents/"]')).toHaveLength(1);
  expect(container.querySelector('a[href="#/project-agents/gone"]')).toBeNull();
});

it("reports a failed planner creation without opening a chat", async () => {
  const { show, send } = setup([]);
  send.mockRejectedValueOnce(new Error("Project p1 not found"));
  await show("/project-agents/:projectId", { projectId: "p1" });
  expect(container.textContent).toContain("Project p1 not found");
  expect(main).not.toHaveBeenCalled();
  expect(localStorage.getItem(visitsKey)).toBeNull();
});

it("resumes the last resolved project after remount, including an older chat", async () => {
  const planners = [workspace("plan1", true), workspace("plan2", true, "p2")];
  const first = setup(planners, [project, projectTwo]);
  await first.show("/project-agents/:projectId", { projectId: "p1" });
  await first.show("/project-agents/:projectId/chats/:chatId", {
    projectId: "p2",
    chatId: "old",
  });
  expect(main).toHaveBeenLastCalledWith("plan2", "old");
  expect(localStorage.getItem(visitsKey)).toBe(JSON.stringify(["p2", "p1"]));

  act(() => root.unmount());
  container.remove();
  const second = setup(planners, [project, projectTwo]);
  const probe = await second.showProbe();
  expect(probe?.getAttribute("data-href")).toBe("#/project-agents/p2");
  expect(probe?.getAttribute("data-projects")).toBe("p2,p1");
  expect(probe?.getAttribute("data-workspaces")).toBe("plan1,plan2");
});

it("keeps the directory for a removed newest visit and ignores ordinary workspaces", async () => {
  localStorage.setItem(visitsKey, JSON.stringify(["gone", "p2", "p1"]));
  const { show, showProbe, send } = setup(
    [workspace("plan", true), workspace("w1")],
    [project, projectTwo],
  );
  const probe = await showProbe();
  expect(probe?.getAttribute("data-href")).toBe("#/project-agents");
  expect(probe?.getAttribute("data-projects")).toBe("p2,p1");

  await show("/project-agents");
  expect([...container.querySelectorAll("nav a bdi")].map((label) => label.textContent)).toEqual([
    "Game",
    "Tools",
  ]);
  await show("/workspaces/:workspaceId", { workspaceId: "w1" });
  expect(
    container.querySelector('aside[aria-label="Workspace details"], [aria-label="Show details"]'),
  ).not.toBeNull();
  await show("/project-agents/:projectId", { projectId: "gone" });
  expect(container.textContent).toContain("No such project.");
  expect(send).not.toHaveBeenCalled();
  expect(localStorage.getItem(visitsKey)).toBe(JSON.stringify(["gone", "p2", "p1"]));
});

it("replaces legacy planner links with the same destination, keeping the chat and ordinary workspace details", async () => {
  const { show, send } = setup([workspace("plan", true), workspace("w1")]);
  const replace = vi.spyOn(window.location, "replace").mockImplementation(() => {});
  await show("/workspaces/:workspaceId", { workspaceId: "plan" });
  expect(replace).toHaveBeenLastCalledWith("#/project-agents/p1");
  await show("/workspaces/:workspaceId/chats/:chatId", { workspaceId: "plan", chatId: "old" });
  expect(replace).toHaveBeenLastCalledWith("#/project-agents/p1/chats/old");
  expect(main).not.toHaveBeenCalled();
  await show("/project-agents/:projectId/chats/:chatId", { projectId: "p1", chatId: "old" });
  expect(main).toHaveBeenCalledWith("plan", "old");
  expect(send).not.toHaveBeenCalled();
  expect(container.querySelector('[aria-label="Show details"]')).toBeNull();
  await show("/workspaces/:workspaceId", { workspaceId: "w1" });
  expect(
    container.querySelector('aside[aria-label="Workspace details"], [aria-label="Show details"]'),
  ).not.toBeNull();
});
