// @vitest-environment happy-dom
import { agentsWeb } from "@pi-spore/mod-agents/web";
import { artifactsWeb } from "@pi-spore/mod-artifacts/web";
import { attentionWeb } from "@pi-spore/mod-attention/web";
import type { WorkspaceMainProps } from "@pi-spore/mod-workspaces/web";
import { type ApiClient, ApiContext, type WebHost } from "@pi-spore/module-api";
import {
  type Inbox,
  SUPERVISION_APPROVAL,
  type SupervisionPlans,
  type SupervisionSubject,
} from "@pi-spore/shared";
import { TooltipProvider } from "@pi-spore/ui";
import { act, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { supervisionDispatchWeb } from "./web.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const agent = {
  id: "a",
  workspaceId: "w",
  active: true,
  kind: "worker",
  role: "planner",
  status: "idle",
  statusSince: 0,
  createdAt: 0,
};
const button = (text: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent === text || b.getAttribute("aria-label") === text,
  );
const click = (text: string) =>
  act(async () => {
    const target = button(text);
    if (!target) throw new Error(`Missing ${text}`);
    target.click();
  });

function mount(inbox: Inbox, get: ApiClient["get"], send: ApiClient["send"]) {
  const services = new Map<unknown, unknown>();
  const api = {
    get,
    send,
    subscribe(topic: string, listen: (event: unknown) => void) {
      if (topic === "attention:inbox") listen({ type: "inbox", inbox });
      if (topic === "agent:a") listen({ type: "snapshot", agent });
      return () => {};
    },
  } as ApiClient;
  let Home: ComponentType;
  let Pane: ComponentType<WorkspaceMainProps>;
  const other = {
    useProjectAgentData: () => ({ projects: [], workspaces: [] }),
    setMain: (main: typeof Pane) => {
      Pane = main;
    },
    setStatus: vi.fn(),
    addSection: vi.fn(),
    addTab: vi.fn(),
  };
  const host = {
    api,
    provide: (key: unknown, value: unknown) => services.set(key, value),
    use: (key: unknown) => services.get(key) ?? other,
    addPage: (page: { component: ComponentType }) => {
      Home = page.component;
    },
  } as unknown as WebHost;
  for (const module of [agentsWeb, attentionWeb, artifactsWeb, supervisionDispatchWeb])
    module.setup(host);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  return {
    container,
    show: (projectId?: string) =>
      act(async () => {
        root.render(
          <ApiContext value={api}>
            <TooltipProvider>
              {projectId ? (
                <Pane
                  workspace={{
                    id: "w",
                    projectId,
                    name: "Orchard",
                    planner: true,
                    slug: "orchard",
                    isolation: "in-place",
                    path: "/orchard",
                    state: "active",
                    createdAt: 0,
                    updatedAt: 0,
                  }}
                  projectAgent={{ name: "Orchard", header: null }}
                />
              ) : (
                <Home />
              )}
            </TooltipProvider>
          </ApiContext>,
        );
      }),
    close: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

it("reviews fixed Home terms, starts delegation off and requires revision for unresolved issues", async () => {
  const subject: SupervisionSubject = {
    versionId: "v3",
    projectId: "p",
    projectName: "Orchard",
    model: "spore/auto",
    createdAt: 1,
    vcs: "git",
    isolation: "new",
    activeLimit: 2,
    selection: { cardIds: ["c"] },
    allowedPipelines: ["default"],
    issues: [],
    members: [
      {
        cardId: "c",
        title: "Review import",
        outcome: "Validate dates",
        scope: "CSV",
        checks: ["Check examples"],
        openDecisions: [],
        result: { kind: "non-code", summary: "Audit", base: "main" },
        slices: [{ pipeline: "default", scope: "Dates", reason: "Stored records" }],
        after: [],
        prerequisites: [],
        independentOf: [],
        facts: {
          column: "ready",
          archived: false,
          blocked: false,
          blockers: [],
          unresolvedTarget: false,
        },
      },
    ],
  };
  const offered = {
    ...subject,
    versionId: "v5",
    publicationPolicy: "configured" as const,
    repository: "github.com/example/orchard",
    members: subject.members.map((m) => ({ ...m, result: { ...m.result, kind: "pr" as const } })),
  };
  const inbox: Inbox = {
    interrupted: [],
    running: [],
    items: [subject, { ...subject, versionId: "v4", issues: ["Missing base"] }, offered].map(
      (plan) => ({
        kind: "approval",
        at: 1,
        agentId: "a",
        chat: { id: "a", kind: "worker", active: true },
        workspace: { id: "w", name: "Planner", projectName: "Orchard", state: "active" },
        approval: {
          id: plan.versionId,
          kind: SUPERVISION_APPROVAL,
          agentId: "a",
          workspaceId: "w",
          state: "open",
          createdAt: 1,
          title: "Review",
          reason: "Start",
          subject: plan,
        },
      }),
    ),
  };
  const send = vi.fn(async (_method: string, path: string) => {
    if (path.endsWith("/approve")) throw new Error("Revision changed");
  });
  const { show, container, close } = mount(inbox, async () => undefined, send);
  try {
    await show();
    expect(container.textContent).toContain("Stored records");
    expect(container.textContent).toContain("Non-code result for Home review: Audit");
    const approvals = [...container.querySelectorAll("button")].filter(
      (b) => b.textContent === "Start 1 card",
    );
    expect(approvals.map((b) => b.disabled)).toEqual([false, true, false]);
    const choices = container.querySelectorAll<HTMLInputElement>("input[type=checkbox]");
    expect(choices).toHaveLength(1);
    expect(choices[0]?.checked).toBe(false);
    expect(container.textContent).toContain("github.com/example/orchard · 01 → main");
    expect(container.textContent).toContain(
      "Independent review and gates are required only if configured",
    );
    await act(async () => choices[0]?.click());
    await click("Start and delegate PRs");
    expect(send).toHaveBeenCalledWith("POST", "attention/approvals/v5/approve", {
      subject: { ...offered, delegatePRs: true },
    });
    const input = container.querySelector("input[type=number]");
    const set = (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          input,
          value,
        );
        input?.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await set("1.5");
    expect(approvals[0]?.disabled).toBe(true);
    await set("3");
    await click("Start 1 card");
    expect(send).toHaveBeenCalledWith("POST", "attention/approvals/v3/approve", {
      subject: { ...subject, activeLimit: 3 },
    });
    expect(container.textContent).toContain("Revision changed");
    await click("Decline");
    expect(send).toHaveBeenLastCalledWith("POST", "attention/approvals/v3/decline", {});
    expect(approvals[0]?.disabled).toBe(true);
  } finally {
    await close();
  }
});

it("shows return priority, refreshes a stale control and confirms permanent End in Current work", async () => {
  const plan: SupervisionPlans[number] = {
    projectId: "p",
    versionId: "v3",
    activeLimit: 2,
    generation: 1,
    state: "active",
    working: 1,
    members: [
      { cardId: "c", title: "Import", state: "ready", reason: "Ready" },
      {
        cardId: "d",
        title: "Export",
        state: "queued",
        reason: "Pending input",
        workspaceId: "export",
        slot: { state: "queued", ticket: 4 },
      },
      {
        cardId: "e",
        title: "Filter",
        state: "complete",
        reason: "Verified merge",
        workspaceId: "filter",
        prNumber: 42,
        publication: {
          repository: "github.com/example/orchard",
          base: "main",
          number: 42,
          head: "b".repeat(40),
          checks: "Passed",
        },
      },
      {
        cardId: "f",
        title: "Styles",
        state: "blocked",
        reason: "Changes requested",
        decisionId: "q",
        publication: {
          repository: "github.com/example/orchard",
          base: "main",
          number: 43,
          head: "c".repeat(40),
          notice: "Merge submitted. Do not retry.",
        },
      },
    ],
    next: ["d", "c"],
  };
  const get = vi.fn(async (path: string) => {
    if (path.startsWith("agents?")) return { agents: [agent] };
    if (path === "supervision-dispatch/projects/p/plans") return [plan];
    if (path.endsWith("/plans")) return [];
    return {
      projectId: "p",
      decisions: [],
      cards: [],
      workspaces: [],
      pullRequests: [],
      docs: "missing",
      partial: false,
      omitted: { decisions: 0, cards: 0, workspaces: 0, pullRequests: 0 },
    };
  });
  const send = vi.fn(async (_method: string, path: string) => {
    if (!path.endsWith("/control")) return;
    plan.generation++;
    plan.next = [];
    if (plan.generation === 2) {
      plan.state = "paused";
      throw new Error("Refresh the plan");
    }
    plan.state = plan.generation === 3 ? "active" : "ended";
  });
  const { show, container, close } = mount({ items: [], interrupted: [], running: [] }, get, send);
  try {
    await show("p");
    expect(container.textContent).toContain("1 / 2 active");
    await click("Current work");
    expect(container.textContent).toContain("Next · Export → Import");
    expect(
      container
        .querySelector('a[href="https://github.com/example/orchard/pull/42"]')
        ?.closest("details")?.open,
    ).toBe(false);
    expect(container.textContent).toContain("Last checks: Passed");
    expect(container.textContent).toContain("Last checks: Unknown");
    expect(container.textContent).toContain("Changes requested");
    expect(container.textContent).toContain("Merge submitted. Do not retry.");
    expect(container.textContent).toContain("PR delegation active");
    await click("Pause");
    expect(container.textContent).toContain("Refresh the plan");
    expect(container.textContent).toContain("PR actions paused");
    await click("Resume");
    expect(send).toHaveBeenLastCalledWith("POST", "supervision-dispatch/plans/control", {
      versionId: "v3",
      generation: 2,
      action: "resume",
    });
    await click("End…");
    expect(plan.generation).toBe(3);
    await click("End supervision");
    expect(container.textContent).toContain("Ended · 1 of 4 complete");
    expect(container.textContent).toContain("PR delegation revoked");
    expect(button("End…")).toBeUndefined();
    await show("other");
    expect(get).toHaveBeenCalledWith("supervision-dispatch/projects/other/plans");
    expect(container.textContent).not.toContain("Export");
  } finally {
    await close();
  }
});
