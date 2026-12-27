// @vitest-environment happy-dom
import { type ApiClient, ApiContext, type WebHost } from "@pi-spore/module-api";
import { type Agent, emptyChat, type Workspace } from "@pi-spore/shared";
import { PhoneHeaderSlot, TooltipProvider } from "@pi-spore/ui";
import type { ComponentType } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { agentsWeb } from "./web.js";
import { type AgentsWeb, AgentsWebKey } from "./web-contract.js";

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

const chat = (id: string, active: boolean): Agent => ({
  id,
  workspaceId: "w1",
  role: "orchestrator",
  kind: "worker",
  active,
  status: "idle",
  statusSince: 0,
  createdAt: 0,
});

function setup() {
  let main: ComponentType<{ workspace: Workspace; chatId?: string }> | undefined;
  let web: AgentsWeb | undefined;
  const view = {
    setMain: (pane: typeof main) => (main = pane),
    setStatus: () => {},
    addSection: () => {},
  };
  agentsWeb.setup({
    provide: (key: unknown, impl: AgentsWeb) => {
      if (key === AgentsWebKey) web = impl;
    },
    use: () => view,
  } as unknown as WebHost);
  if (!main || !web) throw new Error("the agents module did not set up");
  return { Pane: main, web };
}

let container: HTMLElement | undefined;
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
});

async function render(chatId?: string) {
  const { Pane, web } = setup();
  const show = (id?: string) =>
    root?.render(
      <ApiContext value={api}>
        <TooltipProvider>
          <Pane workspace={workspace} {...(id === undefined ? {} : { chatId: id })} />
        </TooltipProvider>
      </ApiContext>,
    );
  const agents = [chat("a1", true), chat("a2", false)];
  const api = {
    get: async () => ({ agents }),
    send: async () => ({}),
    subscribe: () => () => {},
  } as unknown as ApiClient;
  container = document.body.appendChild(document.createElement("div"));
  await act(async () => {
    root = createRoot(container as HTMLElement);
    show(chatId);
  });
  return { web, show };
}

describe("the chat on screen", () => {
  it("is the active chat when the route names no chat", async () => {
    const { web } = await render();
    expect(web.shownChat()).toBe("a1");
  });

  it("follows a switch to another chat", async () => {
    const { web, show } = await render();
    await act(async () => show("a2"));
    expect(web.shownChat()).toBe("a2");
  });

  it("is the chat the route names", async () => {
    const { web } = await render("a2");
    expect(web.shownChat()).toBe("a2");
  });

  it("reactivates an older project chat explicitly and never shows it under a different project", async () => {
    const { Pane, web } = setup();
    const first = { ...workspace, planner: true };
    const second = { ...first, id: "w2", projectId: "p2" };
    const old: Agent = { ...chat("old", false), role: "planner", title: "Earlier" };
    const active = { ...old, id: "current", active: true, title: "Current" };
    const other = { ...active, workspaceId: second.id, id: "other", title: "Other" };
    const agents = [old, active, other];
    const next = Promise.withResolvers<void>();
    let update: (event: unknown) => void;
    const api = {
      get: async (path: string) => {
        if (path === `agents?workspaceId=${first.id}`) return { agents: [old, active] };
        await next.promise;
        return { agents: [other] };
      },
      send: async (_method: string, path: string) => {
        if (path === "agents/old/activate") {
          old.active = true;
          active.active = false;
          update({ type: "agent", agent: old });
        }
        return {};
      },
      subscribe: (topic: string, onEvent: (event: unknown) => void) => {
        const agent = agents.find((item) => topic === `agent-recent:${item.id}`);
        if (agent) {
          update = onEvent;
          const messages = [{ role: "user", content: `Message for ${agent.id}` }];
          onEvent({ type: "snapshot", agent, chat: { ...emptyChat(), messages } });
        }
        return () => {};
      },
    } as unknown as ApiClient;
    container = document.body.appendChild(document.createElement("div"));
    const slot = container.appendChild(document.createElement("header"));
    root = createRoot(container.appendChild(document.createElement("main")));
    const show = (selected: Workspace) =>
      act(async () =>
        root?.render(
          <ApiContext value={api}>
            <TooltipProvider>
              <PhoneHeaderSlot value={slot}>
                <Pane workspace={selected} chatId="old" />
              </PhoneHeaderSlot>
            </TooltipProvider>
          </ApiContext>,
        ),
      );
    await show(first);
    const picker = () =>
      act(async () =>
        container
          ?.querySelector<HTMLButtonElement>('button[aria-label^="Switch conversation"]')
          ?.click(),
      );
    await picker();
    const viewing = () =>
      document.querySelector<HTMLAnchorElement>('nav[aria-label=Chats] a[aria-current="page"]');
    expect(viewing()?.textContent).toContain("Earlier");
    expect(
      document.querySelector('a[href="#/project-agents/p1/chats/current"]')?.textContent,
    ).toContain("Active");
    await act(async () => viewing()?.click());
    expect(container.textContent).toContain("Message for old");
    expect(container.querySelector("textarea")).toBeNull();
    const activate = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Make active",
    );
    await act(async () => activate?.click());
    expect(container.querySelector("textarea")?.disabled).toBe(false);
    await picker();
    expect(viewing()?.textContent).toContain("Active");
    await show(second);
    expect(web.shownChat()).toBeUndefined();
    expect(container.textContent).not.toContain("Message for old");
    await act(async () => next.resolve());
    expect(web.shownChat()).toBe("other");
    expect(container.textContent).toContain("Message for other");
    expect(container.textContent).not.toContain("Message for old");
  });

  it("is none after the chat pane leaves the page", async () => {
    const { web } = await render();
    await act(async () => root?.unmount());
    root = undefined;
    expect(web.shownChat()).toBeUndefined();
  });
});
