// @vitest-environment happy-dom
import {
  type ApiClient,
  ApiContext,
  ApiRequestError,
  SettingsModelsContext,
  useModelChoices,
} from "@pi-spore/module-api";
import {
  modelServerView,
  type RoleModelsResponse,
  type TrustedModelServer,
} from "@pi-spore/shared";
import { TooltipProvider } from "@pi-spore/ui";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RoleModelsSection } from "./role-models-section.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MODELS = {
  models: [
    { provider: "anthropic", id: "claude-a", name: "Claude A", thinkingLevels: ["off", "high"] },
    { provider: "openai", id: "gpt-x", thinkingLevels: ["off"] },
  ],
};

const LIST: RoleModelsResponse = {
  roles: [
    { name: "orchestrator", kind: "role", model: "anthropic/claude-a", thinking: "high" },
    { name: "planner", kind: "role", fallback: "orchestrator", thinking: false },
    { name: "coordinator", kind: "role", fallback: "orchestrator", thinking: "off" },
    { name: "scout", kind: "subagent", description: "Looks around the code" },
    { name: "reviewer", kind: "subagent" },
  ],
};

let container: HTMLElement | undefined;
afterEach(() => {
  container?.remove();
  document.body.innerHTML = "";
});

function Settings() {
  const models = useModelChoices({ settings: true });
  return (
    <SettingsModelsContext value={models}>
      <RoleModelsSection />
    </SettingsModelsContext>
  );
}

async function render(
  send: (method: string, path: string, body: unknown) => Promise<unknown>,
  get?: ApiClient["get"],
) {
  const api = {
    get:
      get ??
      (async (path: string) => {
        if (path === "agents/model-servers") return { generation: 0, servers: [] };
        if (path === "agents/role-models") return LIST;
        if (path === "agents/models") return MODELS;
        throw new Error(`unexpected GET ${path}`);
      }),
    send: vi.fn(send),
  } as unknown as ApiClient;
  container = document.body.appendChild(document.createElement("div"));
  const root = container;
  await act(async () => {
    createRoot(root).render(
      <ApiContext value={api}>
        <TooltipProvider>
          <Settings />
        </TooltipProvider>
      </ApiContext>,
    );
  });
  return { root, send: api.send as ReturnType<typeof vi.fn> };
}

const picker = (root: Element, name: string) => {
  const found = root.querySelector<HTMLButtonElement>(`button[aria-label='Model for ${name}']`);
  if (!found) throw new Error(`no picker for ${name}`);
  return found;
};

const rowOf = (root: Element, name: string) => picker(root, name).closest("li") as HTMLElement;

const resetOf = (root: Element, name: string) => {
  const found = [...rowOf(root, name).querySelectorAll("button")].find(
    (each) => each.textContent === "Reset model",
  );
  if (!found) throw new Error(`no Reset for ${name}`);
  return found;
};

const thinking = (root: Element, name: string) =>
  rowOf(root, name).querySelector(`select[aria-label='Thinking for ${name}']`) as HTMLSelectElement;

const searchBox = () =>
  document.querySelector<HTMLInputElement>("input[aria-label='Search models']") as HTMLInputElement;

/** Opens the picker, searches for `query`, and presses Enter on the first match. */
async function choose(button: HTMLButtonElement, query: string) {
  await act(async () => button.click());
  await searchAndEnter(query);
}

