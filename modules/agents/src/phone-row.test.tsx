// @vitest-environment happy-dom
import {
  type WorkspaceMainProps,
  type WorkspaceView,
  workspacesWeb,
} from "@pi-spore/mod-workspaces/web";
import { type ApiClient, ApiContext, type WebHost, type WebPage } from "@pi-spore/module-api";
import type { Agent, ProjectStatus, Workspace } from "@pi-spore/shared";
import { PHONE_QUERY, PhoneHeaderSlot, TooltipProvider } from "@pi-spore/ui";
import type { ComponentType } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeDraft } from "./drafts.js";
import { agentsWeb } from "./web.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const workspace: Workspace = {
  id: "w1",
  projectId: "p1",
  name: "Work",
  slug: "work",
  isolation: "new",
  planner: false,
  path: "/tmp/work",
  state: "active",
  createdAt: 0,
  updatedAt: 0,
};

const worker: Agent = {
  id: "a1",
  workspaceId: "w1",
  role: "orchestrator",
  kind: "worker",
  active: true,
  status: "idle",
  statusSince: 0,
  title: "Main work",
  createdAt: 0,
};

const side: Agent = { ...worker, id: "a2", kind: "side", title: "Look around" };

function mainPane() {
  let main: ComponentType<WorkspaceMainProps> | undefined;
  const view = {
    setMain: (pane: typeof main) => (main = pane),
    setStatus: () => {},
    addSection: () => {},
  };
  agentsWeb.setup({ provide: () => {}, use: () => view } as unknown as WebHost);
  if (!main) throw new Error("the agents module did not set a main pane");
  return main;
}

function screen(phone: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === PHONE_QUERY && phone,
    addEventListener() {},
    removeEventListener() {},
  }));
}

let container: HTMLElement | undefined;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.location.hash = "";
});

function mountView(api: ApiClient) {
  container = document.body.appendChild(document.createElement("div"));
  const slot = container.appendChild(document.createElement("header"));
  root = createRoot(container.appendChild(document.createElement("main")));
  return (view: React.ReactNode) =>
    act(async () => {
      root?.render(
        <ApiContext value={api}>
          <TooltipProvider>
            <PhoneHeaderSlot value={slot}>{view}</PhoneHeaderSlot>
          </TooltipProvider>
        </ApiContext>,
      );
    });
}

function mount(api: ApiClient) {
  const Pane = mainPane();
  const show = mountView(api);
  return (props: WorkspaceMainProps) => show(<Pane {...props} />);
}

const projectAgent = {
  name: "Harbor",
  header: null,
  memoryHref: () => "#/project-agents/p1/memory",
};

async function render({
  phone,
  agent = worker,
  chats = [worker, side],
  shown = workspace,
}: {
  phone: boolean;
  agent?: Agent;
  chats?: Agent[];
  shown?: Workspace;
}) {
  screen(phone);
  const sent: { path: string; body: unknown }[] = [];
  const api = {
    get: async () => ({ agents: chats }),
    send: async (_method: string, path: string, body?: unknown) => {
      sent.push({ path, body });
      return path === "agents/chats" ? { agent: { id: "a3" } } : {};
    },
    subscribe: (topic: string, onEvent: (event: unknown) => void) => {
      if (topic !== `agent-recent:${agent.id}`) return () => {};
      onEvent({
        type: "snapshot",
        agent,
        contextUsage: { tokens: 42_000, contextWindow: 100_000, percent: 42 },
      });
      return () => {};
    },
  } as unknown as ApiClient;
  await mount(api)({
    workspace: shown,
    chatId: agent.id,
    ...(shown.planner ? { projectAgent } : {}),
  });
  return sent;
}

const byName = (name: string | RegExp, scope: ParentNode = document) =>
  [...scope.querySelectorAll<HTMLElement>("button, a, [role=menuitem]")].find((element) => {
    const text = element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "";
    return typeof name === "string" ? text === name : name.test(text);
  });

/** Radix menus open on a primary-button pointerdown, not on click. */
async function open(trigger: HTMLElement | undefined) {
  if (!trigger) throw new Error("no menu trigger");
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
  });
  const menu = document.querySelector<HTMLElement>("[role=menu]");
  if (!menu) throw new Error("the menu did not open");
  return menu;
}

