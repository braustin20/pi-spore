// @vitest-environment happy-dom
import { type ApiClient, ApiContext, type WebHost, type WebPage } from "@pi-spore/module-api";
import type { Workspace } from "@pi-spore/shared";
import { PHONE_QUERY, TooltipProvider } from "@pi-spore/ui";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { workspacesWeb } from "./web.js";
import { type WorkspaceView, workspaceDestinationHref } from "./web-contract.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const workspace: Workspace = {
  id: "a",
  projectId: "p1",
  name: "Work a",
  slug: "a",
  isolation: "new",
  planner: false,
  path: "/tmp/a",
  line: "spore/a",
  state: "active",
  createdAt: 0,
  updatedAt: 0,
};

const pages: WebPage[] = [];
let view: WorkspaceView | undefined;
workspacesWeb.setup({
  provide: (_key: unknown, value: unknown) => {
    view = value as WorkspaceView;
  },
  addPage: (page: WebPage) => pages.push(page),
} as unknown as WebHost);
if (!view) throw new Error("the workspaces module did not provide its view");
view.addTab({
  id: "pipeline",
  title: "Pipeline",
  order: 1,
  component: ({ workspace, target }) => {
    const value = `${workspace.id}:${target?.runId ?? ""}:${target?.turnId ?? ""}`;
    return <p data-pipeline-target={value}>{value}</p>;
  },
});
view.setMain(({ workspace, chatId }) => <p data-chat={chatId ?? "active"}>{workspace.id}</p>);

function listPage(path = "/workspaces") {
  const page = pages.find((each) => each.path === path);
  if (!page) throw new Error("the workspaces module did not add its page");
  return page.component;
}

let container: HTMLElement | undefined;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  vi.unstubAllGlobals();
  window.location.hash = "";
});

describe("the phone pane row", () => {
  it("opens a linked tab on a phone and Back returns to its chat", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === PHONE_QUERY,
      addEventListener() {},
      removeEventListener() {},
    }));
    const other = { ...workspace, id: "b", name: "Work b", path: "/tmp/b" };
    window.location.hash = workspaceDestinationHref({
      workspaceId: "b",
      chatId: "chat-b",
      tab: "pipeline",
      runId: "run-b",
      turnId: "turn-b",
    });
    const Page = listPage("/workspaces/:workspaceId/chats/:chatId");
    const api = {
      get: async () => ({ projects: [] }),
      send: async () => ({}),
      subscribe: (_topic: string, onEvent: (event: unknown) => void) => {
        onEvent({ type: "snapshot", workspaces: [workspace, other] });
        return () => {};
      },
    } as unknown as ApiClient;
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <ApiContext value={api}>
          <TooltipProvider>
            <Page params={{ workspaceId: "b", chatId: "chat-b" }} />
          </TooltipProvider>
        </ApiContext>,
      );
    });

    expect(container.querySelector("[data-pipeline-target]")?.textContent).toBe("b:run-b:turn-b");
    const back = container.querySelector('button[aria-label="Back"]') as HTMLButtonElement;
    await act(async () => back.click());
    expect(window.location.hash).toBe("#/workspaces/b/chats/chat-b");
    expect(container.querySelector("[data-chat]")?.getAttribute("data-chat")).toBe("chat-b");
  });

  it("puts the workspace name in the pane row that hides while typing", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === PHONE_QUERY,
      addEventListener() {},
      removeEventListener() {},
    }));
    const Page = listPage();
    const api = {
      get: async () => ({ projects: [] }),
      send: async () => ({}),
      subscribe: (_topic: string, onEvent: (event: unknown) => void) => {
        onEvent({ type: "snapshot", workspaces: [workspace] });
        return () => {};
      },
    } as unknown as ApiClient;
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <ApiContext value={api}>
          <TooltipProvider>
            <Page params={{ workspaceId: "a" }} />
          </TooltipProvider>
        </ApiContext>,
      );
    });
    const button = container.querySelector('button[aria-label="Workspaces"]');
    expect(button?.parentElement?.hasAttribute("data-hide-while-typing")).toBe(true);
    expect(button?.parentElement?.querySelector("h1")?.textContent).toBe(workspace.name);
  });
});
