// @vitest-environment happy-dom
import { type AttentionWeb, attentionWeb } from "@pi-spore/mod-attention/web";
import { projectsWeb, SettingsPageKey, type SettingsPageView } from "@pi-spore/mod-projects/web";
import { type WorkspaceView, WorkspaceViewKey, workspacesWeb } from "@pi-spore/mod-workspaces/web";
import {
  type ApiClient,
  ApiContext,
  ApiRequestError,
  type WebHost,
  type WebPage,
} from "@pi-spore/module-api";
import { type MessagingAssistant, type MessagingThread, modelServerView } from "@pi-spore/shared";
import { TooltipProvider } from "@pi-spore/ui";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { messagingWeb } from "./web.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("distinguishes shared Local from a remote assistant named Local on Home and sends only to the selected thread", async () => {
  const text = "<a href='/unsafe'>link</a>";
  const send = vi.fn(async () => undefined);
  const api = {
    send,
    subscribe(_: string, listener: (event: unknown) => void) {
      listener({
        type: "inbox",
        inbox: {
          items: ["A", "local"].map((assistantId) => ({
            kind: "notice",
            source: "messaging",
            id: `attempt-${assistantId}`,
            at: 1,
            title: "Question",
            href: "#/",
            messaging: {
              assistant: "Local",
              project: "Atlas",
              assistantId,
              projectId: "P",
              grantId: `G-${assistantId}`,
              requestId: `Q-${assistantId}`,
              state: "waiting",
              kind: "question",
              text,
            },
          })),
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
      useNavigation: () => [],
      addChatPanel() {},
      setUserWaits() {},
    }),
    provide: (_: unknown, impl: AttentionWeb) => (attention = impl),
    addPage: (added: WebPage) => (page = added),
  } as unknown as WebHost);
  messagingWeb.setup({
    use: (key: unknown) => {
      if (key === SettingsPageKey) return { addExternalAgentsPage() {} };
      return key === WorkspaceViewKey ? { setExternalAgents() {} } : attention;
    },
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
    await act(async () => {
      for (const button of container.querySelectorAll<HTMLButtonElement>(
        'button[aria-expanded="false"]',
      ))
        button.click();
    });
    expect(container.textContent).toContain(text);
    expect(container.textContent).toContain("Atlas · From Local (shared with all local clients)");
    expect(container.textContent).toContain("Atlas · From remote assistant Local");
    const local = container.querySelector("#reply-attempt-local");
    expect(local?.closest("label")?.textContent).toContain("shared with all local clients");
    const box = container.querySelector<HTMLTextAreaElement>("#reply-attempt-A");
    expect(box?.closest("label")?.textContent).toContain("remote assistant Local");
    const answers = () =>
      [...container.querySelectorAll("button")].filter(
        (b) => b.textContent === "Send answer" && !b.disabled,
      );
    expect(answers()).toHaveLength(0);
    await typeText(box, "Use main");
    expect(answers()).toHaveLength(1);
    send.mockClear();
    await act(async () => answers()[0]?.click());
    expect(send).toHaveBeenCalledExactlyOnceWith("POST", "messaging/assistants/A/projects/P/home", {
      grantId: "G-A",
      requestId: "Q-A",
      attempt: "attempt-A",
      action: "answer",
      text: "Use main",
    });
  } finally {
    await act(async () => root.unmount());
  }
});