async function choose(menu: HTMLElement, name: string | RegExp) {
  const item = byName(name, menu);
  if (!item) throw new Error(`no menu item ${String(name)}`);
  await act(async () => item.click());
}

async function openPicker() {
  await act(async () => byName(/^Switch conversation:/)?.click());
  const sheet = document.querySelector<HTMLElement>("[role=dialog]");
  if (!sheet) throw new Error("the conversation sheet did not open");
  return sheet;
}

it("defaults to Wide, keeps the draft when changing width and remembers it in another chat", async () => {
  writeDraft(localStorage, worker.id, "Unsent");
  await render({ phone: false });
  const draft = container?.querySelector("textarea");
  const menu = await open(byName("Chat actions"));
  expect(byName(/Wide.*1500 px.*current/, menu)).toBeDefined();
  await choose(menu, /Compact.*800 px/);
  expect(container?.querySelector("textarea")).toBe(draft);
  expect(draft?.value).toBe("Unsent");

  act(() => root?.unmount());
  container?.remove();
  await render({ phone: true, agent: side });
  const reopened = await open(byName("Chat actions"));
  expect(byName(/Compact.*800 px.*current/, reopened)).toBeDefined();
});

describe("the chat row on a phone", () => {
  it("merges the header and the chat bar into one row", async () => {
    await render({ phone: true });
    const section = container?.querySelector("section") as HTMLElement;
    expect(section.querySelector("header")).toBeNull();
    const header = container?.querySelector("header") as HTMLElement;
    expect(header.textContent).toContain("context 42%");
    expect(section.querySelector("nav[aria-label=Chats]")).toBeNull();
    expect(byName("Stop agent")).toBeUndefined();
    expect(byName("Chat actions")).toBeDefined();
    expect(byName(/Switch conversation: Work · Workspace.*Main work/, header)).toBeDefined();
    await act(async () => byName("context 42%", header)?.click());
    expect(document.querySelector("[role=dialog]")?.textContent).toMatch(
      /42.000 of 100.000 tokens/,
    );
  });

  it("shows the selected chat status and closes the picker without navigating", async () => {
    await render({ phone: true });
    const picker = await openPicker();
    expect(picker.textContent).toContain("idle");
    await choose(picker, "Close");
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(window.location.hash).toBe("");
  });

  it("keeps chat actions separate from fresh and side chat choices", async () => {
    const sent = await render({ phone: true });
    const actions = async (name: string) => choose(await open(byName("Chat actions")), name);

    const menu = await open(byName("Chat actions"));
    expect(byName("New chat", menu)).toBeUndefined();
    await choose(menu, "Compact");
    await actions("Stop agent");
    for (const name of ["New chat", "Side chat", "Side chat with context"]) {
      await choose(await openPicker(), name);
    }
    expect(sent.filter(({ path }) => path !== "agents")).toEqual([
      { path: "agents/a1/compact", body: undefined },
      { path: "agents/a1/stop", body: undefined },
      { path: "agents/chats", body: { workspaceId: "w1", kind: "worker" } },
      { path: "agents/chats", body: { workspaceId: "w1", kind: "side" } },
      { path: "agents/chats", body: { workspaceId: "w1", kind: "side", fork: true } },
    ]);
  });

  it("distinguishes the active Project Agent chat from the one being viewed and starts a fresh one", async () => {
    const planner: Agent = { ...worker, role: "planner" };
    const older: Agent = { ...planner, id: "a4", title: "Earlier", active: false };
    const sent = await render({
      phone: true,
      agent: older,
      chats: [planner, older],
      shown: { ...workspace, planner: true },
    });
    expect(byName(/Switch conversation: Harbor · Project Agent.*Earlier/)).toBeDefined();
    expect(byName("Make active")).toBeDefined();
    expect(container?.querySelector("textarea")).toBeNull();
    const picker = await openPicker();
    const current = picker.querySelector<HTMLAnchorElement>(
      'a[href="#/project-agents/p1/chats/a1"]',
    );
    expect(current?.textContent).toContain("Active");
    expect(picker.querySelector('[aria-current="page"]')?.textContent).toMatch(
      /Earlier.*Read-only.*Viewing/,
    );
    expect(byName(/Side chat/, picker)).toBeUndefined();
    await act(async () => current?.click());
    expect(window.location.hash).toBe("#/project-agents/p1/chats/a1");
    expect(sent.some(({ path }) => path.endsWith("/activate"))).toBe(false);
    await choose(await openPicker(), "New chat");
    expect(window.location.hash).toBe("#/project-agents/p1/chats/a3");
    expect(sent.filter(({ path }) => path === "agents/chats")).toEqual([
      { path: "agents/chats", body: { workspaceId: "w1", kind: "worker" } },
    ]);
  });

  it("closes the chat from the menu after the confirm dialog", async () => {
    const sent = await render({ phone: true });
    await choose(await open(byName("Chat actions")), "Close this chat");
    const dialog = document.querySelector<HTMLElement>("[role=alertdialog]");
    expect(dialog?.textContent).toContain('Close "Main work"?');
    await act(async () => byName("Close chat", dialog as HTMLElement)?.click());
    expect(sent.map(({ path }) => path)).toContain("agents/a1/close");
  });

  it("turns the row into the title form on Rename", async () => {
    const sent = await render({ phone: true });
    await choose(await open(byName("Chat actions")), "Rename");
    const input = container?.querySelector<HTMLInputElement>("input[aria-label='Chat title']");
    expect(input?.value).toBe("Main work");
    expect(byName("Chat actions")).toBeUndefined();
    await act(async () => byName("Cancel")?.click());
    expect(byName("Chat actions")).toBeDefined();
    expect(sent.some(({ path }) => path.endsWith("/title"))).toBe(false);
  });

  it("preserves chat order and roles while a parked workspace cannot start chats", async () => {
    const stage: Agent = { ...worker, id: "a3", kind: "stage", title: "Gate review" };
    await render({
      phone: true,
      chats: [worker, side, stage],
      shown: { ...workspace, state: "parked" },
    });
    const menu = await openPicker();
    const links = [...menu.querySelectorAll<HTMLAnchorElement>("nav a")];
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "#/workspaces/w1/chats/a1",
      "#/workspaces/w1/chats/a2",
      "#/workspaces/w1/chats/a3",
    ]);
    expect(links[0]?.getAttribute("aria-current")).toBe("page");
    expect(links[1]?.getAttribute("aria-current")).toBeNull();
    expect(links[0]?.textContent).toMatch(/Active.*Viewing/);
    expect(links[1]?.textContent).toContain("Side chat · Read-only");
    expect(links[2]?.textContent).toContain("Pipeline stage");
    for (const name of ["New chat", "Side chat", "Side chat with context"]) {
      expect(byName(name, menu)?.hasAttribute("disabled")).toBe(true);
    }
    await act(async () => links[1]?.click());
    expect(window.location.hash).toBe("#/workspaces/w1/chats/a2");
    expect(document.querySelector("[role=dialog]")).toBeNull();
  });
});

