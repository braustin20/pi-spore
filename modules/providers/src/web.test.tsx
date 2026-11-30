// @vitest-environment happy-dom
import type { ApprovalViewProps } from "@pi-spore/mod-attention/web";
import { type ApiClient, ApiContext, ApiRequestError, type WebHost } from "@pi-spore/module-api";
import type {
  Approval,
  ProviderApply,
  ProviderApplySubject,
  ProviderProbe,
  ProviderRouteSubject,
} from "@pi-spore/shared";
import { act, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { providersWeb } from "./web.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = "";
});

/** A plain textarea in place of attention's note, so a test can type the note. */
function TestNote({ note, onChange }: { note: string; onChange: (note: string) => void }) {
  return <textarea value={note} onChange={(event) => onChange(event.target.value)} />;
}

/** Run the module's setup against a fake host and keep what it registered. */
function setUp() {
  const views = new Map<string, ComponentType<ApprovalViewProps>>();
  let section: ComponentType | undefined;
  providersWeb.setup({
    use: () => ({
      addApprovalView: (kind: string, view: ComponentType<ApprovalViewProps>) =>
        views.set(kind, view),
      DeclineNote: TestNote,
      addSection: (added: { component: ComponentType }) => {
        section = added.component;
      },
    }),
    addPage: () => {},
  } as unknown as WebHost);
  if (!section) throw new Error("the providers module did not add its Settings section");
  return { views, section };
}

async function mount(api: ApiClient, element: React.ReactElement) {
  const root = document.body.appendChild(document.createElement("div"));
  await act(async () => {
    createRoot(root).render(<ApiContext value={api}>{element}</ApiContext>);
  });
  const button = (name: string) =>
    [...root.querySelectorAll("button")].find((candidate) => candidate.textContent === name);
  const click = async (name: string) => {
    const found = button(name);
    if (!found) throw new Error(`no button ${name}`);
    await act(async () => found.click());
  };
  return { root, button, click };
}

const diff = [
  "--- models.json",
  "+++ models.json",
  "@@ -1,3 +1,9 @@",
  ' "providers": {',
  '-  "old": true',
  '+  "strata-local": { "apiKey": "<redacted>" }',
  " }",
].join("\n");

const applySubject: ProviderApplySubject = {
  projectId: "P1",
  manifestPath: "providers/strata-local.json",
  probeId: "PR1",
  provider: "strata-local",
  model: "qwen3-coder",
  path: "/home/u/.pi/agent/models.json",
  baseSha256: null,
  entry: {
    baseUrl: "http://localhost:8080/v1",
    api: "openai-completions",
    apiKey: "none",
    models: [],
  },
  tested: { contextWindow: 65_536, concurrency: 2 },
  healthUrl: "http://localhost:8080/health",
  diff,
};

const check = (name: ProviderProbe["checks"][number]["name"], ok: boolean, detail: string) => ({
  name,
  ok,
  detail,
  startedAt: 1_000,
  finishedAt: 2_000,
});

const probe = (checks: ProviderProbe["checks"]): ProviderProbe => ({
  id: "PR1",
  projectId: "P1",
  manifestPath: "providers/strata-local.json",
  manifestId: "strata-local",
  model: "qwen3-coder",
  startedAt: 1_000,
  finishedAt: 5_000,
  ok: checks.every((one) => one.ok),
  checks,
});

const approval = (kind: string, subject: unknown): Approval =>
  ({
    id: "AP1",
    kind,
    title: "Add a provider",
    reason: "A local model for small tasks.",
    subject,
  }) as unknown as Approval;

async function renderApproval(kind: string, subject: unknown, shownProbe?: ProviderProbe) {
  const { views } = setUp();
  const View = views.get(kind);
  if (!View) throw new Error(`no view for ${kind}`);
  const gets: string[] = [];
  const api = {
    get: async (path: string) => {
      gets.push(path);
      return { probe: shownProbe };
    },
  } as unknown as ApiClient;
  const approve = vi.fn();
  const decline = vi.fn();
  const shown = await mount(
    api,
    <View approval={approval(kind, subject)} busy={false} approve={approve} decline={decline} />,
  );
  return { ...shown, gets, approve, decline };
}