async function searchAndEnter(query: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setValue?.call(searchBox(), query);
    searchBox().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    searchBox().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

const withModel = (name: string, model: string | undefined): RoleModelsResponse => ({
  roles: LIST.roles.map((role) => {
    if (role.name !== name) return role;
    const { model: _old, ...rest } = role;
    return model === undefined ? rest : { ...rest, model };
  }),
});

const config: TrustedModelServer = {
  name: "lab",
  endpoint: "https://lab.example/v1",
  profile: { streamingText: true, tools: true, contextWindow: 8192, maxOutput: 1024, cost: "free" },
};
const initial = { config, lastSuccess: { at: 1000, ids: ["alpha"] } };
const saved = withModel("scout", "lab/alpha");

function catalog() {
  let server = modelServerView(initial, 1000);
  let generation = 1;
  const update = (next: typeof server) => {
    generation++;
    server = next;
    return server;
  };
  const get = async (path: string) => {
    if (path === "agents/role-models") return saved;
    if (path === "agents/model-servers") return { generation, servers: [server] };
    if (path !== "agents/models") throw new Error(path);
    return {
      models: [
        ...MODELS.models,
        ...server.selectableIds.map((id) => ({ provider: "lab", id, thinkingLevels: ["off"] })),
      ],
    };
  };
  return { get, update };
}

describe("the Role models section", () => {
  it("refreshes stale choices on open, ignores a late initial list and saves only the explicit pick", async () => {
    const { get, update } = catalog();
    const late = Promise.withResolvers<unknown>();
    const mounted = await get("agents/models");
    let first = true;
    const { root, send } = await render(
      async (method) =>
        method === "POST"
          ? update(
              modelServerView({ config, lastSuccess: { at: 62000, ids: ["family/beta"] } }, 62000),
            )
          : withModel("scout", "lab/family/beta"),
      async (path) => {
        if (first && path === "agents/models") {
          first = false;
          return late.promise;
        }
        return get(path);
      },
    );
    expect(send).not.toHaveBeenCalled();
    update(modelServerView(initial, 61000));
    const trigger = picker(root, "scout");
    await act(async () => trigger.click());
    await act(async () => late.resolve(mounted));
    expect(send.mock.calls).toEqual([
      ["POST", "agents/model-servers/lab/refresh", { force: false }],
    ]);
    expect(trigger.textContent).toBe("lab/alpha");
    expect(document.body.textContent).toContain("lab/alpha is no longer listed");
    await searchAndEnter("lab/family/beta");
    expect(send).toHaveBeenLastCalledWith("PUT", "agents/role-models/scout", {
      model: "lab/family/beta",
    });
    expect(thinking(root, "scout").options).toHaveLength(2);
  });

  it("forces discovery, blocks failed history by keyboard, and clears it on a successful empty retry", async () => {
    const { get, update } = catalog();
    const responses = [
      modelServerView({ ...initial, failure: { at: 2000, reason: "timeout" } }, 2000),
      modelServerView({ config, lastSuccess: { at: 3000, ids: [] } }, 3000),
    ];
    const { root, send } = await render(async (method) => {
      if (method === "POST") {
        const next = responses.shift();
        if (!next) throw new Error("Unexpected refresh");
        return update(next);
      }
      return withModel("scout", "openai/gpt-x");
    }, get);
    const click = (label: string) =>
      act(async () => {
        const button = [...document.querySelectorAll("button")].find(
          (b) => b.textContent === label,
        );
        if (!button) throw new Error(label);
        button.click();
      });
    await act(async () => picker(root, "scout").click());
    expect(send).not.toHaveBeenCalled();
    await click("Refresh");
    await searchAndEnter("alpha");
    expect(document.body.textContent).toContain("timed out");
    expect(document.querySelector("button[aria-current=true]:disabled")?.textContent).toContain(
      "Last known",
    );
    expect(picker(root, "scout").textContent).toBe("lab/alpha");
    await searchAndEnter("gpt-x");
    await choose(picker(root, "scout"), "alpha");
    await click("Retry");
    expect(document.body.textContent).toContain("0 models · Updated");
    expect(document.body.textContent).not.toContain("Last known");
    expect(document.body.textContent).toContain("No models match");
    const force = ["POST", "agents/model-servers/lab/refresh", { force: true }];
    expect(send.mock.calls).toEqual([
      force,
      ["PUT", "agents/role-models/scout", { model: "openai/gpt-x" }],
      force,
    ]);
  });

  it("lists roles and subagents in their groups, with descriptions and default labels", async () => {
    const { root } = await render(async () => LIST);
    const group = (title: string) =>
      root.querySelector(`section[aria-label='${title}']`) as HTMLElement;
    const names = (section: HTMLElement) =>
      [...section.querySelectorAll("button[aria-label^='Model for ']")].map((each) =>
        each.getAttribute("aria-label"),
      );
    expect(names(group("pi-spore agents"))).toEqual([
      "Model for orchestrator",
      "Model for planner",
      "Model for coordinator",
    ]);
    expect(names(group("Subagents"))).toEqual(["Model for scout", "Model for reviewer"]);
    expect(group("pi-spore agents").textContent).toContain("pi-spore agents");
    expect(group("Subagents").textContent).toContain("Subagents");

    expect(rowOf(root, "scout").textContent).toContain("Looks around the code");
    expect(picker(root, "orchestrator").textContent).toBe("Claude A");
    expect(picker(root, "planner").textContent).toBe("Same as orchestrator");
    expect(thinking(root, "planner").selectedOptions[0]?.textContent).toBe("false (legacy)");
    expect(picker(root, "coordinator").textContent).toBe("Pi default");
    expect(thinking(root, "coordinator").value).toBe("off");
    expect(picker(root, "reviewer").textContent).toBe("Pi default");
    expect(resetOf(root, "orchestrator").disabled).toBe(false);
    expect(resetOf(root, "reviewer").disabled).toBe(true);
  });

  it("saves a picked model at once and shows the list the server answers", async () => {
    const { root, send } = await render(async () => withModel("scout", "openai/gpt-x"));
    await choose(picker(root, "scout"), "gpt-x");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("PUT", "agents/role-models/scout", {
      model: "openai/gpt-x",
    });
    expect(picker(root, "scout").textContent).toBe("openai/gpt-x");
    expect(resetOf(root, "scout").disabled).toBe(false);
  });

  it("saves thinking on a subagent and restores inheritance when clearing a role's thinking", async () => {
    const roles = structuredClone(LIST.roles);
    const { root, send } = await render(async (_method, path, body) => {
      const row = roles.find((role) => path.endsWith(`/${role.name}`));
      if (!row) throw new Error(path);
      const { thinking } = body as { thinking: string | null };
      if (thinking === null) delete row.thinking;
      else row.thinking = thinking;
      return { roles: [...roles] };
    });
    const chooseLevel = (name: string, value: string) =>
      act(async () => {
        const select = thinking(root, name);
        select.value = value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
    expect(rowOf(root, "scout").textContent).toContain("support unverified");
    await chooseLevel("scout", "max");
    expect(send).toHaveBeenCalledWith("PUT", "agents/role-models/scout", { thinking: "max" });
    expect(thinking(root, "scout").value).toBe("max");
    await chooseLevel("coordinator", "");
    expect(send).toHaveBeenLastCalledWith("PUT", "agents/role-models/coordinator", {
      thinking: null,
    });
    expect(picker(root, "coordinator").textContent).toBe("Same as orchestrator");
  });

  it("shows a saved level that the new model cannot use without offering it", async () => {
    const { root } = await render(async () => withModel("orchestrator", "openai/gpt-x"));
    await choose(picker(root, "orchestrator"), "gpt-x");
    const select = thinking(root, "orchestrator");
    expect(select.selectedOptions[0]?.textContent).toBe("high");
    expect(
      [...select.options].filter((option) => !option.disabled).map((option) => option.value),
    ).toEqual(["", "off"]);
    expect(rowOf(root, "orchestrator").textContent).toContain("not available for openai/gpt-x");
  });

  it("resets a role with unset", async () => {
    const { root, send } = await render(async () => withModel("orchestrator", undefined));
    await act(async () => resetOf(root, "orchestrator").click());
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("PUT", "agents/role-models/orchestrator", { unset: true });
    expect(picker(root, "orchestrator").textContent).toBe("Pi default");
  });

  it("wraps a long model id in the picker instead of cutting it off", async () => {
    const { root } = await render(async () => LIST);
    const button = picker(root, "orchestrator");
    expect(button.className).toContain("h-auto");
    expect(button.className).not.toMatch(/(^| )h-8( |$)/);
    expect(button.className).toContain("[&>span]:whitespace-normal");
    expect(button.className).toContain("[&>span]:[overflow-wrap:anywhere]");
  });

  it("sends one save at a time, so the last answer holds every change", async () => {
    const answers: ((body: RoleModelsResponse) => void)[] = [];
    const { root, send } = await render(
      () => new Promise((resolve) => answers.push(resolve as (body: RoleModelsResponse) => void)),
    );
    await choose(picker(root, "scout"), "gpt-x");
    await choose(picker(root, "reviewer"), "claude a");
    // The server may finish two writes in either order, so the second waits for the first answer.
    expect(send).toHaveBeenCalledTimes(1);
    expect(picker(root, "reviewer").disabled).toBe(true);
    expect(thinking(root, "reviewer").disabled).toBe(true);

    const scoutSaved = withModel("scout", "openai/gpt-x");
    await act(async () => answers[0]?.(scoutSaved));
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith("PUT", "agents/role-models/reviewer", {
      model: "anthropic/claude-a",
    });
    await act(async () =>
      answers[1]?.({
        roles: scoutSaved.roles.map((role) =>
          role.name === "reviewer" ? { ...role, model: "anthropic/claude-a" } : role,
        ),
      }),
    );
    expect(picker(root, "scout").textContent).toBe("openai/gpt-x");
    expect(picker(root, "reviewer").textContent).toBe("Claude A");
    expect(resetOf(root, "scout").disabled).toBe(false);
    expect(resetOf(root, "reviewer").disabled).toBe(false);
  });

  it("shows the server's message in the row when a save fails", async () => {
    const { root } = await render(async () => {
      throw new ApiRequestError(422, "unknown_model", "Unknown model openai/gpt-x");
    });
    await choose(picker(root, "scout"), "gpt-x");
    expect(rowOf(root, "scout").textContent).toContain("Unknown model openai/gpt-x");
    expect(rowOf(root, "reviewer").textContent).not.toContain("Unknown model");
  });
});