const pages: WebPage[] = [];
workspacesWeb.setup({
  provide: (_key: unknown, view: WorkspaceView) => {
    view.setMain(mainPane());
    view.setMemory(({ project }) => <p>Notes for {project.name}</p>);
    view.addTab({ id: "run", title: "Run", order: 2, component: () => null });
    view.addTab({ id: "pipeline", title: "Pipeline", order: 1, component: () => null });
  },
  addPage: (page: WebPage) => pages.push(page),
} as unknown as WebHost);

it("opens a registered workspace tool and returns to the selected side chat with its draft and image", async () => {
  screen(true);
  const chat = "#/workspaces/w1/chats/a2";
  window.location.hash = chat;
  writeDraft(localStorage, side.id, "Unsent");
  const Page = pages.find(
    (page) => page.path === "/workspaces/:workspaceId/chats/:chatId",
  )?.component;
  if (!Page) throw new Error("Missing workspace chat page");
  const show = mountView({
    get: async (path: string) =>
      path === "projects" ? { projects: [] } : { agents: [worker, side] },
    send: async () => ({}),
    subscribe(topic: string, listener: (event: unknown) => void) {
      if (topic === "workspaces:list") listener({ type: "snapshot", workspaces: [workspace] });
      if (topic === "agent-recent:a2") listener({ type: "snapshot", agent: side });
      return () => {};
    },
  } as unknown as ApiClient);
  await show(<Page params={{ workspaceId: workspace.id, chatId: side.id }} />);
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  Object.defineProperty(input, "files", {
    value: [new File(["data"], "map.png", { type: "image/png" })],
  });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await vi.waitFor(() => expect(byName("Remove image map.png")).toBeDefined());
  expect(byName("Pipeline")).toBeUndefined();
  const menu = await open(byName("Chat actions"));
  expect([...menu.querySelectorAll("a")].map((link) => [link.textContent, link.hash])).toEqual([
    ["Details", `${chat}?pane=details`],
    ["Pipeline", `${chat}?pane=pipeline`],
    ["Run", `${chat}?pane=run`],
  ]);
  const navigate = (action: () => void) =>
    act(async () => {
      const changed = new Promise<void>((resolve) => {
        window.addEventListener("hashchange", () => resolve(), { once: true });
      });
      action();
      await changed;
    });
  await navigate(() => byName("Pipeline", menu)?.click());
  expect(window.location.hash).toBe(`${chat}?pane=pipeline`);
  expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
    "Pipeline",
  );
  await navigate(() => byName("Back")?.click());
  expect(window.location.hash).toBe(chat);
  expect(document.activeElement).toBe(byName("Chat actions"));
  expect(document.querySelector("textarea")?.value).toBe("Unsent");
  expect(byName("Remove image map.png")).toBeDefined();

  const target = `${chat}?pane=pipeline&run=r1&turn=t1&finding=2`;
  await navigate(() => {
    window.location.hash = target;
  });
  const tools = await open(byName("More workspace tools"));
  expect(byName("Pipeline", tools)?.getAttribute("href")).toBe(target);
  await choose(tools, "Pipeline");
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(window.location.hash).toBe(target);
});

