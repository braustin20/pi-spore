// @vitest-environment happy-dom
import { type ApiClient, ApiContext, type WebHost, type WebPage } from "@pi-spore/module-api";
import type { Workspace } from "@pi-spore/shared";
import { Dialog, PHONE_QUERY, TooltipProvider } from "@pi-spore/ui";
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
view.addTab({ id: "run", title: "Run", order: 2, component: () => null });
view.setMain(({ workspace, chatId, projectAgent, phoneDestinations }) => (
  <>
    <p data-chat={chatId ?? "active"}>{workspace.id}</p>
    {projectAgent?.header}
    <Dialog.Root>{phoneDestinations}</Dialog.Root>
  </>
));

function listPage(path = "/workspaces") {
  const page = pages.find((each) => each.path === path);
  if (!page) throw new Error("the workspaces module did not add its page");
  return page.component;
}

async function mountPage(
  Page: ReturnType<typeof listPage>,
  params: Readonly<Record<string, string>>,
  workspaces: Workspace[],
) {
  const api = {
    get: async () => ({
      projects: [
        {
          id: "p1",
          name: "Harbor",
          slug: "harbor",
          path: "/tmp/harbor",
          vcs: "git",
          traits: [],
          createdAt: 0,
        },
      ],
    }),
    send: async () => ({}),
    subscribe: (_topic: string, onEvent: (event: unknown) => void) => {
      onEvent({ type: "snapshot", workspaces });
      return () => {};
    },
  } as unknown as ApiClient;
  const element = document.body.appendChild(document.createElement("div"));
  container = element;
  root = createRoot(element);
  await act(async () => {
    root?.render(
      <ApiContext value={api}>
        <TooltipProvider>
          <Page params={params} />
        </TooltipProvider>
      </ApiContext>,
    );
  });
  return element;
}

let container: HTMLElement | undefined;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.location.hash = "";
});

describe("phone panes", () => {
  it("reveals the selected Run tab when opening a direct workspace link", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === PHONE_QUERY,
      addEventListener() {},
      removeEventListener() {},
    }));
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    window.location.hash = workspaceDestinationHref({ workspaceId: "a", tab: "run" });
    const Page = listPage("/workspaces/:workspaceId");
    const element = await mountPage(Page, { workspaceId: "a" }, [workspace]);

    const selected = element.querySelector('[role="tab"][aria-selected="true"]');
    expect(selected?.textContent).toBe("Run");
    expect(scroll).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
    expect(scroll.mock.contexts).toEqual([selected]);
  });

  it("switches tabs after direct entry and Back returns to the linked chat", async () => {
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
    const element = await mountPage(Page, { workspaceId: "b", chatId: "chat-b" }, [
      workspace,
      other,
    ]);

    expect(element.querySelector("[data-pipeline-target]")?.textContent).toBe("b:run-b:turn-b");
    const run = [...element.querySelectorAll('[role="tab"]')].find(
      (tab) => tab.textContent === "Run",
    );
    await act(async () => {
      run?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    expect(window.location.hash).toBe("#/workspaces/b/chats/chat-b?pane=run");
    const back = element.querySelector('button[aria-label="Back"]') as HTMLButtonElement;
    await act(async () => back.click());
    expect(window.location.hash).toBe("#/workspaces/b/chats/chat-b");
    expect(element.querySelector("[data-chat]")?.getAttribute("data-chat")).toBe("chat-b");
  });

  it("updates a same-pane destination when only the run changes", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === PHONE_QUERY,
      addEventListener() {},
      removeEventListener() {},
    }));
    const other = { ...workspace, id: "b", name: "Work b", path: "/tmp/b" };
    const Page = listPage("/workspaces/:workspaceId/chats/:chatId");
    window.location.hash = workspaceDestinationHref({
      workspaceId: "b",
      chatId: "chat-b",
      tab: "pipeline",
      runId: "run-b",
      turnId: "turn-b",
    });
    const element = await mountPage(Page, { workspaceId: "b", chatId: "chat-b" }, [
      workspace,
      other,
    ]);
    expect(element.querySelector("[data-pipeline-target]")?.textContent).toBe("b:run-b:turn-b");

    const changed = new Promise<void>((resolve) => {
      window.addEventListener("hashchange", () => resolve(), { once: true });
    });
    await act(async () => {
      window.location.hash = workspaceDestinationHref({
        workspaceId: "b",
        chatId: "chat-b",
        tab: "pipeline",
        runId: "run-c",
        turnId: "turn-b",
      });
      await changed;
    });
    expect(element.querySelector("[data-pipeline-target]")?.textContent).toBe("b:run-c:turn-b");
  });

  it("opens the workspace list from the picker without a pane row", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === PHONE_QUERY,
      addEventListener() {},
      removeEventListener() {},
    }));
    window.location.hash = "#/workspaces/a/chats/c1";
    const Page = listPage("/workspaces/:workspaceId/chats/:chatId");
    const element = await mountPage(Page, { workspaceId: "a", chatId: "c1" }, [workspace]);
    expect(element.textContent).not.toContain("Pipeline");
    expect(element.querySelector('button[aria-label="Workspaces"]')).toBeNull();
    expect(element.querySelector('a[href="#/project-agents"]')).not.toBeNull();
    await act(async () => element.querySelector<HTMLButtonElement>("nav button")?.click());
    expect(window.location.hash).toBe("#/workspaces/a/chats/c1?pane=list");
  });

  it("keeps the earlier chat when closing a reloaded Agents sheet in Memory and reopening it", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === PHONE_QUERY,
      addEventListener() {},
      removeEventListener() {},
    }));
    const chat = "#/project-agents/p1/chats/earlier";
    window.location.hash = `${chat}/memory?pane=list`;
    const Memory = listPage("/project-agents/:projectId/chats/:chatId/memory");
    const element = await mountPage(Memory, { projectId: "p1", chatId: "earlier" }, []);
    await act(async () => {
      const closed = new Promise<void>((resolve) => {
        window.addEventListener("hashchange", () => resolve(), { once: true });
      });
      document.querySelector<HTMLButtonElement>('button[aria-label="Close"]')?.click();
      await closed;
    });
    expect(window.location.hash).toBe(`${chat}/memory`);
    expect(
      element.querySelector<HTMLAnchorElement>('nav[aria-label="Project Agent"] a')?.hash,
    ).toBe(chat);
    await act(async () =>
      element.querySelector<HTMLButtonElement>('button[aria-label="Agents"]')?.click(),
    );
    expect(window.location.hash).toBe(`${chat}/memory?pane=list`);
  });

  it("keeps the project filter in the phone picker without a second row of tabs", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === PHONE_QUERY,
      addEventListener() {},
      removeEventListener() {},
    }));
    const Page = listPage("/project-agents/:projectId/chats/:chatId");
    const element = await mountPage(Page, { projectId: "p1", chatId: "c1" }, [
      { ...workspace, planner: true },
    ]);
    expect(element.querySelector('button[aria-label="Agents"]')).toBeNull();
    expect([...element.querySelectorAll("a")].map((a) => a.hash)).toEqual([
      "#/project-agents",
      "#/workspaces/in/p1?pane=list",
    ]);
  });
});
