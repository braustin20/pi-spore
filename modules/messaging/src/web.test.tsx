// @vitest-environment happy-dom
import { type AttentionWeb, attentionWeb } from "@pi-spore/mod-attention/web";
import { type WorkspaceView, WorkspaceViewKey, workspacesWeb } from "@pi-spore/mod-workspaces/web";
import {
  type ApiClient,
  ApiContext,
  ApiRequestError,
  type WebHost,
  type WebPage,
} from "@pi-spore/module-api";
import type { MessagingThread } from "@pi-spore/shared";
import { TooltipProvider } from "@pi-spore/ui";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { messagingWeb } from "./web.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("shows plain assistant text on Home and sends the answer only to its named destination", async () => {
  const text = "<a href='/unsafe'>link</a>";
  const send = vi.fn(async () => undefined);
  const api = {
    send,
    subscribe(_: string, listener: (event: unknown) => void) {
      listener({
        type: "inbox",
        inbox: {
          items: [
            {
              kind: "notice",
              source: "messaging",
              id: "attempt",
              at: 1,
              title: "Question",
              href: "#/",
              messaging: {
                assistant: "Helper",
                project: "Atlas",
                assistantId: "A",
                projectId: "P",
                grantId: "G",
                requestId: "Q",
                state: "waiting",
                kind: "question",
                text,
              },
            },
          ],
          interrupted: [],
          running: [],
        },
      });
      return () => {};
    },
  } as unknown as ApiClient;
  let attention: AttentionWeb | undefined;
  let page: WebPage | undefined;
  attentionWeb.setup({
    api,
    use: () => ({
      useProjectAgentData: () => ({ projects: [], workspaces: [] }),
      addChatPanel() {},
      setUserWaits() {},
    }),
    provide: (_: unknown, impl: AttentionWeb) => (attention = impl),
    addPage: (added: WebPage) => (page = added),
  } as unknown as WebHost);
  messagingWeb.setup({
    use: (key: unknown) => (key === WorkspaceViewKey ? { setExternalAgents() {} } : attention),
  } as unknown as WebHost);
  if (!page) throw new Error("Missing Home");
  const Home = page.component;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <ApiContext value={api}>
          <TooltipProvider>
            <Home params={{}} />
          </TooltipProvider>
        </ApiContext>,
      ),
    );
    expect(container.textContent).toContain(text);
    expect(container.textContent).toContain("Atlas");
    const box = container.querySelector("textarea");
    expect(box?.closest("label")?.textContent).toContain("Helper");
    const button = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Send answer",
    );
    expect(button?.disabled).toBe(true);
    await typeReply(box, "Use main");
    await act(async () => button?.click());
    expect(send).toHaveBeenCalledWith("POST", "messaging/assistants/A/projects/P/home", {
      grantId: "G",
      requestId: "Q",
      attempt: "attempt",
      action: "answer",
      text: "Use main",
    });
  } finally {
    await act(async () => root.unmount());
  }
});

async function typeReply(box: HTMLTextAreaElement | null, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, text);
    box?.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const pages: WebPage[] = [];
let view: WorkspaceView;
const main = vi.fn(() => <div>Local chat</div>);
workspacesWeb.setup({
  provide: (_: unknown, value: WorkspaceView) => {
    view = value;
    view.setMain(main);
  },
  addPage: (page: WebPage) => pages.push(page),
} as unknown as WebHost);
messagingWeb.setup({
  use: (key: unknown) => (key === WorkspaceViewKey ? view : { addNoticeView() {} }),
} as unknown as WebHost);

const route = "/project-agents/external/:assistantId/:projectId/:grantId";
const target = { assistantId: "A", projectId: "P", grantId: "G" };
const href = "#/project-agents/external/A/P/G";
const visit = "pi-spore.project-agents.external";
const question = {
  id: "Q",
  grantId: "G",
  createdAt: 1,
  author: "assistant",
  kind: "question",
  status: "delivered",
  reason: null,
  text: "Which build?",
} as const;
const directory = pages.find((p) => p.path === "/project-agents");
function Rail() {
  return <a href={directory?.rail?.useHref?.()}>Agents</a>;
}

