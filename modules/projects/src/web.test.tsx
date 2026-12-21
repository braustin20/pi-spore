// @vitest-environment happy-dom
import { type ApiClient, ApiContext, ApiRequestError, type WebHost } from "@pi-spore/module-api";
import { routerSettingEntries } from "@pi-spore/router";
import type { SettingEntry, SettingSource, Workspace } from "@pi-spore/shared";
import { act, type ComponentType, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectsWeb, SettingsPageKey, type SettingsPageView } from "./web.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const workspace = (id: string, name: string): Workspace => ({
  id,
  projectId: "P1",
  name,
  slug: id,
  isolation: "new",
  planner: false,
  path: `/w/${id}`,
  state: "active",
  createdAt: 0,
  updatedAt: 0,
});

/** A settings entry as the API sends it, with the schema and default every entry carries. */
const entry = (
  key: string,
  value: unknown,
  source: SettingSource,
  schema: Record<string, unknown> = {},
): SettingEntry => ({ key, value, source, schema, default: value });

const maxLive = (value: number, source: SettingSource) =>
  entry("agents.maxLive", value, source, { type: "integer", minimum: 1 });

const MODELS = {
  models: [
    {
      provider: "anthropic",
      id: "claude-haiku",
      name: "Haiku",
      tier: "light",
      thinkingLevels: ["high"],
    },
    {
      provider: "relay",
      id: "nested/model",
      name: "Small",
      tier: "light",
      thinkingLevels: ["off", "low"],
    },
    { provider: "anthropic", id: "claude-opus", name: "Opus", tier: "top" },
    { provider: "anthropic", id: "claude-sonnet", name: "Sonnet", tier: "medium" },
    { provider: "openai", id: "gpt-luna", name: "Luna", tier: "light" },
  ],
};

const BUILT_IN_TIERS = {
  "anthropic/claude-opus": "top",
  "anthropic/claude-sonnet": "medium",
  "anthropic/claude-haiku": "light",
};

const view = (value: string) => ({
  settings: [entry("worktree.branch_prefix", value, "workspace")],
});

let container: HTMLElement;
let reactRoot: Root;
beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"));
  reactRoot = createRoot(container);
});
afterEach(() => {
  act(() => reactRoot.unmount());
  container.remove();
});

async function mount(api: ApiClient, page: ReactNode) {
  await act(async () => reactRoot.render(<ApiContext value={api}>{page}</ApiContext>));
  return container;
}

