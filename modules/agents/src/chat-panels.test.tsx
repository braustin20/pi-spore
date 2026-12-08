// @vitest-environment happy-dom
import { type ApiClient, ApiContext, type WebHost } from "@pi-spore/module-api";
import type { Agent, Workspace } from "@pi-spore/shared";
import { TooltipProvider } from "@pi-spore/ui";
import type { ComponentType } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { agentsWeb } from "./web.js";
import type { AgentsWeb } from "./web-contract.js";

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

const agent: Agent = {
  id: "a1",
  workspaceId: "w1",
  role: "orchestrator",
  kind: "worker",
  active: true,
  status: "idle",
  statusSince: 0,
  createdAt: 0,
};

function setup() {
  let main: ComponentType<{ workspace: Workspace; chatId?: string }> | undefined;
  let web: AgentsWeb | undefined;
  const view = {
    setMain: (pane: typeof main) => (main = pane),
    setStatus: () => {},
    addSection: () => {},
  };
  agentsWeb.setup({
    provide: (_key: unknown, value: AgentsWeb) => (web = value),
    use: () => view,
  } as unknown as WebHost);
  if (!main || !web) throw new Error("the agents module did not set up its pane and interface");
  return { Pane: main, web };
}

let container: HTMLElement | undefined;
afterEach(() => container?.remove());

describe("chat panels", () => {
  it("render at the end of the chat's scrolling list, not in the footer", async () => {
    const { Pane, web } = setup();
    web.addChatPanel("test", () => <p data-testid="panel">Panel</p>);
    const api = {
      get: async () => ({ agents: [agent] }),
      send: async () => ({}),
      subscribe: (topic: string, onEvent: (event: unknown) => void) => {
        if (topic === `agent:${agent.id}`) {
          onEvent({
            type: "snapshot",
            agent,
            chat: {
              messages: [{ role: "user", content: "Hello there", timestamp: 0 }],
              running: [],
              queue: { steering: [], followUp: [] },
              busy: false,
            },
          });
        }
        return () => {};
      },
    } as unknown as ApiClient;
    container = document.body.appendChild(document.createElement("div"));
    await act(async () => {
      createRoot(container as HTMLElement).render(
        <ApiContext value={api}>
          <TooltipProvider>
            <Pane workspace={workspace} chatId={agent.id} />
          </TooltipProvider>
        </ApiContext>,
      );
    });

    const section = container.querySelector("section") as HTMLElement;
    const scroller = section.querySelector(".overflow-y-auto") as HTMLElement;
    const panel = section.querySelector('[data-testid="panel"]') as HTMLElement;
    const message = [...scroller.querySelectorAll("*")].findLast((element) =>
      element.textContent?.includes("Hello there"),
    ) as HTMLElement;
    expect(scroller.contains(panel)).toBe(true);
    expect(message.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect((section.lastElementChild as HTMLElement).contains(panel)).toBe(false);
  });
});