function setup() {
  const grants = [{ id: "G", projectId: "P" }];
  const entries: MessagingThread["entries"] = [question];
  const send = vi.fn(async () => ({ id: "R", author: "user", text: "Build 42", createdAt: 2 }));
  const readThread = vi.fn(async () => ({ entries }));
  const get = async (path: string) => {
    if (path === "projects")
      return {
        projects: [
          {
            id: "P",
            name: "Atlas",
            slug: "atlas",
            path: "/tmp/atlas",
            vcs: "git",
            traits: [],
            createdAt: 0,
          },
        ],
      };
    if (path === "messaging/assistants")
      return {
        assistants: [
          { id: "A", label: "Beacon", credentialFile: "", createdAt: 0, revokedAt: null, grants },
          {
            id: "B",
            label: "Kite",
            credentialFile: "",
            createdAt: 0,
            revokedAt: null,
            grants: [{ id: "H", projectId: "P" }],
          },
        ],
      };
    if (path === "messaging/assistants/A/projects/P/thread") return readThread();
    if (path === "messaging/assistants/B/projects/P/thread")
      return { entries: [{ ...question, grantId: "H", text: "When?" }] };
    throw new Error(path);
  };
  const api = {
    get,
    send,
    subscribe: (_: string, listener: (event: unknown) => void) => {
      listener({
        type: "snapshot",
        workspaces: [
          {
            id: "W",
            name: "Plan",
            projectId: "P",
            slug: "plan",
            path: "/tmp/atlas",
            isolation: "in-place",
            state: "active",
            planner: true,
            createdAt: 0,
            updatedAt: 0,
          },
        ],
      });
      return () => {};
    },
  } as unknown as ApiClient;
  const container = document.createElement("div");
  const root = createRoot(container);
  const show = async (path?: string, params: Record<string, string> = {}) => {
    const Page = path ? pages.find((page) => page.path === path)?.component : Rail;
    if (!Page) throw new Error(`No page for ${path}`);
    await act(async () =>
      root.render(
        <ApiContext value={api}>
          <Page params={params} />
        </ApiContext>,
      ),
    );
  };
  const click = async (label: string) => {
    const button = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === label,
    );
    if (!button) throw new Error(`No ${label} button`);
    await act(async () => button.click());
  };
  const refresh = async () =>
    act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
  return {
    container,
    show,
    click,
    entries,
    grants,
    refresh,
    send,
    readThread,
    unmount: () => act(() => root.unmount()),
  };
}

afterEach(() => {
  localStorage.clear();
  main.mockClear();
});

it("resumes only a successful grant view and refreshes without activating chat or changing visits", async () => {
  const { show, container, send, entries, refresh, grants, readThread, unmount } = setup();
  try {
    await show("/project-agents/:projectId", { projectId: "P" });
    expect(main).toHaveBeenCalled();
    main.mockClear();
    readThread.mockRejectedValueOnce(new ApiRequestError(503, "busy", "Temporarily offline"));
    await show(route, target);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Temporarily offline");
    await show();
    expect(container.querySelector("a")?.getAttribute("href")).toBe("#/project-agents/P");
    await show(route, target);
    expect(container.querySelector("a[aria-current=page]")?.getAttribute("href")).toBe(href);
    await show();
    expect(container.querySelector("a")?.getAttribute("href")).toBe(href);
    expect(directory?.rail?.useBadge).toBeUndefined();
    await show(route, target);
    localStorage.removeItem(visit);
    entries.push({
      id: "R",
      grantId: "G",
      requestId: "Q",
      createdAt: 3,
      author: "recipient",
      text: "Build 42",
    });
    await refresh();
    expect(container.textContent).toContain("Atlas · Project Agent");
    expect(container.textContent).toContain("Build 42");
    expect(localStorage.getItem(visit)).toBeNull();
    expect(localStorage.getItem("pi-spore.project-agents.visits")).toBe('["P"]');
    await show();
    expect(container.querySelector("a")?.getAttribute("href")).toBe("#/project-agents/P");
    await show(route, target);
    grants.splice(0, 1, { id: "new", projectId: "P" });
    await refresh();
    expect(container.textContent).not.toContain("Build 42");
    expect(container.querySelector('a[href="#/project-agents/external/A/P/new"]')).not.toBeNull();
    await show();
    expect(container.querySelector("a")?.getAttribute("href")).toBe("#/project-agents");
    await show(route, { ...target, grantId: "new" });
    expect(container.querySelector("article")).toBeNull();
    expect(main).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  } finally {
    await unmount();
  }
});

it("keeps drafts with one request and sends only the named assistant's reply on that grant", async () => {
  const { container, show, entries, click, send, unmount } = setup();
  try {
    entries.unshift({ ...question, id: "old", grantId: "ended", text: "Old grant" });
    entries.push(
      { ...question, id: "notice", kind: "notice", text: "<a>Notice</a>" },
      { ...question, id: "refresh", kind: "model_change", text: "studio", status: "refreshed" },
    );
    await show(route, target);
    expect(container.textContent).not.toContain("Old grant");
    expect(container.textContent).toContain("<a>Notice</a>");
    expect(container.textContent).toContain("Model refresh · studio");
    const box = () => container.querySelector("textarea");
    await click("Reply");
    await typeReply(box(), "Not for Kite");
    await show(route, { ...target, assistantId: "B", grantId: "H" });
    expect(box()).toBeNull();
    await click("Reply");
    expect(box()?.value).toBe("");
    await show(route, target);
    await click("Reply");
    await typeReply(box(), "Build 42");
    entries.push({
      id: "R",
      grantId: "G",
      requestId: "Q",
      author: "user",
      text: "Build 42",
      createdAt: 2,
    });
    await click("Send to Beacon");
    expect(container.textContent).toContain("You");
    expect(send).toHaveBeenCalledExactlyOnceWith(
      "POST",
      "messaging/assistants/A/projects/P/replies",
      { grantId: "G", requestId: "Q", text: "Build 42" },
    );
    expect(box()).toBeNull();
    await click("Reply");
    await typeReply(box(), "Follow-up");
    send.mockRejectedValueOnce(new ApiRequestError(404, "message_not_found", "Gone"));
    await click("Send to Beacon");
    expect(box()).toBeNull();
    expect(container.querySelector("article")).toBeNull();
    expect(container.querySelector('a[href="#/project-agents/P"]')).not.toBeNull();
  } finally {
    await unmount();
  }
});