const checkRow = (root: HTMLElement, name: string) => root.querySelector(`[data-check="${name}"]`);

describe("the provider-apply approval on Home", () => {
  it("shows the provider, model, reason, probe checks, and diff; Approve sends no subject; Decline sends the note", async () => {
    const { root, gets, click, approve, decline } = await renderApproval(
      "provider-apply",
      applySubject,
      probe([
        check("health", true, "200 from the health URL"),
        check("models", true, "the model list holds qwen3-coder"),
        check("stream", true, "42 tokens of text"),
        check("tool", true, "valid arguments"),
      ]),
    );
    expect(gets).toEqual(["providers/probes/PR1"]);
    const text = root.textContent ?? "";
    expect(text).toContain("Add a provider");
    expect(text).toContain("strata-local");
    expect(text).toContain("qwen3-coder");
    expect(text).toContain("A local model for small tasks.");
    for (const name of ["health", "models", "stream", "tool"]) {
      expect(checkRow(root, name)?.textContent).toContain("pass");
    }
    expect(checkRow(root, "stream")?.textContent).toContain("42 tokens of text");
    const added = [...root.querySelectorAll("pre div")].find((line) =>
      line.textContent?.startsWith('+  "strata-local"'),
    );
    const removed = [...root.querySelectorAll("pre div")].find((line) =>
      line.textContent?.startsWith('-  "old"'),
    );
    expect(added?.className).toContain("text-diff-add");
    expect(removed?.className).toContain("text-diff-del");

    await click("Approve");
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0]).toEqual([]);

    const field = root.querySelector("textarea");
    if (!field) throw new Error("no note field");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        field,
        "  not this one  ",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Decline");
    expect(decline).toHaveBeenCalledWith("not this one");
  });

  it("shows a failed probe check as failed, with its detail", async () => {
    const { root } = await renderApproval(
      "provider-apply",
      applySubject,
      probe([
        check("health", true, "200 from the health URL"),
        check("models", false, "the model list does not hold qwen3-coder"),
      ]),
    );
    const failed = checkRow(root, "models");
    expect(failed?.textContent).toContain("fail");
    expect(failed?.textContent).not.toContain("pass");
    expect(failed?.textContent).toContain("the model list does not hold qwen3-coder");
    expect(root.textContent).toContain("failed");
  });
});

describe("the provider-route approval on Home", () => {
  const routeSubject: ProviderRouteSubject = {
    applyId: "A1",
    path: "/home/u/.pi-spore/settings.json",
    baseSha256: null,
    target: {
      model: "strata-local/qwen3-coder",
      thinking: "off",
      contextWindow: 65_536,
      budget: 0.5,
      concurrency: 3,
      healthUrl: "http://localhost:8080/health",
    },
    tier: "local",
    diff: '--- settings.json\n+++ settings.json\n@@ -1 +1,3 @@\n+  "localTargets": []',
  };

  it("shows the target's context window and concurrency, the tier, and the diff", async () => {
    const { root, click, approve } = await renderApproval("provider-route", routeSubject);
    const text = root.textContent ?? "";
    expect(text).toContain("strata-local/qwen3-coder");
    expect(text).toContain("Context window: 65,536 tokens");
    expect(text).toContain("Concurrency: 3");
    expect(text).toContain("adds the model to local");
    expect(text).toContain("http://localhost:8080/health");
    const added = [...root.querySelectorAll("pre div")].find(
      (line) => line.textContent === '+  "localTargets": []',
    );
    expect(added?.className).toContain("text-diff-add");
    await click("Approve");
    expect(approve.mock.calls[0]).toEqual([]);
  });

  it("says the tier does not change when the subject adds none", async () => {
    const { tier: _, ...noTier } = routeSubject;
    const { root } = await renderApproval("provider-route", noTier);
    expect(root.textContent).toContain("Tier: no change");
  });
});