describe("Current work in the Project Agent chat", () => {
  const empty: ProjectStatus = {
    projectId: "p1",
    decisions: [],
    cards: [],
    workspaces: [],
    pullRequests: [],
    docs: "missing",
    partial: false,
    omitted: { decisions: 0, cards: 0, workspaces: 0, pullRequests: 0 },
  };
  const card = {
    id: "c1",
    title: "Export colors",
    href: "#/board/c1",
    column: "review",
    workspaceId: "palette",
  } as const;
  const current: ProjectStatus = {
    ...empty,
    decisions: [
      {
        id: "q1",
        kind: "question",
        workspaceId: "palette",
        href: "#/",
        label: "Question · Palette",
      },
    ],
    cards: [
      {
        id: "c2",
        title: "Publish sample",
        href: "#/board/c2",
        column: "ready",
        blocked: true,
        prerequisites: [{ kind: "card", ...card, open: true }],
        omittedPrerequisites: 0,
      },
      { ...card, blocked: false, prerequisites: [], omittedPrerequisites: 0 },
    ],
    workspaces: [
      {
        id: "palette",
        href: "#/workspaces/palette",
        name: "Palette",
        state: "active",
        prNumber: 42,
        pipeline: {
          id: "r1",
          href: "#/workspaces/palette?pane=pipeline&run=r1",
          pipelineId: "release",
          state: "running",
          paused: true,
          asking: true,
          blocked: true,
        },
      },
      { id: "other", href: "#/workspaces/other", name: "Sketch", state: "active", prNumber: 42 },
    ],
    pullRequests: [
      {
        number: 42,
        href: "#/workspaces/palette?pane=pr",
        state: "open",
        lastKnown: true,
        stale: true,
      },
    ],
    docs: "docs/index.md",
  };

  function setup(phone: boolean) {
    screen(phone);
    vi.useFakeTimers();
    const read = vi.fn<(path: string) => Promise<ProjectStatus>>().mockResolvedValue(current);
    const events = new Map<string, (event: unknown) => void>();
    const show = mount({
      get: async (path: string) =>
        path.startsWith("agents?workspaceId=")
          ? { agents: [{ ...worker, workspaceId: path.slice("agents?workspaceId=".length) }] }
          : read(path),
      send: async () => ({}),
      subscribe(topic: string, listener: (event: unknown) => void) {
        events.set(topic, listener);
        if (topic === "agent-recent:a1") listener({ type: "snapshot", agent: worker });
        else if (topic === "agent-tasks:a1") listener({ agentId: worker.id, tasks: [] });
        else if (topic !== "agents:live") listener({});
        return () => events.delete(topic);
      },
    } as unknown as ApiClient);
    const openProject = (projectId = "p1") =>
      show({
        workspace: { ...workspace, id: `plan-${projectId}`, projectId, planner: true },
        projectAgent,
      });
    return { openProject, show, read, events };
  }

  it("links decisions, blockers and shared work and coalesces live updates without disturbing the composer", async () => {
    const { openProject, events, read } = setup(true);
    await openProject();
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(read).toHaveBeenCalledWith("workspaces/projects/p1/status");
    expect(read).toHaveBeenCalledTimes(2);
    expect(container?.textContent).not.toMatch(/Current work|1 decision|Memory/);
    const menu = await open(byName("Chat actions"));
    expect(byName(/^Current work/, menu)?.textContent).toContain(
      "1 decision · 1 blocked · 1 in review",
    );
    expect(byName("Publish sample")).toBeUndefined();
    const composer = container?.querySelector("textarea");
    await choose(menu, /^Current work/);
    const sheet = document.querySelector("[role=dialog]");
    expect(sheet?.textContent).toContain("waits for Export colors");
    expect(sheet?.textContent?.match(/last known, stale/g)).toHaveLength(1);
    expect(sheet?.textContent).toContain("docs/index.md");
    expect(byName(/Question · Palette/)?.getAttribute("href")).toBe("#/");
    expect(byName("Sketch")?.getAttribute("href")).toBe("#/workspaces/other");
    expect(byName(/Pipeline running .*paused, asking, blocked/)?.getAttribute("href")).toBe(
      "#/workspaces/palette?pane=pipeline&run=r1",
    );
    expect(byName("PR #42")?.getAttribute("href")).toBe("#/workspaces/palette?pane=pr");
    await act(async () => byName("Export colors")?.click());
    expect(window.location.hash).toBe(card.href);
    read.mockResolvedValue(empty);
    for (const topic of [
      "kanban:board",
      "attention:inbox",
      "workspaces:list",
      "pipelines:palette",
      "github-pr:palette",
    ]) {
      const emit = events.get(topic);
      if (!emit) throw new Error(`Missing subscription: ${topic}`);
      emit({ title: "Unrelated" });
    }
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(read).toHaveBeenCalledTimes(3);
    expect(sheet?.textContent).toContain("No current work");
    expect(sheet?.textContent).not.toMatch(/Unrelated|Export colors|docs\/index.md/);
    read.mockRejectedValueOnce(new Error("Offline"));
    await act(async () => byName("Refresh current work")?.click());
    expect(sheet?.textContent).toContain("Unavailable");
    await act(async () => byName("Close")?.click());
    expect((await open(byName("Chat actions"))).textContent).toContain("Unavailable");
    expect(container?.querySelector("textarea")).toBe(composer);
    expect(events.has("pipelines:palette")).toBe(false);
  });

  it("returns from Memory to the selected phone chat with its unsent draft", async () => {
    screen(true);
    const project = {
      id: "p1",
      name: "Harbor",
      slug: "harbor",
      path: "/tmp/harbor",
      vcs: "git",
      traits: [],
      createdAt: 0,
    };
    const show = mountView({
      get: async (path: string) =>
        path === "projects"
          ? { projects: [project] }
          : path.startsWith("agents?")
            ? { agents: [worker] }
            : empty,
      send: async () => ({}),
      subscribe(topic: string, listener: (event: unknown) => void) {
        if (topic === "workspaces:list")
          listener({ type: "snapshot", workspaces: [{ ...workspace, planner: true }] });
        if (topic === "agent-recent:a1") listener({ type: "snapshot", agent: worker });
        return () => {};
      },
    } as unknown as ApiClient);
    const Chat = pages.find(
      (page) => page.path === "/project-agents/:projectId/chats/:chatId",
    )?.component;
    const Memory = pages.find(
      (page) => page.path === "/project-agents/:projectId/chats/:chatId/memory",
    )?.component;
    if (!Chat || !Memory) throw new Error("Missing Project Agent pages");
    const params = { projectId: "p1", chatId: worker.id };
    window.location.hash = "#/project-agents/p1/chats/a1";
    await show(<Chat params={params} />);
    const box = container?.querySelector("textarea");
    if (!box) throw new Error("Missing composer");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        box,
        "Unsent",
      );
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(byName("Memory")).toBeUndefined();
    await choose(await open(byName("Chat actions")), /^Memory/);
    expect(window.location.hash).toBe("#/project-agents/p1/chats/a1/memory");
    await show(<Memory params={params} />);
    expect(container?.textContent).toContain("Notes for Harbor");
    await act(async () => byName("Chat")?.click());
    expect(window.location.hash).toBe("#/project-agents/p1/chats/a1");
    await show(<Chat params={params} />);
    expect(container?.querySelector("textarea")?.value).toBe("Unsent");
  });

  it("recovers from unavailable status and distinguishes partial records from empty work", async () => {
    const { openProject, read } = setup(false);
    read.mockRejectedValueOnce(new Error("Unavailable")).mockResolvedValueOnce({
      ...empty,
      partial: true,
      docs: "unavailable",
      pullRequests: "unavailable",
      omitted: { ...empty.omitted, cards: 2 },
      cards: [
        {
          ...card,
          workspaceId: null,
          blocked: true,
          prerequisites: [{ kind: "unavailable" }],
          omittedPrerequisites: 3,
        },
      ],
    });
    await openProject();
    expect(container?.textContent).toContain("Unavailable");
    expect(container?.querySelector('aside[aria-label="Project work"]')?.textContent).toContain(
      "Current work",
    );
    await act(async () => byName("Refresh current work")?.click());
    expect(container?.textContent).toContain("1+ blocked · 1+ in review · Partial");
    expect(container?.textContent).toContain("Prerequisites unavailable: 1");
    expect(container?.textContent).toContain("Prerequisites omitted: 3");
    expect(container?.textContent).toContain("Workspace unavailable");
    expect(container?.textContent).toContain("Pull requests unavailable");
    expect(container?.textContent).not.toMatch(/docs\/index.md|No current work/);

    read.mockResolvedValueOnce({
      ...current,
      partial: true,
      omitted: { ...empty.omitted, workspaces: 1, pullRequests: 1 },
      workspaces: current.workspaces.slice(1),
      pullRequests: [],
    });
    await act(async () => byName("Refresh current work")?.click());
    expect(container?.textContent).toContain("Workspace omitted");
    expect(container?.textContent).toContain("PR #42 omitted");
  });

  it("ignores late reads after refresh and project changes and skips ordinary chats", async () => {
    const { openProject, read, show } = setup(false);
    await show({ workspace });
    expect(read).not.toHaveBeenCalled();
    const first = Promise.withResolvers<ProjectStatus>();
    const next = Promise.withResolvers<ProjectStatus>();
    read
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(empty)
      .mockReturnValueOnce(next.promise)
      .mockResolvedValue({ ...empty, projectId: "p2" });
    await openProject();
    expect(container?.textContent).toContain("Loading…");
    await act(async () => byName("Refresh current work")?.click());
    await act(async () => first.resolve(current));
    expect(container?.textContent).toContain("No current work");
    await act(async () => byName("Refresh current work")?.click());
    await openProject("p2");
    await act(async () => next.resolve(current));
    expect(read).toHaveBeenLastCalledWith("workspaces/projects/p2/status");
    expect(container?.textContent).toContain("No current work");
    expect(container?.textContent).not.toContain("1 decision");
  });
});