describe("the workspace settings panel", () => {
  it("ignores a slow answer for a workspace that is no longer picked", async () => {
    let page: ComponentType | undefined;
    projectsWeb.setup({
      provide: () => {},
      addPage: (added: { path: string; component: ComponentType }) => {
        if (added.path === "/settings") page = added.component;
      },
    } as unknown as WebHost);
    if (!page) throw new Error("the projects module did not add the settings page");
    const Page = page;
    const answers = new Map<string, (body: unknown) => void>();
    const api = {
      get: (path: string) => {
        if (path === "projects/settings") return Promise.resolve({ settings: [] });
        if (path === "workspaces?state=active") {
          return Promise.resolve({ workspaces: [workspace("W1", "One"), workspace("W2", "Two")] });
        }
        return new Promise((resolve) => answers.set(path, resolve));
      },
    } as unknown as ApiClient;
    const root = await mount(api, <Page />);
    const select = root.querySelector("select[aria-label='Workspace']") as HTMLSelectElement;
    const pick = async (id: string) => {
      await act(async () => {
        select.value = id;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
    };
    await pick("W1");
    await pick("W2");
    await act(async () => answers.get("workspaces/W2/settings")?.(view("two-")));
    await act(async () => answers.get("workspaces/W1/settings")?.(view("one-")));
    expect(root.textContent).toContain("two-");
    expect(root.textContent).not.toContain("one-");

    await pick("");
    expect(root.textContent).not.toContain("two-");
  });
});

function pageAt(path: string): ComponentType<{ params: Record<string, string> }> {
  let page: ComponentType<{ params: Record<string, string> }> | undefined;
  projectsWeb.setup({
    provide: () => {},
    addPage: (added: {
      path: string;
      component: ComponentType<{ params: Record<string, string> }>;
    }) => {
      if (added.path === path) page = added.component;
    },
  } as unknown as WebHost);
  if (!page) throw new Error(`the projects module did not add ${path}`);
  return page;
}

async function render(
  path: string,
  params: Record<string, string>,
  get: (path: string) => unknown,
  send: (method: string, path: string, body: unknown) => Promise<unknown>,
  servers: unknown[] = [],
) {
  const Page = pageAt(path);
  const api = {
    get: (asked: string) =>
      Promise.resolve(asked === "agents/model-servers" ? { generation: 0, servers } : get(asked)),
    send,
  } as unknown as ApiClient;
  return mount(api, <Page params={params} />);
}

function rowOf(root: HTMLElement, text: string): HTMLElement {
  const row = [...root.querySelectorAll("tr")].find((tr) => tr.textContent?.includes(text));
  if (!row) throw new Error(`no row with ${text}`);
  return row;
}

async function click(within: HTMLElement, label: string) {
  const button = [...within.querySelectorAll("button")].find((b) => b.textContent === label);
  if (!button) throw new Error(`no button ${label}`);
  await act(async () => button.click());
}

async function type(within: HTMLElement, text: string) {
  const field = within.querySelector("input, textarea") as HTMLInputElement | HTMLTextAreaElement;
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto.prototype, "value")?.set?.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function control(within: HTMLElement, label: string): HTMLElement {
  const found = within.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (!found) throw new Error(`no control ${label}`);
  return found;
}

const press = (within: HTMLElement, label: string) =>
  act(async () => control(within, label).click());

async function fill(within: HTMLElement, label: string, text: string) {
  const field = control(within, label);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** The router's real entries, with no settings file, so each has its built-in value. */
async function routerEntry(key: string): Promise<SettingEntry> {
  const found = (await routerSettingEntries("/nonexistent-pi-spore-home")).find(
    (candidate) => candidate.key === key,
  );
  if (!found) throw new Error(`no router setting ${key}`);
  return found;
}

/** The real tier list schema, with a small built-in list. */
async function tiersEntry(value: Record<string, string>, source: SettingSource) {
  return { ...(await routerEntry("tiers")), value, source, default: BUILT_IN_TIERS };
}

/** The line of one model in the tier list. */
function tierRow(within: HTMLElement, model: string): HTMLElement {
  const code = [...within.querySelectorAll("code")].find((each) => each.textContent === model);
  if (!code?.parentElement) throw new Error(`no tier row for ${model}`);
  return code.parentElement;
}

async function chooseText(within: HTMLElement, label: string, text: string) {
  const field = control(within, label) as HTMLSelectElement;
  const option = [...field.options].find((each) => each.textContent === text);
  if (!option) throw new Error(`no option ${text} in ${label}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(
      field,
      option.value,
    );
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function choose(within: HTMLElement, value: string) {
  const field = within.querySelector("select") as HTMLSelectElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("the global settings panel", () => {
  const start = (entries: SettingEntry[]) => {
    const state = { entries };
    const get = (path: string) =>
      path === "projects/settings"
        ? { settings: state.entries }
        : path === "agents/models"
          ? MODELS
          : { workspaces: [] };
    return { state, get };
  };

  it("shows each row's title and key, with its description on the help button", async () => {
    const { get } = start([
      entry("worktree.branch_prefix", "spore", "default", {
        type: "string",
        title: "Branch prefix",
        description: "Start of each branch name.",
      }),
      entry("agents.maxLive", 8, "default", { type: "integer" }),
    ]);
    const root = await render("/settings", {}, get, vi.fn());
    const helpOn = async (row: HTMLElement) => {
      const button = row.querySelector<HTMLButtonElement>("th button");
      if (!button) throw new Error("no help button");
      await act(async () => button.focus());
      const id = button.getAttribute("aria-describedby");
      return id ? document.getElementById(id)?.textContent : undefined;
    };

    const prefix = rowOf(root, "worktree.branch_prefix");
    expect(prefix.querySelector("th")?.textContent).toBe("Branch prefixworktree.branch_prefix");
    expect(prefix.querySelector("th button")?.getAttribute("aria-label")).toBe(
      "Help: Branch prefix",
    );
    expect(await helpOn(prefix)).toBe("Start of each branch name.");
    expect(await helpOn(rowOf(root, "agents.maxLive"))).toBe("No description yet");
  });

  it("shows a string list as chips and a list of objects as titled fields", async () => {
    const target = {
      type: "object",
      required: ["model", "thinking", "budget"],
      properties: {
        model: { type: "string", title: "Model" },
        thinking: {
          title: "Thinking level",
          anyOf: [
            { const: "off", title: "Off" },
            { const: "high", title: "High" },
          ],
        },
        budget: { type: "number", minimum: 0, maximum: 1, title: "Context budget" },
      },
    };
    const { get } = start([
      entry("server.allowedLogins", ["me@example.com", "me@example.com "], "global", {
        type: "array",
        items: { type: "string" },
      }),
      entry(
        "router.localTargets",
        [{ model: "local/qwen", thinking: "high", budget: 0.5 }],
        "global",
        { type: "array", title: "Local targets", items: target },
      ),
    ]);
    const root = await render("/settings", {}, get, vi.fn());

    const chips = [...rowOf(root, "server.allowedLogins").querySelectorAll("td span span")];
    // A trailing space would lock the login out, so it must show.
    expect(chips.map((chip) => chip.textContent)).toEqual(["me@example.com", '"me@example.com "']);
    const targets = rowOf(root, "router.localTargets").querySelector("td")?.textContent ?? "";
    for (const shown of ["Model", "local/qwen", "Thinking level", "High", "0.5 (50%)"]) {
      expect(targets).toContain(shown);
    }
    expect(rowOf(root, "router.localTargets").textContent).not.toContain("{");
  });

  it("saves a number from a number field, loads again, and says to restart", async () => {
    const { state, get } = start([maxLive(8, "default")]);
    const send = vi.fn(async () => {
      state.entries = [maxLive(4, "global")];
      return { setting: state.entries[0] };
    });
    const root = await render("/settings", {}, get, send);
    await click(rowOf(root, "agents.maxLive"), "Edit");
    const field = rowOf(root, "agents.maxLive").querySelector("input") as HTMLInputElement;
    expect(field.type).toBe("number");
    expect(field.min).toBe("1");
    await type(rowOf(root, "agents.maxLive"), "4");
    await click(rowOf(root, "agents.maxLive"), "Save");
    expect(send).toHaveBeenCalledWith("PUT", "projects/settings", {
      key: "agents.maxLive",
      value: 4,
    });
    const row = rowOf(root, "agents.maxLive");
    expect(row.textContent).toContain("4");
    expect(row.textContent).not.toContain("8");
    expect(row.textContent).toContain("global");
    expect(row.textContent).toContain("Saved. Restart pi-spore to apply.");
  });

  it("shows the server's message and keeps the old value when a save fails", async () => {
    const { get } = start([maxLive(8, "default")]);
    const send = vi.fn(async () => {
      throw new ApiRequestError(422, "bad_settings", "agents.maxLive must be >= 1");
    });
    const root = await render("/settings", {}, get, send);
    await click(rowOf(root, "agents.maxLive"), "Edit");
    await type(rowOf(root, "agents.maxLive"), "0");
    await click(rowOf(root, "agents.maxLive"), "Save");
    const row = rowOf(root, "agents.maxLive");
    expect(row.textContent).toContain("agents.maxLive must be >= 1");
    expect(row.querySelector("td")?.textContent).toMatch(/^8/);
    expect(row.textContent).toContain("default");
    expect(row.textContent).not.toContain("Restart pi-spore to apply");
    expect((row.querySelector("input") as HTMLInputElement).value).toBe("0");
    await type(row, "3");
    expect((row.querySelector("input") as HTMLInputElement).value).toBe("3");
  });

  it("keeps the row busy until the new value has loaded", async () => {
    let started = false;
    const loads: ((body: unknown) => void)[] = [];
    const get = (path: string) => {
      if (path !== "projects/settings") return { workspaces: [] };
      if (!started) {
        started = true;
        return { settings: [maxLive(8, "default")] };
      }
      return new Promise((resolve) => loads.push(resolve));
    };
    const send = vi.fn(async () => ({}));
    const root = await render("/settings", {}, get, send);
    await click(rowOf(root, "agents.maxLive"), "Edit");
    await type(rowOf(root, "agents.maxLive"), "4");
    await click(rowOf(root, "agents.maxLive"), "Save");
    expect(send).toHaveBeenCalledTimes(1);
    const buttons = () =>
      [...rowOf(root, "agents.maxLive").querySelectorAll<HTMLButtonElement>("td button")].map(
        (b) => [b.textContent, b.disabled],
      );
    expect(buttons()).toEqual([
      ["Save", true],
      ["Cancel", true],
      ["Edit as JSON", true],
    ]);
    await act(async () => loads[0]?.({ settings: [maxLive(4, "global")] }));
    expect(buttons()).toEqual([
      ["Edit", false],
      ["Reset", false],
    ]);
    expect(rowOf(root, "agents.maxLive").textContent).toContain("4");
  });

  it("keeps the draft and blocks stale edits when the load after a save fails", async () => {
    let started = false;
    const loads: { resolve: (body: unknown) => void; reject: (error: Error) => void }[] = [];
    const get = (path: string) => {
      if (path !== "projects/settings") return { workspaces: [] };
      if (!started) {
        started = true;
        return { settings: [maxLive(8, "default")] };
      }
      return new Promise((resolve, reject) => loads.push({ resolve, reject }));
    };
    const send = vi.fn(async () => ({}));
    const root = await render("/settings", {}, get, send);
    const row = () => rowOf(root, "agents.maxLive");
    const buttons = () =>
      [...row().querySelectorAll<HTMLButtonElement>("td button")].map((b) => [
        b.textContent,
        b.disabled,
      ]);
    await click(row(), "Edit");
    await type(row(), "4");
    await click(row(), "Save");
    await act(async () => loads[0]?.reject(new Error("server is down")));
    expect(row().textContent).toContain("server is down");
    expect((row().querySelector("input") as HTMLInputElement).value).toBe("4");
    expect(buttons()).toEqual([
      ["Save", false],
      ["Cancel", false],
      ["Edit as JSON", false],
    ]);
    await click(row(), "Cancel");
    expect(buttons()).toEqual([
      ["Edit", true],
      ["Reset", true],
    ]);
  });

  it("shows the newest load when two loads end out of order", async () => {
    const entries = (days: number, keep: number) => ({
      settings: [entry("retention.days", days, "global"), maxLive(keep, "global")],
    });
    let started = false;
    const loads: ((body: unknown) => void)[] = [];
    const get = (path: string) => {
      if (path !== "projects/settings") return { workspaces: [] };
      if (!started) {
        started = true;
        return entries(5, 8);
      }
      return new Promise((resolve) => loads.push(resolve));
    };
    const send = vi.fn(async () => ({}));
    const root = await render("/settings", {}, get, send);
    await click(rowOf(root, "retention.days"), "Reset");
    await click(rowOf(root, "agents.maxLive"), "Reset");
    expect(loads).toHaveLength(2);
    await act(async () => loads[1]?.(entries(30, 2)));
    await act(async () => loads[0]?.(entries(30, 8)));
    expect(rowOf(root, "retention.days").textContent).toContain("30");
    expect(rowOf(root, "agents.maxLive").textContent).toContain("2");
    expect(rowOf(root, "agents.maxLive").textContent).not.toContain("8");
  });

  it("wraps a long one-line value inside its cell", async () => {
    const long = Array.from({ length: 40 }, (_, i) => `model-${i}`).join("/");
    const { get } = start([entry("router.classifier", long, "global")]);
    const root = await render("/settings", {}, get, vi.fn());
    const value = [...rowOf(root, "router.classifier").querySelectorAll("td code")].find(
      (code) => code.textContent === long,
    );
    expect(value?.className).toContain("[overflow-wrap:anywhere]");
  });

  it("stacks the row into a block below md", async () => {
    const { get } = start([entry("retention.days", 5, "global")]);
    const root = await render("/settings", {}, get, vi.fn());
    // Below 768 px the row is a stacked block, so every cell takes the full width.
    const tokens = (element: Element) => (element.getAttribute("class") ?? "").split(" ");
    const row = rowOf(root, "retention.days");
    expect(tokens(row)).toContain("max-md:flex");
    expect(tokens(row)).toContain("max-md:flex-wrap");
    const key = row.querySelector("th") as HTMLElement;
    expect(tokens(key)).toContain("md:w-72");
    expect(tokens(key)).toContain("max-md:w-full");
    expect(tokens(key)).not.toContain("w-72");
    const cells = [...row.querySelectorAll("td")];
    expect(cells.some((cell) => tokens(cell).includes("md:w-32"))).toBe(true);
    expect(cells.some((cell) => tokens(cell).includes("md:w-40"))).toBe(true);
    for (const cell of cells) expect(tokens(cell)).toContain("max-md:block");
  });

  it("edits a boolean with a true or false choice instead of a text field", async () => {
    const { get } = start([
      entry("workspaces.archiveOnMerge", false, "default", { type: "boolean" }),
    ]);
    const root = await render("/settings", {}, get, vi.fn());
    const row = rowOf(root, "workspaces.archiveOnMerge");
    expect(row.querySelector("select")).toBeNull();
    await click(row, "Edit");
    const choice = row.querySelector(
      "select[aria-label='workspaces.archiveOnMerge']",
    ) as HTMLSelectElement;
    expect([...choice.options].map((option) => option.value)).toEqual(["true", "false"]);
    expect(choice.value).toBe("false");
    // A text field would let someone type `yes`, which the server rejects.
    expect(row.querySelector("input")).toBeNull();
    expect(row.querySelector("textarea")).toBeNull();
  });

  it("saves a boolean choice as a JSON boolean", async () => {
    const { state, get } = start([
      entry("workspaces.archiveOnMerge", false, "default", { type: "boolean" }),
    ]);
    const send = vi.fn(async () => {
      state.entries = [entry("workspaces.archiveOnMerge", true, "global")];
      return { setting: state.entries[0] };
    });
    const root = await render("/settings", {}, get, send);
    const row = () => rowOf(root, "workspaces.archiveOnMerge");
    await click(row(), "Edit");
    await choose(row(), "true");
    await click(row(), "Save");
    expect(send).toHaveBeenCalledWith("PUT", "projects/settings", {
      key: "workspaces.archiveOnMerge",
      value: true,
    });
    expect(row().textContent).toContain("On");
    expect(row().textContent).toContain("global");
    expect(row().textContent).not.toContain("Restart pi-spore to apply");
  });

  it("saves the literal of the picked choice, and switches to JSON and back", async () => {
    const thinking = {
      title: "Thinking level",
      anyOf: [
        { const: "off", title: "Off" },
        { const: "high", title: "High" },
        { const: "xhigh", title: "Extra high" },
      ],
    };
    const { get } = start([entry("router.thinking", "high", "global", thinking)]);
    const send = vi.fn(async () => ({}));
    const root = await render("/settings", {}, get, send);
    const row = () => rowOf(root, "router.thinking");
    await click(row(), "Edit");
    await click(row(), "Edit as JSON");
    expect(row().querySelector("textarea")?.value).toBe('"high"');
    await click(row(), "Use the form");
    const select = row().querySelector("select") as HTMLSelectElement;
    const extra = [...select.options].find((option) => option.textContent === "Extra high");
    await choose(row(), extra?.value ?? "");
    await click(row(), "Save");
    expect(send).toHaveBeenCalledWith("PUT", "projects/settings", {
      key: "router.thinking",
      value: "xhigh",
    });
  });

  const modelSetting = () =>
    entry("fake.model", "anthropic/claude-haiku", "global", { type: "string", format: "model" });

  it("saves the provider/id of a model picked from the list", async () => {
    const { get } = start([modelSetting()]);
    const send = vi.fn(async () => ({}));
    const root = await render("/settings", {}, get, send);
    const row = () => rowOf(root, "fake.model");
    await click(row(), "Edit");
    const picker = row().querySelector("button[aria-label='fake.model']") as HTMLElement;
    expect(picker.textContent).toBe("Haiku");
    await act(async () => picker.click());
    await click(document.body, "Opusanthropic");
    await click(row(), "Save");
    expect(send).toHaveBeenCalledWith("PUT", "projects/settings", {
      key: "fake.model",
      value: "anthropic/claude-opus",
    });
  });

  it("rejects a typed last-known id but saves an unlisted manual model with a warning", async () => {
    const { get } = start([modelSetting()]);
    const send = vi.fn(async () => ({}));
    const root = await render("/settings", {}, get, send, [
      {
        config: {
          name: "lab",
          endpoint: "https://lab.example/v1",
          profile: {
            streamingText: true,
            tools: true,
            contextWindow: 8192,
            maxOutput: 1024,
            cost: "free",
          },
        },
        lastSuccess: { at: 1000, ids: ["alpha"] },
        failure: { at: 2000, reason: "network" },
        stale: false,
        selectableIds: [],
      },
    ]);
    const row = () => rowOf(root, "fake.model");
    await click(row(), "Edit");
    await click(row(), "Custom…");
    expect(row().textContent).not.toContain("Pi does not list");
    await type(row(), "lab/alpha");
    await click(row(), "Save");
    expect(send).not.toHaveBeenCalled();
    expect(row().textContent).toContain("lab/alpha is unavailable");
    await type(row(), "local/unknown-1");
    expect(row().textContent).toContain("Pi does not list this model, so Pi cannot run it.");
    await click(row(), "Save");
    expect(send).toHaveBeenCalledWith("PUT", "projects/settings", {
      key: "fake.model",
      value: "local/unknown-1",
    });
  });

  it("edits a model as text and claims nothing about it when the model list fails", async () => {
    const { get } = start([modelSetting(), await routerEntry("router.localTargets")]);
    const failing = (path: string) =>
      path === "agents/models" ? Promise.reject(new Error("Pi is down")) : get(path);
    const send = vi.fn(async () => ({}));
    const root = await render("/settings", {}, failing, send);
    expect(root.textContent).toContain("Could not load the model list: Pi is down");
    const targets = rowOf(root, "router.localTargets");
    await click(targets, "Reset");
    await click(targets, "Edit");
    await click(targets, "Save");
    expect(send).not.toHaveBeenCalled();
    await click(targets, "Edit as JSON");
    await click(targets, "Save");
    expect(send).not.toHaveBeenCalled();
    const row = () => rowOf(root, "fake.model");
    await click(row(), "Edit");
    expect(row().querySelector("input")?.value).toBe("anthropic/claude-haiku");
    expect(row().textContent).not.toContain("Pick from list");
    expect(row().textContent).not.toContain("Pi does not list");
  });

  it("edits a list as pretty JSON and keeps the editor open on a refusal", async () => {
    const targets = [{ model: "local/qwen", thinking: "high" }];
    const { get } = start([
      entry("router.localTargets", targets, "global", { type: "array", items: { type: "object" } }),
    ]);
    const send = vi.fn(async () => {
      throw new ApiRequestError(422, "bad_settings", "router.localTargets/0/thinking is wrong");
    });
    const root = await render("/settings", {}, get, send);
    const row = () => rowOf(root, "router.localTargets");
    await click(row(), "Edit");
    expect(row().querySelector("textarea")?.value).toBe(JSON.stringify(targets, null, 2));
    await type(row(), "[");
    await click(row(), "Save");
    expect(send).not.toHaveBeenCalled();
    expect(row().querySelector("[role=alert]")).not.toBeNull();
    // JSON.stringify would send Infinity as null.
    await type(row(), "[1e999]");
    await click(row(), "Save");
    expect(send).not.toHaveBeenCalled();
    expect(row().textContent).toContain("A number in the JSON is too large.");
    await type(row(), '[{"model":"local/qwen"}]');
    await click(row(), "Save");
    expect(send).toHaveBeenCalledWith("PUT", "projects/settings", {
      key: "router.localTargets",
      value: [{ model: "local/qwen" }],
    });
    expect(row().textContent).toContain("router.localTargets/0/thinking is wrong");
    expect(row().querySelector("textarea")?.value).toBe('[{"model":"local/qwen"}]');
  });

  it("resets a key and shows the value and source from the next load", async () => {
    const { state, get } = start([entry("retention.days", 5, "global")]);
    const send = vi.fn(async () => {
      state.entries = [entry("retention.days", 30, "default")];
      return { setting: state.entries[0] };
    });
    const root = await render("/settings", {}, get, send);
    await click(rowOf(root, "retention.days"), "Reset");
    expect(send).toHaveBeenCalledWith("PUT", "projects/settings", {
      key: "retention.days",
      unset: true,
    });
    const row = rowOf(root, "retention.days");
    expect(row.textContent).toContain("30");
    expect(row.textContent).toContain("default");
    expect(row.textContent).not.toContain("Restart pi-spore to apply");
  });

  it("shows a list's chips only while the row does not edit them", async () => {
    const { get } = start([
      entry("worktree.copy", [".env", "Library"], "global", {
        type: "array",
        items: { type: "string" },
      }),
    ]);
    const root = await render("/settings", {}, get, vi.fn());
    const row = () => rowOf(root, "worktree.copy");
    const chips = () => [...row().querySelectorAll("td span span")].map((chip) => chip.textContent);
    expect(chips()).toEqual([".env", "Library"]);

    await click(row(), "Edit");
    expect(chips()).toEqual([]);
    expect((control(row(), "item 1") as HTMLInputElement).value).toBe(".env");
    expect((control(row(), "item 2") as HTMLInputElement).value).toBe("Library");

    await click(row(), "Cancel");
    expect(chips()).toEqual([".env", "Library"]);
  });

  it("edits a string list row by row", async () => {
    const { get } = start([
      entry("worktree.copy", [".env", "Library"], "global", {
        type: "array",
        items: { type: "string", minLength: 1 },
      }),
    ]);
    const send = vi.fn(async () => ({}));
    const root = await render("/settings", {}, get, send);
    const row = () => rowOf(root, "worktree.copy");
    await click(row(), "Edit");
    await press(row(), "Add item");
    expect(document.activeElement).toBe(control(row(), "item 3"));
    expect((control(row(), "item 3") as HTMLInputElement).value).toBe("");
    await fill(row(), "item 3", "Temp");
    await press(row(), "Remove item 1");
    await click(row(), "Save");
    expect(send).toHaveBeenCalledWith("PUT", "projects/settings", {
      key: "worktree.copy",
      value: ["Library", "Temp"],
    });
  });

  it("keeps stale router thinking visible until a supported level is picked for each rung", async () => {
    const key = "router.ladders";
    const stale = { model: "relay/nested/model", thinking: "high" };
    const other = { model: "anthropic/claude-haiku", thinking: "high" };
    const value = [{ plan: "mine", rungs: [stale, other, other] }];
    const { get } = start([{ ...(await routerEntry(key)), value, source: "global" }]);
    const send = vi.fn(async () => ({}));
    const root = await render("/settings", {}, get, send);
    const row = rowOf(root, key);
    const warning = "relay/nested/model does not support high";
    expect(row.textContent).toContain(warning);
    await click(row, "Edit");
    expect(row.textContent).toContain(warning);
    await chooseText(row, "Thinking level of item 1 of Rungs of item 1", "Off");
    expect(row.textContent).not.toContain(warning);
    await press(row, "Model of item 2 of Rungs of item 1");
    await click(document.body, "Smallrelay");
    expect(row.textContent).toContain(warning);
    const label = "Thinking level of item 2 of Rungs of item 1";
    const select = control(row, label) as HTMLSelectElement;
    expect(select.selectedOptions[0]?.disabled).toBe(true);
    expect(select.selectedOptions[0]?.textContent).toContain("High");
    expect([...select.options].filter((o) => !o.disabled).map((o) => o.textContent)).toEqual([
      "Off",
      "Low",
    ]);
    await click(row, "Save");
    expect(send).not.toHaveBeenCalled();
    await chooseText(row, label, "Low");
    await click(row, "Save");
    expect(send).toHaveBeenCalledWith("PUT", "projects/settings", {
      key,
      value: [
        {
          plan: "mine",
          rungs: [{ ...stale, thinking: "off" }, { ...stale, thinking: "low" }, other],
        },
      ],
    });
  });

  it("edits, clears, and moves the objects of a list", async () => {
    const first = {
      model: "local/a",
      thinking: "high",
      contextWindow: 1000,
      budget: 0.5,
      concurrency: 1,
      healthUrl: "http://127.0.0.1:8080/health",
    };
    const second = {
      model: "local/b",
      thinking: "off",
      contextWindow: 2000,
      budget: 0.25,
      concurrency: 2,
    };
    const targets = await routerEntry("router.localTargets");
    const { get } = start([{ ...targets, value: [first, second], source: "global" }]);
    const send = vi.fn(async () => ({}));
    const root = await render("/settings", {}, get, send);
    const row = () => rowOf(root, "router.localTargets");
    expect(row().textContent).toContain("Thinking support unverified");
    await click(row(), "Edit");
    expect(row().textContent).toContain("Thinking support unverified");
    await chooseText(row(), "Thinking level of item 1", "Extra high");
    await fill(row(), "Concurrent sessions of item 1", "3");
    await press(row(), "Clear Health URL of item 1");
    expect(control(row(), "Set Health URL of item 1").textContent).toBe("Set");
    await press(row(), "Move up item 2");
    await click(row(), "Save");
    const { healthUrl: _, ...cleared } = first;
    expect(send).toHaveBeenCalledWith("PUT", "projects/settings", {
      key: "router.localTargets",
      value: [second, { ...cleared, concurrency: 3, thinking: "xhigh" }],
    });
  });

  it("adds a record entry and refuses two entries with one name", async () => {
    const plans = await routerEntry("router.plans");
    const { get } = start([plans]);
    const send = vi.fn(async () => ({}));
    const root = await render("/settings", {}, get, send);
    const row = () => rowOf(root, "router.plans");
    await click(row(), "Edit");
    await press(row(), "Add entry");
    await fill(row(), "Name of entry 5", "openrouter");
    await fill(row(), "Value of entry 5", "openrouter");
    await click(row(), "Save");
    expect(send).toHaveBeenCalledWith("PUT", "projects/settings", {
      key: "router.plans",
      value: { ...(plans.value as object), openrouter: "openrouter" },
    });

    await click(row(), "Edit");
    await fill(row(), "Name of entry 1", "openai");
    // The renamed row keeps its place instead of moving to its sorted one.
    expect((control(row(), "Name of entry 1") as HTMLInputElement).value).toBe("openai");
    await click(row(), "Save");
    expect(row().textContent).toContain("Each name must be different");
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("the tiers setting", () => {
  const start = (entries: SettingEntry[]) => {
    const state = { entries };
    const get = (path: string) =>
      path === "projects/settings"
        ? { settings: state.entries }
        : path === "agents/models"
          ? MODELS
          : { workspaces: [] };
    return { state, get };
  };

  it("groups models strongest first and marks their origin and the unlisted one", async () => {
    const { get } = start([
      await tiersEntry(
        {
          "anthropic/claude-haiku": "light",
          "anthropic/claude-opus": "top",
          "anthropic/claude-sonnet": "heavy",
          "local/qwen": "local",
        },
        "global",
      ),
    ]);
    const root = await render("/settings", {}, get, vi.fn());
    const row = rowOf(root, "Model tiers");
    const text = row.textContent ?? "";
    const groups = [...row.querySelectorAll("section")].map((group) => [
      group.querySelector("h4")?.textContent,
      ...[...group.querySelectorAll("code")].map((code) => code.textContent),
    ]);
    expect(groups).toEqual([
      ["Top", "anthropic/claude-opus"],
      ["Heavy", "anthropic/claude-sonnet"],
      ["Light", "anthropic/claude-haiku"],
      ["Local", "local/qwen"],
    ]);
    const chips = (model: string) =>
      [...tierRow(row, model).querySelectorAll("span span")].map((chip) => chip.textContent);
    expect(chips("anthropic/claude-opus")).toEqual(["built-in"]);
    expect(chips("anthropic/claude-sonnet")).toEqual(["changed"]);
    expect(chips("local/qwen")).toEqual(["yours", "not available"]);
    expect(text).not.toContain("Removed built-ins");
  });

  it("removes a built-in, freezes the editor while saving, then restores it", async () => {
    const { state, get } = start([await tiersEntry(BUILT_IN_TIERS, "default")]);
    let finish = async () => {};
    const send = vi.fn(
      (_method: string, _path: string, body: unknown) =>
        new Promise((resolve) => {
          finish = async () => {
            const { value } = body as { value: Record<string, string> };
            state.entries = [await tiersEntry(value, "global")];
            resolve({});
          };
        }),
    );
    const root = await render("/settings", {}, get, send);
    const row = () => rowOf(root, "Model tiers");
    await click(row(), "Edit");
    await press(row(), "Remove anthropic/claude-haiku");
    await press(row(), "Model to add");
    await click(row(), "Save");
    // A change during the save would miss the request and be lost when the editor closes.
    const restore = control(row(), "Restore anthropic/claude-haiku");
    expect(restore.closest("fieldset")?.disabled).toBe(true);
    await click(document.body, "Lunaopenai");
    expect(control(row(), "Model to add").textContent).toBe("Pick a model");
    await act(finish);
    const { "anthropic/claude-haiku": _, ...withoutHaiku } = BUILT_IN_TIERS;
    expect(send).toHaveBeenLastCalledWith("PUT", "projects/settings", {
      key: "tiers",
      value: withoutHaiku,
    });
    expect(row().textContent).toContain("Removed built-ins: anthropic/claude-haiku");

    await click(row(), "Edit");
    await press(row(), "Restore anthropic/claude-haiku");
    await click(row(), "Save");
    await act(finish);
    expect(send).toHaveBeenLastCalledWith("PUT", "projects/settings", {
      key: "tiers",
      value: BUILT_IN_TIERS,
    });
  });

  it("adds a model from the picker and moves another, keeping an unlisted model", async () => {
    const mine = { ...BUILT_IN_TIERS, "local/qwen": "local" };
    const { get } = start([await tiersEntry(mine, "global")]);
    const send = vi.fn(async () => ({}));
    const root = await render("/settings", {}, get, send);
    const row = () => rowOf(root, "Model tiers");
    const add = () =>
      [...row().querySelectorAll("button")].find((b) => b.textContent === "Add") as HTMLElement;
    await click(row(), "Edit");
    expect(add()).toHaveProperty("disabled", true);

    // A form would read a list as an empty tier list, and Save would then remove every built-in.
    await click(row(), "Edit as JSON");
    await type(row(), '[["local/qwen", "local"]]');
    await click(row(), "Use the form");
    expect(row().textContent).toContain("The form needs a JSON object here");
    await type(row(), JSON.stringify(mine));
    await click(row(), "Use the form");

    await click(row(), "Custom…");
    await fill(row(), "Model to add", "local /qwen");
    expect(row().textContent).toContain("Write it as provider/id");
    expect(add()).toHaveProperty("disabled", true);
    await click(row(), "Pick from list");

    await press(row(), "Model to add");
    await click(document.body, "Opusanthropic");
    expect(row().textContent).toContain("Already in the list");
    expect(add()).toHaveProperty("disabled", true);

    await press(row(), "Model to add");
    await click(document.body, "Lunaopenai");
    await chooseText(row(), "Tier of the model to add", "Heavy");
    await click(row(), "Save");
    expect(row().textContent).toContain("Add openai/gpt-luna, or clear it");
    expect(send).not.toHaveBeenCalled();
    await act(async () => add().click());
    await chooseText(row(), "Tier of anthropic/claude-sonnet", "Top");
    await click(row(), "Save");
    expect(send).toHaveBeenCalledWith("PUT", "projects/settings", {
      key: "tiers",
      value: { ...mine, "anthropic/claude-sonnet": "top", "openai/gpt-luna": "heavy" },
    });
  });
});

describe("the project settings panel", () => {
  const project = {
    id: "P1",
    name: "Game",
    slug: "game",
    path: "/p",
    vcs: "git",
    traits: [],
    createdAt: 0,
  };

  it("links to projects from Settings without loading the list until opened", async () => {
    const responses: Record<string, unknown> = {
      "projects/settings": { settings: [] },
      "agents/models": MODELS,
      "workspaces?state=active": { workspaces: [] },
      projects: { projects: [project] },
      "projects/P1": { project },
      "projects/P1/config": { warnings: [], settings: [] },
    };
    const get = vi.fn((path: string) => responses[path]);
    const settings = await render("/settings", {}, get, vi.fn());
    expect(settings.querySelector('a[href="#/settings/projects"]')?.textContent).toBe("Projects");
    expect(get).not.toHaveBeenCalledWith("projects");

    const list = await render("/settings/projects", {}, get, vi.fn());
    expect(list.querySelector('a[href="#/settings"]')?.textContent).toBe("Settings");
    expect(list.querySelector('a[href="#/settings/projects/P1"]')?.textContent).toBe("Game");

    const detail = await render("/settings/projects/:id", { id: "P1" }, get, vi.fn());
    expect(detail.querySelector("h1")?.textContent).toBe("Game");
    expect(detail.querySelector('a[href="#/settings"]')?.textContent).toBe("Settings");
    expect(detail.querySelector('a[href="#/settings/projects"]')?.textContent).toBe("Projects");
  });

  it("saves to the project's local file and needs no restart", async () => {
    const prefixSchema = { type: "string", title: "Branch prefix" };
    let settings = [
      entry("worktree.copy", ["Library"], "detected", { type: "array", title: "Files to copy" }),
      entry("worktree.branch_prefix", "spore", "default", prefixSchema),
    ];
    const get = (path: string) =>
      path === "projects/P1" ? { project } : { warnings: [], settings };
    const send = vi.fn(async () => {
      settings = [
        settings[0] as SettingEntry,
        entry("worktree.branch_prefix", "me", "local override", prefixSchema),
      ];
      return {};
    });
    const root = await render("/settings/projects/:id", { id: "P1" }, get, send);
    await click(rowOf(root, "Branch prefix"), "Edit");
    await type(rowOf(root, "Branch prefix"), "me");
    await click(rowOf(root, "Branch prefix"), "Save");
    expect(send).toHaveBeenCalledWith("PUT", "projects/P1/settings", {
      key: "worktree.branch_prefix",
      value: "me",
    });
    const row = rowOf(root, "Branch prefix");
    expect(row.textContent).toContain("me");
    expect(row.textContent).toContain("local override");
    expect(row.textContent).not.toContain("Restart pi-spore to apply");
  });
});

describe("the settings page slot", () => {
  it("renders a section another module adds, between the global and workspace panels", async () => {
    let view: SettingsPageView | undefined;
    let Page: ComponentType | undefined;
    projectsWeb.setup({
      provide: (key: unknown, impl: SettingsPageView) => {
        if (key === SettingsPageKey) view = impl;
      },
      addPage: (added: { path: string; component: ComponentType }) => {
        if (added.path === "/settings") Page = added.component;
      },
    } as unknown as WebHost);
    if (!view || !Page) throw new Error("the projects module did not set up the settings page");
    view.addSection({ id: "extra", order: 10, component: () => <p>Extra section</p> });
    const Shown = Page;
    const api = {
      get: (path: string) =>
        Promise.resolve(path === "projects/settings" ? { settings: [] } : { workspaces: [] }),
    } as unknown as ApiClient;
    const root = await mount(api, <Shown />);
    const text = root.textContent ?? "";
    expect(text).toContain("Extra section");
    expect(text.indexOf("Global settings")).toBeLessThan(text.indexOf("Extra section"));
    expect(text.indexOf("Extra section")).toBeLessThan(text.indexOf("Workspace settings"));
  });
});