async function typeText(box: HTMLTextAreaElement | HTMLInputElement | null, text: string) {
  if (!box) throw new Error("No text field");
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")?.set?.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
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
let settings: SettingsPageView;
projectsWeb.setup({
  provide: (_: unknown, value: SettingsPageView) => (settings = value),
  addPage: (page: WebPage) => pages.push(page),
} as unknown as WebHost);
messagingWeb.setup({
  use: (key: unknown) => {
    if (key === SettingsPageKey) return settings;
    return key === WorkspaceViewKey ? view : { addNoticeView() {} };
  },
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

const atlas = {
  id: "P",
  name: "Atlas",
  slug: "atlas",
  path: "/tmp/atlas",
  vcs: "git",
  traits: [],
  createdAt: 0,
};

function setup(overrides: Partial<ApiClient> = {}) {
  const grants = [{ id: "G", projectId: "P" }];
  const entries: MessagingThread["entries"] = [question];
  const send = vi.fn(async () => ({ id: "R", author: "user", text: "Build 42", createdAt: 2 }));
  const readThread = vi.fn(async () => ({ entries }));
  const get = async (path: string) => {
    if (path === "projects") return { projects: [atlas] };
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
    if (path === "messaging/local-threads") return [{ projectId: "P", grantId: "L" }];
    if (path === "messaging/assistants/local/projects/P/thread")
      return { entries: [{ ...question, grantId: "L", from: "<b>Beacon</b>" }] };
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
    ...overrides,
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
  const click = async (label: string, within: ParentNode = container) => {
    const button = [...within.querySelectorAll("button")].find(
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

const accessPage = "/settings/external-agents";
const assistantsPath = "messaging/assistants";
const kite: MessagingAssistant = {
  id: "K",
  label: "Kite",
  credentialFile: "messaging/K.token",
  createdAt: 1,
  revokedAt: null,
  grants: [{ id: "G", projectId: "P" }],
};

it("enrolls with disclosed access, replaces all grants and confirms permanent revocation by identity", async () => {
  const server = modelServerView(
    {
      config: {
        name: "studio",
        endpoint: "https://studio.example/v1",
        profile: {
          streamingText: true,
          tools: true,
          contextWindow: 8192,
          maxOutput: 1024,
          cost: "free",
        },
      },
    },
    0,
  );
  const assistants: MessagingAssistant[] = [];
  const send = vi.fn<ApiClient["send"]>(async (method) => {
    const next =
      method === "POST" ? kite : { ...kite, grants: [], revokedAt: method === "DELETE" ? 2 : null };
    assistants[0] = next;
    return next;
  });
  const get = vi.fn(async (path: string) => {
    if (path === assistantsPath) return { assistants: [...assistants] };
    if (path === "projects") return { projects: [atlas, { ...atlas, id: "P2", slug: "atlas-2" }] };
    if (path === "agents/model-servers") return { generation: 0, servers: [server] };
    if (path === "agents/models") return { models: [] };
    if (path === "projects/settings") return { settings: [] };
    if (path === "workspaces?state=active") return { workspaces: [] };
    throw new Error(path);
  });
  const { show, container, click, unmount } = setup({ get, send });
  try {
    await show("/settings");
    expect(container.querySelector(`a[href="#${accessPage}"]`)).not.toBeNull();
    expect(get).not.toHaveBeenCalledWith(assistantsPath);
    await show(accessPage);
    await click("+ Add assistant");
    await typeText(container.querySelector("input"), "Kite");
    const project = () => container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(container.textContent).toContain("Atlas · atlas-2");
    await act(async () => project()?.click());
    expect(container.textContent).toMatch(
      /paid model calls.*project facts.*studio.*all trusted servers/s,
    );
    await click("Add assistant");
    expect(send).toHaveBeenCalledWith("POST", assistantsPath, { label: "Kite", projectIds: ["P"] });
    expect(container.querySelector("details[open]")?.textContent).toContain(kite.credentialFile);
    expect(localStorage.length).toBe(0);
    await click("Edit access");
    expect(project()?.checked).toBe(true);
    await act(async () => project()?.click());
    await click("Save access");
    expect(send).toHaveBeenCalledWith("PUT", `${assistantsPath}/K/grants`, { projectIds: [] });
    expect(container.textContent).toContain("No allowed projects");
    await click("Revoke");
    expect(document.body.textContent).toContain("Kite (K)");
    await click("Cancel", document);
    expect(send).toHaveBeenCalledTimes(2);
    await click("Revoke");
    await click("Revoke permanently", document);
    expect(send).toHaveBeenLastCalledWith("DELETE", `${assistantsPath}/K`, undefined);
    expect(container.textContent).toContain("Revoked");
    expect(container.textContent).not.toContain(kite.credentialFile);
    expect(container.querySelector("section button")).toBeNull();
  } finally {
    await unmount();
  }
});

it("rejects unexpected setup data and retries the read without repeating an uncertain enrollment", async () => {
  const send = vi.fn<ApiClient["send"]>().mockRejectedValue(new Error("private diagnostic"));
  const read = vi
    .fn()
    .mockResolvedValueOnce({ assistants: [] })
    .mockResolvedValueOnce({ assistants: [{ ...kite, unexpected: "private field" }] })
    .mockResolvedValue({ assistants: [kite] });
  const { show, container, click, unmount } = setup({
    send,
    get: async (path) => {
      if (path === assistantsPath) return read();
      if (path === "projects") return { projects: [] };
      if (path === "agents/model-servers") return { generation: 0, servers: [] };
      return { models: [] };
    },
  });
  try {
    await show(accessPage);
    await click("+ Add assistant");
    await typeText(container.querySelector("input"), "Kite");
    await click("Add assistant");
    expect(container.textContent).not.toMatch(/private diagnostic|private field|Kite/);
    await click("Retry");
    expect(container.textContent).toContain("Kite");
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    await unmount();
  }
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

it("shows a shared Local thread and renders the self-reported sender as text only", async () => {
  const { container, show, click, send, unmount } = setup();
  try {
    await show(route, { ...target, assistantId: "local", grantId: "L" });
    expect(container.querySelector("a[aria-current=page]")?.textContent).toContain("Local");
    expect(container.querySelector("article")?.textContent).toContain(
      "Self-reported: <b>Beacon</b>",
    );
    await click("Reply");
    expect(container.textContent).toContain("Any local client can read this reply");
    await typeText(container.querySelector("textarea"), "Build 42");
    await click("Send to Local");
    expect(send).toHaveBeenCalledExactlyOnceWith(
      "POST",
      "messaging/assistants/local/projects/P/replies",
      { grantId: "L", requestId: "Q", text: "Build 42" },
    );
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
    await typeText(box(), "Not for Kite");
    await show(route, { ...target, assistantId: "B", grantId: "H" });
    expect(box()).toBeNull();
    await click("Reply");
    expect(box()?.value).toBe("");
    await show(route, target);
    await click("Reply");
    await typeText(box(), "Build 42");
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
    await typeText(box(), "Follow-up");
    send.mockRejectedValueOnce(new ApiRequestError(404, "message_not_found", "Gone"));
    await click("Send to Beacon");
    expect(box()).toBeNull();
    expect(container.querySelector("article")).toBeNull();
    expect(container.querySelector('a[href="#/project-agents/P"]')).not.toBeNull();
  } finally {
    await unmount();
  }
});