describe("the chat header on a wide screen", () => {
  it("keeps chat management beside the conversation picker", async () => {
    const sent = await render({ phone: false });
    const header = container?.querySelector('header [aria-label="Chat navigation"]') as HTMLElement;
    expect(header.textContent).toContain("Work");
    expect(container?.querySelector("nav[aria-label=Chats]")).toBeNull();
    expect(byName(/^Switch conversation:/, header)).toBeDefined();
    expect(byName("Stop agent")).toBeUndefined();
    expect(byName("Compact")).toBeUndefined();
    const menu = await open(byName("Chat actions", header));
    expect(byName("Compact", menu)).toBeDefined();
    expect(byName("Rename", menu)).toBeDefined();
    expect(byName("Close this chat", menu)).toBeDefined();
    await choose(menu, "Stop agent");
    expect(sent.at(-1)?.path).toBe("agents/a1/stop");
  });

  it("aborts only the current turn while stopping and compacting are disabled", async () => {
    const agent = { ...worker, status: "busy" } as const;
    const sent = await render({ phone: false, agent, chats: [agent] });
    await act(async () => byName("Abort")?.click());
    expect(sent.at(-1)?.path).toBe("agents/a1/abort");
    const menu = await open(byName("Chat actions"));
    for (const action of ["Stop agent", "Compact", "Close this chat"]) {
      expect(byName(action, menu)?.getAttribute("aria-disabled")).toBe("true");
    }
  });
});
