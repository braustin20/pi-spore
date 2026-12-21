// @vitest-environment happy-dom
import { type ApiClient, ApiContext, type WebHost } from "@pi-spore/module-api";
import { type Agent, emptyChat, type Workspace } from "@pi-spore/shared";
import { PHONE_QUERY, TooltipProvider } from "@pi-spore/ui";
import type { ComponentType } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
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

const idle: Agent = {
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

const busy: Agent = { ...idle, status: "busy" };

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
  vi.unstubAllGlobals();
  window.location.hash = "";
});

const auto = { provider: "spore", id: "auto", name: "Auto (pi-spore router)" };
const astra = { provider: "openai", id: "family/astra", name: "Astra", tier: "top" };
const choices = { models: [auto, astra], thinkingLevels: ["off", "low", "high"] };

async function render({
  phone,
  agent,
  snapshot = {},
}: {
  phone: boolean;
  agent: Agent;
  snapshot?: Record<string, unknown>;
}) {
  screen(phone);
  const Pane = mainPane();
  const models = vi.fn(async () => choices);
  const send = vi.fn(async (_method: string, _path: string, _body: unknown) => ({}));
  let emit: (event: unknown) => void;
  const api = {
    get: async (path: string) =>
      path === "agents/model-servers"
        ? { generation: 0, servers: [] }
        : path === `agents/${agent.id}/models`
          ? models()
          : { agents: [agent] },
    send,
    subscribe: (topic: string, onEvent: (event: unknown) => void) => {
      if (topic === `agent:${agent.id}`) {
        emit = onEvent;
        onEvent({ type: "snapshot", agent, model: auto, thinkingLevel: "high", ...snapshot });
      }
      return () => {};
    },
  } as unknown as ApiClient;
  container = document.body.appendChild(document.createElement("div"));
  await act(async () => {
    root = createRoot(container as HTMLElement);
    root.render(
      <ApiContext value={api}>
        <TooltipProvider>
          <Pane workspace={workspace} chatId={agent.id} />
        </TooltipProvider>
      </ApiContext>,
    );
  });
  send.mockClear();
  return { models, send, publish: (event: unknown) => act(async () => emit(event)) };
}

const trigger = () =>
  document.querySelector<HTMLButtonElement>('button[aria-label^="Model and effort:"]');
const slider = () => document.querySelector<HTMLInputElement>('input[type="range"]');
async function input(index: number) {
  const range = slider();
  if (!range) throw new Error("No effort slider");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
      range,
      String(index),
    );
    range.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (element) => (element.getAttribute("aria-label") ?? element.textContent) === name,
  );
const labelled = (name: string) => document.querySelector<HTMLElement>(`[aria-label="${name}"]`);

/** The composer's button row: the element that holds "Add images". */
function row() {
  const add = button("Add images");
  if (!add?.parentElement) throw new Error("no Add images button");
  return add.parentElement;
}

describe("the composer on a phone", () => {
  it("puts the busy controls in the one button row and leaves out the model and thinking", async () => {
    await render({
      phone: true,
      agent: busy,
      snapshot: {
        chat: { ...emptyChat(), queue: { steering: [], followUp: ["Review the changes."] } },
      },
    });
    expect(container?.textContent).toContain("Review the changes.");
    const abort = button("Abort");
    const steer = button("Steer");
    const arrow = button("Choose when the message goes in");
    expect(abort).toBeDefined();
    expect(steer).toBeDefined();
    expect(arrow).toBeDefined();
    for (const control of [abort, steer, arrow]) expect(row().contains(control as Node)).toBe(true);
    // Abort and the send button show as icons only; their text stays for screen readers.
    expect(abort?.querySelector("span")?.classList).toContain("max-md:sr-only");
    expect(steer?.querySelector("span")?.classList).toContain("max-md:sr-only");
    expect(arrow?.classList).toContain("max-md:min-w-11");
    // The Steer / Follow up choice is the arrow's menu, not a select.
    expect(labelled("When a message sent now goes in")).toBeNull();
    expect(trigger()).toBeNull();
  });

  it("keeps the picker and Send in the button row while idle", async () => {
    await render({ phone: true, agent: idle });
    expect(row().contains(trigger())).toBe(true);
    expect(row().contains(button("Send") as Node)).toBe(true);
    expect(labelled("When a message sent now goes in")).toBeNull();
  });
});

describe("the composer on a wide screen", () => {
  it("still shows the picker while busy", async () => {
    await render({ phone: false, agent: busy });
    expect(button("Choose when the message goes in")).toBeDefined();
    expect(labelled("When a message sent now goes in")).toBeNull();
    expect(button("Abort")).toBeDefined();
    expect(trigger()).not.toBeNull();
  });
});

