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

const workspace = (id: string, planner = false): Workspace => ({
  id,
  projectId: "p1",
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
workspacesWeb.setup({
  provide: (_key: unknown, view: WorkspaceView) =>
    view.setMain(({ workspace, chatId, projectAgent }) => {
      main(workspace.id, chatId);
      return (
        <p>
          {projectAgent?.switcher}
          {projectAgent?.name}
        </p>
      );
    }),
  addPage: (page: WebPage) => pages.push(page),
} as unknown as WebHost);

let container: HTMLElement;
let root: Root;
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.location.hash = "";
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
  return { show, send };
}

it("lists every project without opening a chat and resolves only the chosen Project Agent", async () => {
  const { show, send } = setup([], [project, { ...project, id: "p2", name: "Tools" }]);
  await show("/project-agents");
  const links = [...container.querySelectorAll("a")];
  expect(links.map((link) => link.textContent)).toEqual(["Game", "Tools"]);
  expect(send).not.toHaveBeenCalled();
  expect(main).not.toHaveBeenCalled();
  const href = links[0]?.getAttribute("href");
  expect(href).toBe("#/project-agents/p1");
  await show("/workspaces");
  expect(container.querySelector('[role="group"] a')?.getAttribute("href")).toBe(href);
  expect(send).not.toHaveBeenCalled();
  await show("/project-agents/:projectId", { projectId: "p1" });
  expect(send).toHaveBeenCalledExactlyOnceWith("POST", "workspaces/planner", { projectId: "p1" });
  expect(main).toHaveBeenCalledWith("plan", undefined);
  expect(container.querySelector('a[aria-current="page"]')?.textContent).toBe("Game");
  expect(container.textContent).not.toContain("Details");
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
