// @vitest-environment happy-dom
import { type ApiClient, ApiContext, type WebHost } from "@pi-spore/module-api";
import type { Agent, ChatMessage, Workspace } from "@pi-spore/shared";
import { TooltipProvider } from "@pi-spore/ui";
import type { ComponentType } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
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
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("chat panels", () => {
  async function renderChat(messages: ChatMessage[]) {
    const { Pane, web } = setup();
    web.addChatPanel("test", () => <p data-testid="panel">Panel</p>);
    let emit!: (event: unknown) => void;
    const api = {
      get: async () => ({ agents: [agent] }),
      send: async () => ({}),
      subscribe: (topic: string, onEvent: (event: unknown) => void) => {
        if (topic === `agent:${agent.id}`) {
          emit = onEvent;
          onEvent({
            type: "snapshot",
            agent,
            chat: {
              messages,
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
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <ApiContext value={api}>
          <TooltipProvider>
            <Pane workspace={workspace} chatId={agent.id} />
          </TooltipProvider>
        </ApiContext>,
      );
    });

    const section = container.querySelector("section") as HTMLElement;
    const scroller = section.querySelector(".overflow-y-auto") as HTMLElement;
    return { section, scroller, emit };
  }

  it("render at the end of the chat's scrolling list, not in the footer", async () => {
    const { section, scroller } = await renderChat([{ role: "user", content: "Hello there" }]);
    const panel = section.querySelector('[data-testid="panel"]') as HTMLElement;
    const message = [...scroller.querySelectorAll("*")].findLast((element) =>
      element.textContent?.includes("Hello there"),
    ) as HTMLElement;
    expect(scroller.contains(panel)).toBe(true);
    expect(message.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect((section.lastElementChild as HTMLElement).contains(panel)).toBe(false);
  });

  it("keeps the reading position and focused draft across a live chat snapshot", async () => {
    const { section, scroller, emit } = await renderChat([]);
    const box = section.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      box.focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        box,
        "Draft",
      );
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    Object.defineProperties(scroller, {
      clientHeight: { value: 400 },
      scrollHeight: { value: 1200 },
    });
    scroller.scrollTop = 300;
    scroller.dispatchEvent(new Event("scroll"));
    act(() =>
      emit({
        type: "snapshot",
        agent: { ...agent, status: "busy" },
        chat: {
          messages: [{ role: "user", content: "Earlier prompt" }],
          running: [],
          queue: { steering: [], followUp: ["Check later"] },
          busy: true,
        },
      }),
    );
    expect(scroller.textContent).toContain("Check later");
    expect(scroller.scrollTop).toBe(300);
    expect(document.activeElement).toBe(box);
    expect(box.value).toBe("Draft");
  });

  it("keeps the reader in place when expanding a group at the bottom", async () => {
    let resize!: () => void;
    vi.stubGlobal(
      "ResizeObserver",
      class extends ResizeObserver {
        constructor(callback: ResizeObserverCallback) {
          super(callback);
          resize = () => callback([], this);
        }
      },
    );
    const calls = Array.from({ length: 20 }, (_, i) => ({
      type: "toolCall",
      id: String(i),
      name: "read",
    }));
    const { scroller, emit } = await renderChat([
      { role: "assistant", content: calls },
      ...calls.map(({ id }) => ({ role: "toolResult", toolCallId: id, content: "ok" })),
    ]);
    const group = scroller.querySelector("details") as HTMLDetailsElement;
    Object.defineProperties(scroller, {
      clientHeight: { value: 400 },
      scrollHeight: { get: () => (group.open ? 1193 : 400) },
    });
    scroller.dispatchEvent(new Event("scroll"));
    group.querySelector<HTMLElement>("summary span")?.click();
    expect(group.open).toBe(true);
    act(() => {
      emit({ type: "pi", event: { type: "message_start", message: { role: "assistant" } } });
    });
    expect(scroller.scrollTop).toBe(0);
    resize();
    expect(scroller.scrollTop).toBe(0);
  });
});