describe("the Providers section on Settings", () => {
  const apply = (
    id: string,
    state: ProviderApply["state"],
    createdAt: number,
    extra = {},
  ): ProviderApply => ({
    id,
    approvalId: `AP-${id}`,
    projectId: "P1",
    probeId: "PR1",
    provider: `prov-${id}`,
    model: "m",
    state,
    createdAt,
    files: [],
    message: `message of ${id}`,
    ...extra,
  });

  /** The server's list, newest first, and what a send answers: an apply, or an error to throw. */
  async function renderSection(lists: ProviderApply[][], answer: () => unknown) {
    const { section: Section } = setUp();
    const calls: string[] = [];
    let gets = 0;
    const api = {
      get: async (path: string) => {
        calls.push(`GET ${path}`);
        gets += 1;
        return { applies: lists[Math.min(gets, lists.length) - 1] };
      },
      send: async (method: string, path: string) => {
        calls.push(`${method} ${path}`);
        return answer();
      },
    } as unknown as ApiClient;
    const shown = await mount(api, <Section />);
    const rows = () => [...shown.root.querySelectorAll("[data-apply]")];
    const rowButton = (id: string) =>
      shown.root.querySelector(`[data-apply="${id}"]`)?.querySelector("button") ?? undefined;
    const dialogButton = (label: string) => {
      const found = [
        ...document.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button"),
      ].find((candidate) => candidate.textContent === label);
      if (!found) throw new Error(`the dialog has no ${label} button`);
      return found;
    };
    return { ...shown, calls, rows, rowButton, dialogButton };
  }

  const list = [
    apply("A4", "applied", 4_000, { routedAt: 4_500 }),
    apply("A3", "failed", 3_000),
    apply("A2", "restored", 2_000),
    apply("A1", "rolled_back", 1_000),
  ];

  it("lists every apply newest first, with its state, and Roll back only on applied and failed", async () => {
    const { rows, rowButton } = await renderSection([list], () => ({}));
    expect(rows().map((row) => row.getAttribute("data-apply"))).toEqual(["A4", "A3", "A2", "A1"]);
    expect(rows()[0]?.textContent).toContain("applied");
    expect(rows()[0]?.textContent).toContain("prov-A4/m");
    expect(rows()[0]?.textContent).toContain("message of A4");
    expect(rows()[0]?.textContent).toContain("Routed");
    expect(rows()[1]?.textContent).toContain("Not routed.");
    expect(rows()[2]?.textContent).toContain("restored");
    expect(rows()[3]?.textContent).toContain("rolled_back");
    expect(rowButton("A4")?.textContent).toBe("Roll back");
    expect(rowButton("A3")?.textContent).toBe("Roll back");
    expect(rowButton("A2")).toBeUndefined();
    expect(rowButton("A1")).toBeUndefined();
  });

  it("asks first, sends nothing on Cancel, and on yes posts the rollback, shows the answer, and reloads", async () => {
    const rolled = apply("A4", "rolled_back", 4_000, { message: "Rolled back models.json." });
    const { root, calls, rowButton, dialogButton } = await renderSection(
      [list, [rolled, ...list.slice(1)]],
      () => ({ apply: rolled }),
    );
    await act(async () => rowButton("A4")?.click());
    expect(document.querySelector("[role=alertdialog]")?.textContent).toContain("prov-A4/m");
    await act(async () => dialogButton("Cancel").click());
    expect(calls).toEqual(["GET providers/applies"]);

    await act(async () => rowButton("A4")?.click());
    await act(async () => dialogButton("Roll back").click());
    expect(calls).toEqual([
      "GET providers/applies",
      "POST providers/applies/A4/rollback",
      "GET providers/applies",
    ]);
    expect(root.textContent).toContain("Rolled back models.json.");
    expect(rowButton("A4")).toBeUndefined();
  });

  it("shows the message of a 409 from the server, and reloads", async () => {
    const { root, calls, rowButton, dialogButton } = await renderSection([list], () => {
      throw new ApiRequestError(
        409,
        "provider_file_changed",
        "models.json changed since the apply wrote it",
      );
    });
    await act(async () => rowButton("A3")?.click());
    await act(async () => dialogButton("Roll back").click());
    expect(calls).toEqual([
      "GET providers/applies",
      "POST providers/applies/A3/rollback",
      "GET providers/applies",
    ]);
    expect(root.textContent).toContain("models.json changed since the apply wrote it");
  });
});