describe("the chat picker", () => {
  it("keeps Auto fixed on a stage, distinguishes the last reply and lets effort change", async () => {
    const stage: Agent = { ...idle, id: "a2", role: "worker", kind: "stage" };
    const { publish, send } = await render({ phone: true, agent: stage });
    await act(async () => trigger()?.click());
    expect(button("Autospore/auto")?.disabled).toBe(true);
    expect(document.body.textContent).not.toContain("Last reply:");
    const reply = {
      role: "assistant",
      provider: "strata",
      model: "qwen",
      thinkingLevel: "off",
      content: [],
    };
    await publish({ type: "pi", event: { type: "message_end", message: reply } });
    expect(document.body.textContent).toContain("Last reply: strata/qwen · Off");
    expect(trigger()?.title).toBe("Auto (spore/auto) · High");
    await input(1);
    await input(0);
    expect(send.mock.calls).toEqual([["POST", "agents/a2/thinking", { level: "low" }]]);
    expect(trigger()?.title).toContain("High");
    await publish({ type: "model", model: auto, thinkingLevel: "low" });
    expect(trigger()?.title).toBe("Auto (spore/auto) · Low");
  });

  it("commits only the released stop when touch input fires during a drag", async () => {
    const { send } = await render({ phone: true, agent: idle });
    await act(async () => trigger()?.click());
    const range = slider();
    if (!range) throw new Error("No effort slider");
    vi.spyOn(range, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 44));
    const touch = (type: string, clientX: number) =>
      act(async () => {
        range.dispatchEvent(
          new PointerEvent(type, { bubbles: true, pointerType: "touch", isPrimary: true, clientX }),
        );
      });
    await touch("pointerdown", 250);
    await touch("pointermove", 140);
    await input(0);
    expect(send).not.toHaveBeenCalled();
    await touch("pointerup", 140);
    expect(send.mock.calls).toEqual([["POST", "agents/a1/thinking", { level: "low" }]]);
  });

  it("keeps a confirmed switch across a failed refresh and an independent effort failure", async () => {
    const { models, send, publish } = await render({ phone: false, agent: idle });
    await act(async () => trigger()?.click());
    await act(async () => button("Autospore/auto")?.click());
    expect(document.activeElement).toBe(labelled("Search models"));
    send.mockRejectedValueOnce(new Error("No access"));
    await act(async () => button("Astraopenai/family/astra")?.click());
    expect(document.body.textContent).toContain("No access");
    expect(trigger()?.title).toContain("Auto");
    models.mockRejectedValueOnce(new Error("List unavailable"));
    await act(async () => button("Astraopenai/family/astra")?.click());
    expect(labelled("Search models")).toBeNull();
    await input(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]).toEqual([
      "POST",
      "agents/a1/model",
      { provider: "openai", modelId: "family/astra" },
    ]);
    await publish({ type: "model", model: astra, thinkingLevel: "medium" });
    expect(trigger()?.title).toContain("Astra (openai/family/astra) · Medium");
    expect(slider()).toBeNull();
    expect(document.body.textContent).toContain("List unavailable");
    models.mockResolvedValueOnce({ ...choices, thinkingLevels: ["medium", "max"] });
    await act(async () => button("Retry")?.click());
    expect(slider()?.getAttribute("aria-valuetext")).toBe("Medium");
    send.mockRejectedValueOnce(new Error("Refused effort"));
    await input(1);
    expect(send.mock.calls[2]).toEqual(["POST", "agents/a1/thinking", { level: "max" }]);
    expect(document.body.textContent).toContain("Refused effort");
    expect(slider()?.getAttribute("aria-valuetext")).toBe("Medium");
    expect(trigger()?.title).toContain("Astra");
    await act(async () => button("Close")?.click());
    await act(async () => trigger()?.click());
    expect(document.body.textContent).not.toContain("Refused effort");
  });

  it("ignores another model’s late levels and requires an explicit supported pick", async () => {
    const { models, publish, send } = await render({ phone: true, agent: idle });
    const first = Promise.withResolvers<typeof choices>();
    models.mockReturnValueOnce(first.promise);
    await act(async () => trigger()?.click());
    models.mockResolvedValueOnce({ ...choices, thinkingLevels: ["off"] });
    await publish({ type: "model", model: astra, thinkingLevel: "high" });
    await act(async () => first.resolve(choices));
    expect(slider()).toBeNull();
    expect(send).not.toHaveBeenCalled();
    await act(async () => button("Off")?.click());
    expect(send.mock.calls).toEqual([["POST", "agents/a1/thinking", { level: "off" }]]);
  });
});
