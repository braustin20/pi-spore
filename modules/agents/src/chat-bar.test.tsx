// @vitest-environment happy-dom
import { type ApiClient, ApiContext, type WebHost } from "@pi-spore/module-api";
import type { Agent, Workspace } from "@pi-spore/shared";
import { PhoneHeaderSlot, TooltipProvider } from "@pi-spore/ui";
import { act, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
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
const main: Agent = {
  id: "main",
  workspaceId: "w1",
  role: "orchestrator",
  kind: "worker",
  active: true,
  status: "idle",
  statusSince: 0,
  title: "First draft",
  createdAt: 0,
};
const side: Agent = { ...main, id: "side", kind: "side", title: "Alternative" };
const old: Agent = { ...main, id: "old", active: false, title: "Earlier" };
let container: HTMLElement;
let root: ReturnType<typeof createRoot>;
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.location.hash = "";
});

async function openPicker(
  selected: Agent,
  planner = false,
  get = async (_path: string) => ({ agents: planner ? [main, old] : [main, side, old] }),
) {
  const listeners = new Map<string, (event: unknown) => void>();
  let starts = 0;
  const sent: unknown[] = [];
  const api = {
    get,
    send: async (_method: string, path: string, body: unknown) => {
      if (path === "agents") starts++;
      if (path === "agents/chats") sent.push(body);
      return { agent: { id: "created" } };
    },
    subscribe: (topic: string, listener: (event: unknown) => void) => {
      listeners.set(topic, listener);
      if (topic === `agent-recent:${selected.id}`) listener({ type: "snapshot", agent: selected });
      return () => listeners.delete(topic);
    },
  } as unknown as ApiClient;
  let Pane!: ComponentType<{ workspace: Workspace; chatId: string }>;
  const view = {
    setMain: (pane: typeof Pane) => (Pane = pane),
    setStatus: () => {},
    addSection: () => {},
  };
  agentsWeb.setup({ provide: () => {}, use: () => view } as unknown as WebHost);
  container = document.body.appendChild(document.createElement("div"));
  const slot = container.appendChild(document.createElement("header"));
  root = createRoot(container.appendChild(document.createElement("main")));
  const show = (place: Workspace, chat: Agent) =>
    act(async () => {
      selected = chat;
      root.render(
        <ApiContext value={api}>
          <TooltipProvider>
            <PhoneHeaderSlot value={slot}>
              <Pane workspace={place} chatId={chat.id} />
            </PhoneHeaderSlot>
          </TooltipProvider>
        </ApiContext>,
      );
    });
  await show({ ...workspace, planner }, selected);
  const open = () =>
    act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label^="Switch conversation"]')
        ?.click(),
    );
  await open();
  const update = (event: unknown) => act(async () => listeners.get("agents:live")?.(event));
  return { sent, open, update, show, listeners, starts: () => starts };
}

const rows = () => [...document.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Chats"] a')];
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find(
    (item) => item.textContent?.trim() === name,
  );

it("keeps the open picker in server order across live changes without activating history", async () => {
  const { update } = await openPicker(old);
  expect(container.querySelector("header a")?.getAttribute("href")).toBe("#/workspaces/w1");
  expect(rows()[0]?.textContent).toContain("Active");
  expect(rows()[2]?.textContent).toMatch(/Earlier.*Read-only.*Viewing/);
  expect(container.querySelector("textarea")).toBeNull();
  await update({ type: "agent", agent: { ...side, status: "busy" } });
  expect(rows()[1]?.textContent).toContain("Working");
  await update({ type: "agent", agent: side });
  expect(rows()[1]?.textContent).not.toContain("Working");
  await update({ type: "agent", agent: { ...main, id: "stage", role: "worker", kind: "stage" } });
  await update({ type: "agent", agent: { ...side, id: "other", workspaceId: "w2" } });
  expect(rows().map((row) => row.hash)).toEqual(
    ["main", "side", "stage", "old"].map((id) => `#/workspaces/w1/chats/${id}`),
  );
  expect(rows()[2]?.textContent).toContain("Worker");
  await update({ type: "removed", id: side.id });
  expect(rows().map((row) => row.hash)).not.toContain("#/workspaces/w1/chats/side");
  await act(async () => rows()[1]?.click());
  expect(window.location.hash).toBe("#/workspaces/w1/chats/stage");
});

it("keeps reconnect and archived stage selection ahead of late focus reads", async () => {
  const stage: Agent = { ...main, id: "stage", kind: "stage", role: "reviewer", status: "stopped" };
  const late = Promise.withResolvers<{ agents: Agent[] }>();
  const stale = Promise.withResolvers<{ agents: Agent[] }>();
  const reads: string[] = [];
  const pane = await openPicker(main, false, async (path) => {
    reads.push(path);
    if (reads.length === 2) return late.promise;
    if (reads.length === 3) return stale.promise;
    return { agents: reads.length === 1 ? [main, side] : [main, stage] };
  });
  const focus = () =>
    act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
  await focus();
  await pane.update({ type: "snapshot", agents: [main] });
  await act(async () => late.resolve({ agents: [main, side] }));
  expect(rows().map((row) => row.hash)).toEqual(["#/workspaces/w1/chats/main"]);
  await focus();
  await pane.show({ ...workspace, state: "archived" }, stage);
  await focus();
  await act(async () => stale.resolve({ agents: [main] }));
  expect(pane.starts()).toBe(3);
  expect(reads).toEqual(Array(5).fill("agents?workspaceId=w1"));
  expect([...pane.listeners.keys()]).toEqual(["agent-recent:stage"]);
  await pane.open();
  expect(rows()[1]?.textContent).toContain("Viewing");
  expect(button("New chat")?.disabled).toBe(true);
});

it("starts fresh and side chats from the desktop picker, including a context fork", async () => {
  const { sent, open } = await openPicker(main);
  for (const name of ["New chat", "Side chat", "Side chat with context"]) {
    await act(async () => button(name)?.click());
    expect(document.querySelector("[role=dialog]")).toBeNull();
    await open();
  }
  expect(sent).toEqual([
    { workspaceId: "w1", kind: "worker" },
    { workspaceId: "w1", kind: "side" },
    { workspaceId: "w1", kind: "side", fork: true },
  ]);
});

it("only offers a fresh conversation in a project picker", async () => {
  const { sent } = await openPicker(old, true);
  expect(button("Side chat")).toBeUndefined();
  expect(button("Side chat with context")).toBeUndefined();
  await act(async () => button("New chat")?.click());
  expect(sent).toEqual([{ workspaceId: "w1", kind: "worker" }]);
});
