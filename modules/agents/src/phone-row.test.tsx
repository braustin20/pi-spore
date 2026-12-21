// @vitest-environment happy-dom
import { type ApiClient, ApiContext, type WebHost } from "@pi-spore/module-api";
import type { Agent, Workspace } from "@pi-spore/shared";
import { PHONE_QUERY, TooltipProvider } from "@pi-spore/ui";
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
  let main: ComponentType<{ workspace: Workspace; chatId?: string }> | undefined;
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
  window.location.hash = "";
});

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
  const Pane = mainPane();
  const sent: { path: string; body: unknown }[] = [];
  const api = {
    get: async () => ({ agents: chats }),
    send: async (_method: string, path: string, body?: unknown) => {
      sent.push({ path, body });
      return path === "agents/chats" ? { agent: { id: "a3" } } : {};
    },
    subscribe: (topic: string, onEvent: (event: unknown) => void) => {
      if (topic !== `agent:${agent.id}`) return () => {};
      onEvent({
        type: "snapshot",
        agent,
        contextUsage: { tokens: 42_000, contextWindow: 100_000, percent: 42 },
      });
      return () => {};
    },
  } as unknown as ApiClient;
  container = document.body.appendChild(document.createElement("div"));
  await act(async () => {
    root = createRoot(container as HTMLElement);
    root.render(
      <ApiContext value={api}>
        <TooltipProvider>
          <Pane workspace={shown} chatId={agent.id} />
        </TooltipProvider>
      </ApiContext>,
    );
  });
  return sent;
}

const byName = (name: string | RegExp, scope: ParentNode = document) =>
  [...scope.querySelectorAll<HTMLElement>("button, a, [role=menuitem]")].find((element) => {
    const text = element.getAttribute("aria-label") ?? element.textContent ?? "";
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
    expect(section.querySelector("header")?.textContent).toContain("context 42%");
    expect(section.querySelector("nav[aria-label=Chats]")).toBeNull();
    expect(byName("Stop agent")).toBeUndefined();
    expect(byName("Chat actions")).toBeDefined();
    expect(byName("Chats: Main work")).toBeDefined();
    expect(section.textContent).toContain("idle");
  });

  it("runs each chat action from the menu", async () => {
    const sent = await render({ phone: true });
    const actions = async (name: string) => choose(await open(byName("Chat actions")), name);

    const menu = await open(byName("Chat actions"));
    await choose(menu, "Compact");
    await actions("Stop agent");
    await actions("New chat");
    await actions("Side chat");
    await actions("Side chat with context");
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
    const picker = await open(byName("Chats: Earlier"));
    const current = picker.querySelector<HTMLAnchorElement>(
      'a[href="#/project-agents/p1/chats/a1"]',
    );
    expect(current?.textContent).toContain("Active");
    expect(picker.querySelector('[aria-current="page"]')?.textContent).toContain("Earlier");
    await act(async () => current?.click());
    await act(async () => byName(/New chat/)?.click());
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

  it("lists every chat in the picker and links to each one", async () => {
    await render({ phone: true });
    const menu = await open(byName("Chats: Main work"));
    const links = [...menu.querySelectorAll<HTMLAnchorElement>("a[role=menuitem]")];
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "#/workspaces/w1/chats/a1",
      "#/workspaces/w1/chats/a2",
    ]);
    expect(links[0]?.getAttribute("aria-current")).toBe("page");
    expect(links[1]?.getAttribute("aria-current")).toBeNull();
    expect(links[1]?.textContent).toContain("(side chat)");
    await act(async () => links[1]?.click());
    expect(window.location.hash).toBe("#/workspaces/w1/chats/a2");
  });
});

describe("the chat header on a wide screen", () => {
  it("keeps the tabs and puts chat management in the header menu", async () => {
    const sent = await render({ phone: false });
    const header = container?.querySelector("header") as HTMLElement;
    expect(header.textContent).toContain("Work");
    expect(container?.querySelector("nav[aria-label=Chats]")).not.toBeNull();
    expect(byName("Stop agent")).toBeUndefined();
    expect(byName("Compact")).toBeUndefined();
    const menu = await open(byName("Chat actions", header));
    expect(byName("Compact", menu)).toBeDefined();
    expect(byName("Rename", menu)).toBeDefined();
    await choose(menu, "Stop agent");
    expect(sent.at(-1)?.path).toBe("agents/a1/stop");
  });

  it("aborts only the current turn while stopping and compacting are disabled", async () => {
    const agent = { ...worker, status: "busy" } as const;
    const sent = await render({ phone: false, agent, chats: [agent] });
    await act(async () => byName("Abort")?.click());
    expect(sent.at(-1)?.path).toBe("agents/a1/abort");
    const menu = await open(byName("Chat actions"));
    for (const action of ["Stop agent", "Compact"]) {
      expect(byName(action, menu)?.getAttribute("aria-disabled")).toBe("true");
    }
  });

  it("makes the Chats row the containing block of its hidden tab labels", async () => {
    await render({ phone: false });
    // sr-only labels are position: absolute. Without a positioned row they escape its scroll clip and widen
    // the page. happy-dom has no layout, so the test checks the class.
    expect(document.querySelector("nav[aria-label=Chats]")?.classList).toContain("relative");
  });
});
