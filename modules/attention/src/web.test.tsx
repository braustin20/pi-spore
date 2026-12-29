// @vitest-environment happy-dom
import { AgentsWebKey } from "@pi-spore/mod-agents/web";
import { type WorkspaceStatus, WorkspaceViewKey } from "@pi-spore/mod-workspaces/web";
import { type ApiClient, ApiContext, type WebHost, type WebPage } from "@pi-spore/module-api";
import {
  type Inbox,
  type PrReviewEvidence,
  type Question,
  type RunningItem,
  TASK_PR_PRIVACY,
} from "@pi-spore/shared";
import { Toaster, TooltipProvider } from "@pi-spore/ui";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setArtifactLink } from "./question-card.js";
import { ReviewEvidence } from "./review-evidence.js";
import { ago, attentionWeb } from "./web.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DialogCard = () => null;

/** A question with `choices` gets the old-form step the server makes for it. */
const question = (extra: Partial<Question>): Question => ({
  id: "Q1",
  agentId: "A1",
  workspaceId: "W1",
  question: "Which colour?",
  steps: extra.choices
    ? [
        {
          type: "select",
          prompt: extra.question ?? "Which colour?",
          options: extra.choices.map((label) => ({ label })),
          ...(extra.recommended === undefined ? {} : { recommended: extra.recommended }),
          allowOther: true,
        },
      ]
    : [{ type: "text", prompt: "Which colour?" }],
  state: "open",
  createdAt: 1,
  ...extra,
});

const withSteps = (steps: Question["steps"]): Question =>
  question({ question: steps[0]?.prompt ?? "", steps });

const inboxWith = (shown: Question): Inbox => ({
  items: [
    {
      kind: "question",
      at: 1,
      agentId: "A1",
      workspace: { id: "W1", name: "work", projectName: "proj", state: "active" },
      chat: { id: "C1", kind: "worker", active: true },
      question: shown,
    },
  ],
  interrupted: [],
  running: [],
});

let container: HTMLElement | undefined;
let root: Root | undefined;
/** The chat the fake chat pane shows, as `AgentsWeb.shownChat` tells it. */
let shownChat: string | undefined;
afterEach(async () => {
  // The toast list is module state, so close what a test left open.
  await act(async () => {
    for (const close of document.querySelectorAll<HTMLElement>("button[aria-label=Close]"))
      close.click();
  });
  // Unmount so no Toaster of an earlier test stays subscribed to the module-level toast list.
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.location.hash = "";
  shownChat = undefined;
  sessionStorage.clear();
});

async function render(shown: Question) {
  const home = await renderInbox(inboxWith(shown));
  await home.click(home.choice(shown.question));
  return home;
}

function Badge({ useBadge }: { useBadge: () => number }) {
  return <output>{useBadge()}</output>;
}

const directory = ["Orchard", "Atlas", "Northwind", "Garden"].map((name, index) => ({
  project: { id: `P${index}`, name },
  href: `#/project-agents/P${index}`,
  status: index === 1 ? { text: "Working", tone: "run" } : undefined,
  workspaces:
    index === 1
      ? [
          {
            workspace: { id: "W1", name: "Map labels" },
            href: "#/workspaces/W1",
            status: { text: "Waiting for a free agent slot", tone: "warn", wait: "agent" },
            lanes: [],
          },
        ]
      : [],
}));

async function renderInbox(shownInbox: Inbox, data: readonly unknown[] = []) {
  let page: WebPage | undefined;
  const send = vi.fn(async (_method: string, _path: string, _body?: unknown) => undefined);
  // A focused desktop page reports itself so the server sends no push. These tests ask
  // about answers and approvals, so the focus reports go to their own mock.
  const focus = vi.fn(async (_method: string, _path: string, _body?: unknown) => undefined);
  const sendToServer = async (method: string, path: string, body?: unknown) => {
    await (path === "attention/push/focus" ? focus : send)(method, path, body);
  };
  let emit: (event: unknown) => void = () => {};
  const api = {
    get: async () => undefined,
    send: sendToServer,
    subscribe: (_topic: string, listener: (event: unknown) => void) => {
      emit = listener;
      listener({ type: "inbox", inbox: shownInbox });
      return () => {};
    },
  } as unknown as ApiClient;
  const agents = {
    DialogCard,
    addChatPanel: () => {},
    setUserWaits: () => {},
    shownChat: () => shownChat,
  };
  const host = {
    api,
    use: (key: unknown) => {
      if (key === AgentsWebKey) return agents;
      if (key === WorkspaceViewKey) return { useNavigation: () => data };
      throw new Error("unexpected module key");
    },
    provide: () => {},
    addPage: (added: WebPage) => {
      if (added.path === "/") page = added;
    },
  } as unknown as WebHost;
  attentionWeb.setup(host);
  if (!page) throw new Error("the attention module did not add its Home page");
  const Home = page.component;
  const useBadge = page.rail?.useBadge;
  if (!useBadge) throw new Error("missing Home badge");
  container = document.body.appendChild(document.createElement("div"));
  await act(async () => {
    root = createRoot(container as HTMLElement);
    root.render(
      <ApiContext value={api}>
        <TooltipProvider>
          <Badge useBadge={useBadge} />
          <Home params={{}} />
          <Toaster />
        </TooltipProvider>
      </ApiContext>,
    );
  });
  const choice = (name: string) => {
    const button = [...(container as HTMLElement).querySelectorAll("button")].find((candidate) =>
      candidate.textContent?.includes(name),
    );
    if (!button) throw new Error(`no button for ${name}`);
    return button;
  };
  const later = async (inbox: Inbox) => act(async () => emit({ type: "inbox", inbox }));
  const shownIn = container as HTMLElement;
  /** The option row (radio or checkbox) of `label`. */
  const option = (label: string) => {
    const row = [...shownIn.querySelectorAll<HTMLElement>("[role=radio],[role=checkbox]")].find(
      // A row's text starts with its number.
      (candidate) => candidate.textContent?.replace(/^\d+/, "").startsWith(label),
    );
    if (!row) throw new Error(`no option ${label}`);
    return row;
  };
  const click = async (element: HTMLElement) => act(async () => element.click());
  const press = async (element: HTMLElement, key: string, init: KeyboardEventInit = {}) =>
    act(async () => {
      element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init }));
    });
  const type = async (label: string, value: string) => {
    const box = shownIn.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`);
    if (!box) throw new Error(`no text box ${label}`);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        box,
        value,
      );
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return box;
  };
  const unmount = async () => {
    await act(async () => root?.unmount());
    root = undefined;
    shownIn.remove();
  };
  return {
    choice,
    send,
    focus,
    later,
    container: shownIn,
    option,
    click,
    press,
    type,
    unmount,
  };
}

const checked = (element: HTMLElement) => element.getAttribute("aria-checked") === "true";

describe("Project Agents on Home", () => {
  const work: RunningItem = {
    agentId: "A1",
    workspace: { id: "W1", name: "Map labels", projectName: "Old name", state: "active" },
    chat: { id: "C1", title: "Label spacing", kind: "worker", active: true },
    status: "busy",
    since: 1,
  };
  const planner: RunningItem = {
    ...work,
    agentId: "A2",
    workspace: { ...work.workspace, id: "W2", name: "Plan" },
    chat: { ...work.chat, id: "C2" },
  };

  it("keeps recent agents in visit order and agent waits out of user decisions as work finishes", async () => {
    const busy = inboxWith(question({}));
    const { container, click, choice, later, send } = await renderInbox(
      { ...busy, running: [work, planner] },
      directory,
    );
    const links = () =>
      [...container.querySelectorAll<HTMLAnchorElement>("[aria-label='Project Agents'] a")].map(
        (link) => link.hash,
      );
    const ordered = [
      "#/project-agents",
      "#/project-agents/P0",
      "#/project-agents/P1",
      "#/project-agents/P2",
    ];
    expect(links()).toEqual(ordered);
    expect(container.querySelector("h1")?.textContent).toContain("Needs you 1");
    expect(container.querySelector("output")?.textContent).toBe("1");
    expect(container.querySelector("textarea")).toBeNull();
    await click(choice("Which colour?"));
    expect(send).not.toHaveBeenCalled();
    expect(container.querySelector("textarea")).not.toBeNull();
    const finished = { ...planner, kind: "finished", at: 1 } as const;
    await later({ ...busy, items: [...busy.items, finished], running: [work] });
    expect(container.querySelector("output")?.textContent).toBe("1");
    await later({ ...busy, items: [finished], running: [work] });
    expect(links()).toEqual(ordered);
    expect(container.querySelector("h1")?.textContent).toContain("caught up");
    expect(container.querySelector("output")?.textContent).toBe("0");
    expect(container.querySelector("[aria-label='Workspaces']")?.textContent).toContain(
      "Waiting for a free agent slot",
    );
    expect(
      container.querySelector("[aria-label='Recently completed'] a")?.getAttribute("href"),
    ).toBe("#/workspaces/W2/chats/C2");
    await click(choice("Dismiss"));
    expect(send).toHaveBeenCalledWith("POST", "agents/A2/seen", undefined);
    await later({ ...busy, items: [], running: [work] });
    expect(container.querySelector("output")?.textContent).toBe("0");
  });

  it("shows a busy agent separately and expands one workspace with extra chats and activity in place", async () => {
    window.location.hash = "#/";
    const activity = "Ran bash: npm test";
    const { container, click } = await renderInbox(
      {
        items: [],
        interrupted: [],
        running: [planner, { ...work, others: 2, activity }],
      },
      directory,
    );
    expect(container.querySelector("[aria-label='Project Agents']")?.textContent).toContain(
      "Working",
    );
    const row = container.querySelector("[aria-label='Workspaces']") as HTMLElement;
    expect(row.querySelectorAll("li")).toHaveLength(1);
    await click(row.querySelector("button") as HTMLElement);
    expect(window.location.hash).toBe("#/");
    expect(row.textContent).not.toContain("Plan");
    expect(row.querySelector("a[href='#/workspaces/W1']")?.textContent).toContain("Map labels");
    expect(row.querySelector("a[href='#/workspaces/W1/chats/C1']")?.textContent).toBe(
      "Label spacing",
    );
    expect(row.textContent).toContain("+2 more");
    expect(row.textContent).toContain(activity);
  });

  const idle = { text: "Idle", tone: "neutral" };
  const idleRun = {
    workspace: { id: "R", name: "Map" },
    href: "#/workspaces/R",
    status: idle,
    run: { state: "finished" },
  };

  it("folds live lanes under an idle coordinator and keeps lane and chat controls independent through updates", async () => {
    const labels = {
      lane: { id: "L1", name: "Labels", state: "running" },
      workspace: work.workspace,
      status: { text: "Implementing", tone: "run" },
      href: "#/workspaces/W1",
    };
    const tiles = {
      ...labels,
      lane: { id: "L2", name: "Tiles", state: "running" },
      workspace: { id: "Tiles" },
      href: "#/workspaces/Tiles",
    };
    const waiting = {
      lane: { id: "L3", name: "Legend", state: "running" },
      workspace: { id: "Legend" },
      href: "#/workspaces/Legend",
      status: { text: "Waiting for coordinator", tone: "neutral", wait: "agent" },
    };
    const parent = { ...idleRun, lanes: [labels, tiles, waiting, labels] };
    const solo = { workspace: planner.workspace, href: "#/workspaces/W2", status: idle, lanes: [] };
    const side: RunningItem = {
      ...planner,
      chat: { ...planner.chat, kind: "side" },
      status: "waiting",
    };
    const inbox = { items: [], interrupted: [], running: [{ ...work, others: 3 }, side] };
    const { container, click, later } = await renderInbox(inbox, [
      { ...directory[0], workspaces: [parent, solo] },
    ]);
    const panel = container.querySelector("[aria-label='Workspaces']") as HTMLElement;
    const toggle = panel.querySelector("button[aria-label='Show lanes of Map']") as HTMLElement;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(panel.querySelectorAll("li")).toHaveLength(2);
    expect(panel.querySelector("a[href='#/workspaces/R']")?.textContent).toContain("Idle");
    expect(panel.textContent).toContain("2 working · 1 waiting");
    expect(panel.textContent).not.toContain("Labels");
    expect(panel.querySelector("a[href='#/workspaces/W2']")?.textContent).toContain(
      "Waiting for a free agent slot",
    );
    expect(container.textContent).toContain("4 workspaces are still active");
    await click(toggle);
    expect(panel.querySelectorAll("li ul li")).toHaveLength(3);
    expect(panel.querySelector("li ul a[href='#/workspaces/W1']")?.textContent).toContain("Labels");
    expect(panel.textContent).toContain("Waiting for coordinator");
    await click(
      panel.querySelector("button[aria-label='Chat activity for Labels']") as HTMLElement,
    );
    expect(panel.querySelector("a[href='#/workspaces/W1/chats/C1']")?.textContent).toBe(
      "Label spacing",
    );
    expect(panel.textContent).toContain("+3 more");

    waiting.status = { text: "Waiting for your answer", tone: "warn", wait: "user" };
    parent.run = { state: "running" };
    const coordinator = { ...work, workspace: { ...work.workspace, ...parent.workspace } };
    await later({ ...inbox, running: [...inbox.running, coordinator] });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(panel.textContent).toContain("2 working · 1 needs you");
    expect(panel.textContent).toContain("Waiting for your answer");
    await click(panel.querySelector("button[aria-label='Chat activity for Map']") as HTMLElement);
    await click(toggle);
    expect(panel.querySelector("a[href='#/workspaces/R/chats/C1']")).not.toBeNull();
    expect(panel.textContent).not.toContain("Labels");
    expect(container.querySelector("output")?.textContent).toBe("0");
  });

  it("shows wave waits and failed follow-ups after PR open without keeping cancelled history", async () => {
    const fallback = "#/workspaces/R?pane=run";
    const lanes = [
      {
        lane: { id: "a", name: "Build", state: "failed" },
        workspace: work.workspace,
        status: { text: "Failed", tone: "fail" },
        href: "#/workspaces/W1",
      },
      {
        lane: { id: "b", name: "Ship", state: "waiting" },
        status: { text: "Waiting for its wave", tone: "neutral" },
        href: fallback,
      },
    ];
    const inbox = { items: [], interrupted: [], running: [] };
    const parent = { ...idleRun, lanes };
    const { container, click, later } = await renderInbox(inbox, [
      { ...directory[0], workspaces: [parent] },
    ]);
    const panel = container.querySelector("[aria-label='Workspaces']") as HTMLElement;
    expect(panel.textContent).toContain("1 waiting · 1 failed");
    expect(container.textContent).not.toContain("still active");
    await click(panel.querySelector("button") as HTMLElement);
    expect(panel.querySelector(`a[href='${fallback}']`)?.textContent).toContain(
      "Waiting for its wave",
    );
    expect(panel.querySelector("a[href='#/workspaces/W1']")?.textContent).toContain("Failed");
    parent.run = { state: "cancelled" };
    for (const child of lanes) {
      child.lane.state = "cancelled";
      child.status = { text: "Cancelled", tone: "neutral" };
    }
    await later({ ...inbox });
    expect(panel.querySelector("li")).toBeNull();
  });

  it("shows a completed lane's side chat wait unless the workspace needs the user", async () => {
    const child = {
      lane: { id: "a", name: "Build", state: "passed" },
      workspace: work.workspace,
      status: { text: "Passed", tone: "ok" } as WorkspaceStatus,
      href: "#/workspaces/W1",
    };
    const side: RunningItem = { ...work, chat: { ...work.chat, kind: "side" }, status: "waiting" };
    const inbox = { items: [], interrupted: [], running: [side] };
    const { container, click, later } = await renderInbox(inbox, [
      { ...directory[0], workspaces: [{ ...idleRun, lanes: [child] }] },
    ]);
    const panel = container.querySelector("[aria-label='Workspaces']") as HTMLElement;
    expect(panel.textContent).toContain("1 waiting");
    expect(container.textContent).toContain("1 workspace is still active");
    await click(panel.querySelector("button") as HTMLElement);
    const status = () => panel.querySelector("a[href='#/workspaces/W1']")?.textContent;
    expect(status()).toContain("Waiting for a free agent slot");
    child.lane.state = "merged";
    child.status.text = "Merged";
    await later({
      ...inbox,
      running: [{ ...side, status: "busy", detail: "Waiting for local/model" }],
    });
    expect(panel.textContent).toContain("1 waiting");
    expect(status()).toContain("Waiting for local/model");
    child.status = { text: "Waiting for your answer", tone: "warn", wait: "user" };
    await later({ ...inbox });
    expect(panel.textContent).toContain("1 needs you");
    expect(status()).toContain("Waiting for your answer");
  });

  it("flags blocked launches and approvals without live workspaces and maps decisions even for hidden rows", async () => {
    const fallback = "#/workspaces/R?pane=run";
    const parent = {
      workspace: { id: "R", name: "Launch" },
      href: "#/workspaces/R",
      run: { state: "running" },
      lanes: [
        {
          lane: { id: "a", name: "Build", state: "starting", blocked: "Retry" },
          status: { text: "Starting", tone: "run" },
          href: fallback,
        },
        {
          lane: { id: "b", name: "Ship", state: "approval" },
          status: { text: "Needs your approval", tone: "warn", wait: "user" },
          href: fallback,
        },
        {
          lane: { id: "c", name: "Old", state: "merged" },
          workspace: work.workspace,
          status: { text: "Merged", tone: "ok" },
          href: "#/workspaces/W1",
        },
      ],
    };
    const inbox = inboxWith(question({}));
    inbox.items.push({ ...planner, kind: "failed", at: 1, error: "Stopped" });
    const { container, click, later } = await renderInbox(inbox, [
      { ...directory[0], status: { chats: [planner.chat] }, workspaces: [parent] },
    ]);
    const panel = container.querySelector("[aria-label='Workspaces']") as HTMLElement;
    expect(panel.textContent).toContain("1 blocked · 1 needs you");
    expect(container.textContent).toContain("2 items across 1 project");
    await click(panel.querySelector("button") as HTMLElement);
    expect(panel.querySelectorAll(`a[href='${fallback}']`)).toHaveLength(2);
    expect(panel.textContent).toContain("Blocked");
    expect(panel.textContent).not.toContain("Old");
    expect(container.querySelector("output")?.textContent).toBe("2");
    parent.lanes.splice(0, 2);
    parent.run.state = "finished";
    await later({ ...inbox });
    expect(panel.querySelector("li")).toBeNull();
    expect(container.textContent).toContain("2 items across 1 project");
  });

  it("keeps both directories reachable before the first project and counts interrupted jobs", async () => {
    const { container, later, choice, click, send } = await renderInbox({
      items: [],
      interrupted: [],
      running: [],
    });
    expect(container.querySelector("a[href='#/settings/projects']")).not.toBeNull();
    expect(container.querySelector("a[href='#/project-agents']")).not.toBeNull();
    expect(container.querySelector("a[href='#/workspaces']")).not.toBeNull();
    await later({
      ...inboxWith(question({})),
      interrupted: [
        {
          id: "j",
          state: "interrupted",
          kind: "gate",
          key: null,
          subject: {},
          step: "check",
          attempts: 1,
          error: "interrupted",
          runAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    expect(container.querySelector("h1")?.textContent).toContain("Needs you 2");
    expect(container.querySelector("output")?.textContent).toBe("2");
    await click(choice("Retry"));
    expect(send).toHaveBeenCalledWith("POST", "jobs/j/retry", undefined);
  });
});

it("requires an explicit approval and keeps a failed decision available for retry", async () => {
  const inbox = inboxWith(question({}));
  const request = inbox.items[0];
  if (request?.kind !== "question") throw new Error("Missing question");
  const { choice, click, send, container } = await renderInbox({
    ...inbox,
    items: [
      {
        ...request,
        kind: "approval",
        approval: {
          id: "gate",
          kind: "sample",
          agentId: "A1",
          workspaceId: "W1",
          title: "Start build",
          reason: "Run checks",
          subject: {},
          state: "open",
          createdAt: 1,
        },
      },
    ],
  });
  await click(choice("Start build"));
  expect(send).not.toHaveBeenCalled();
  send.mockRejectedValueOnce(new Error("Offline"));
  await click(choice("Approve"));
  expect(send).toHaveBeenCalledExactlyOnceWith("POST", "attention/approvals/gate/approve", {});
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Offline");
  expect(choice("Approve").disabled).toBe(false);
});

it("distinguishes requested changes and recorded disagreement from failed PR checks", async () => {
  const evidence: PrReviewEvidence = {
    runId: "run",
    pipelineId: "light",
    headId: "abc123",
    base: "main",
    state: "changes_requested",
    reviews: [
      {
        stage: "review",
        role: "reviewer",
        agentId: "reviewer",
        verdict: "revise",
        summary: "Add a guard",
        findings: [],
      },
    ],
    gates: [{ stage: "gates", action: "check", status: "succeeded" }],
  };
  container = document.body.appendChild(document.createElement("div"));
  const panel = container;
  root = createRoot(panel);
  const show = async (data: PrReviewEvidence, status: string) => {
    await act(async () => root?.render(<ReviewEvidence evidence={data} />));
    expect.soft(panel.textContent).not.toContain("Failed");
    const warnings = [...panel.querySelectorAll(".text-warn")].map((el) => el.textContent);
    expect.soft(warnings).toContain(status);
  };
  await show(evidence, "Changes requested");
  await show(
    {
      ...evidence,
      decision: {
        authorAgentId: "owner",
        authorRole: "orchestrator",
        explanation: "The caller already checks the input.",
        at: 2,
      },
    },
    "Disagreement recorded",
  );
  expect(container.textContent).toContain("Revise");
  expect(container.textContent).toContain("The caller already checks the input.");
});

it("waits for takeover of the displayed task proposal before enabling manual approval", async () => {
  const inbox = inboxWith(question({}));
  const request = inbox.items[0];
  if (request?.kind !== "question") throw new Error("Missing question");
  const version = "a".repeat(64);
  const show = (state: "pending" | "manual"): Inbox => ({
    ...inbox,
    items: [
      {
        ...request,
        kind: "approval",
        approval: {
          id: "pr",
          kind: "workspace-pr",
          agentId: "A1",
          workspaceId: "W1",
          title: "Publish map",
          reason: "Review",
          state: "open",
          createdAt: 1,
          subject: { workspaceId: "W1", title: "New map", body: "Changes", base: "main" },
          taskPr: {
            approvalId: "pr",
            version,
            state,
            at: 1,
            plannerId: "planner",
            ...(state === "manual" && { reason: TASK_PR_PRIVACY }),
          },
        },
      },
    ],
  });
  const { click, choice, send, later, container } = await renderInbox(show("pending"));
  await click(choice("Publish map"));
  expect(() => choice("Approve")).toThrow();
  await click(choice("Take over"));
  expect(send).toHaveBeenCalledExactlyOnceWith("POST", "github-pr/proposals/pr/takeover", {
    version,
  });
  expect(choice("Take over").disabled).toBe(true);
  await later(show("manual"));
  expect(container.textContent).toContain(TASK_PR_PRIVACY);
  expect(choice("Approve").disabled).toBe(false);
  expect(() => choice("Take over")).toThrow();
});

describe("the choices of a question on Home", () => {
  it("marks the recommended choice and no other", async () => {
    const { option } = await render(question({ choices: ["red", "blue"], recommended: 1 }));
    expect(option("blue").textContent).toContain("Recommended");
    expect(option("red").textContent).not.toContain("Recommended");
    // Advice only: nothing is picked for the user.
    expect(checked(option("blue"))).toBe(false);
    expect(option("blue").className).not.toContain("bg-accent");
  });

  it("selects on a click and answers only on Send answer", async () => {
    const { option, choice, click, send, container } = await render(
      question({ choices: ["red", "blue"], recommended: 1 }),
    );
    expect(container.textContent).not.toContain("Step 1");
    expect(choice("Send answer").disabled).toBe(true);
    await click(option("red"));
    expect(checked(option("red"))).toBe(true);
    expect(send).not.toHaveBeenCalled();
    await click(choice("Send answer"));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("POST", "attention/questions/Q1/answer", {
      answers: [{ type: "select", label: "red" }],
    });
  });
});

describe("the files a question links", () => {
  const linked = question({
    artifacts: [
      { scope: "project", ownerId: "P1", path: "plans/question.md", label: "plan" },
      { scope: "workspace", ownerId: "W1", path: "briefs/02-web.md" },
    ],
  });
  afterEach(() => setArtifactLink(undefined));

  it("shows a Read button for each, named by its label or its file name", async () => {
    setArtifactLink(({ artifact, children }) => (
      <button type="button" data-path={artifact.path}>
        {children}
      </button>
    ));
    const { container } = await render(linked);
    const links = [...container.querySelectorAll("button[data-path]")];
    expect(links.map((link) => [link.getAttribute("data-path"), link.textContent])).toEqual([
      ["plans/question.md", "Read plan"],
      ["briefs/02-web.md", "Read 02-web.md"],
    ]);
  });

  it("shows the paths as text while no module sets a link", async () => {
    const { container } = await render(linked);
    expect([...container.querySelectorAll("code")].map((code) => code.textContent)).toEqual([
      "plans/question.md",
      "briefs/02-web.md",
    ]);
    expect(container.textContent).not.toContain("Read ");
  });
});

describe("a question with several steps", () => {
  const plan = withSteps([
    {
      type: "select",
      prompt: "Which plan?",
      options: [
        { label: "Alpha", preview: "Alpha preview" },
        { label: "Beta", preview: "Beta preview" },
      ],
    },
    {
      type: "multiselect",
      prompt: "Which parts?",
      options: [{ label: "x" }, { label: "y" }, { label: "z" }],
    },
    { type: "text", prompt: "Anything else?" },
  ]);

  it("keeps the answers on Back and sends them all at once on Submit", async () => {
    const { option, choice, click, type, send, container } = await render(plan);
    expect(container.textContent).toContain("Step 1 of 3");
    expect(choice("Next").disabled).toBe(true);
    await click(option("Alpha"));
    await click(choice("Next"));
    expect(container.textContent).toContain("Step 2 of 3");
    await click(option("x"));
    await click(option("z"));
    await click(choice("Next"));
    expect(container.textContent).toContain("Anything else?");
    await click(choice("Back"));
    expect(checked(option("x"))).toBe(true);
    expect(checked(option("y"))).toBe(false);
    expect(checked(option("z"))).toBe(true);
    await click(choice("Back"));
    expect(checked(option("Alpha"))).toBe(true);
    await click(choice("Next"));
    await click(choice("Next"));
    expect(choice("Send answer").disabled).toBe(true);
    await type("Your answer", "  a note  ");
    expect(send).not.toHaveBeenCalled();
    await click(choice("Send answer"));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("POST", "attention/questions/Q1/answer", {
      answers: [
        { type: "select", label: "Alpha" },
        { type: "multiselect", labels: ["x", "z"] },
        { type: "text", text: "a note" },
      ],
    });
  });

  it("shows the preview of the selected option only", async () => {
    const { option, click, container } = await render(plan);
    expect(container.textContent).not.toContain("preview");
    await click(option("Beta"));
    expect(container.textContent).toContain("Beta preview");
    expect(container.textContent).not.toContain("Alpha preview");
  });

  it("renders no raw HTML from the agent", async () => {
    const { container } = await render(
      withSteps([
        {
          type: "select",
          prompt: "Pick <script>alert(1)</script> **one**",
          options: [
            { label: "Alpha", description: "<img src=x onerror=alert(1)> first" },
            { label: "Beta" },
          ],
        },
      ]),
    );
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("strong")?.textContent).toBe("one");
  });

  it("keeps the answers across a remount until Submit", async () => {
    const twoSteps = withSteps([
      { type: "select", prompt: "Which plan?", options: [{ label: "Alpha" }, { label: "Beta" }] },
      { type: "confirm", prompt: "Ship it?" },
    ]);
    const first = await render(twoSteps);
    await first.click(first.option("Beta"));
    await first.click(first.choice("Next"));
    await first.unmount();
    const second = await render(twoSteps);
    expect(second.container.textContent).toContain("Step 2 of 2");
    await second.click(second.choice("Back"));
    expect(checked(second.option("Beta"))).toBe(true);
    await second.click(second.choice("Next"));
    await second.click(second.choice("Yes"));
    await second.click(second.choice("Send answer"));
    expect(second.send).toHaveBeenCalledWith("POST", "attention/questions/Q1/answer", {
      answers: [
        { type: "select", label: "Beta" },
        { type: "confirm", yes: true },
      ],
    });
    expect(sessionStorage.getItem("pi-spore:question:Q1")).toBeNull();
  });

  it("ignores a broken stored draft", async () => {
    sessionStorage.setItem("pi-spore:question:Q1", '{"step": 9, "answers": "no"}');
    const { container } = await render(plan);
    expect(container.textContent).toContain("Step 1 of 3");
  });

  it("moves with the keyboard", async () => {
    const { option, click, press, container } = await render(
      withSteps([
        {
          type: "select",
          prompt: "Which plan?",
          options: [{ label: "Alpha" }, { label: "Beta" }, { label: "Gamma" }],
        },
        { type: "text", prompt: "Why?" },
      ]),
    );
    await click(option("Alpha"));
    await press(option("Alpha"), "ArrowDown");
    expect(checked(option("Beta"))).toBe(true);
    expect(checked(option("Alpha"))).toBe(false);
    await press(option("Beta"), "Enter");
    expect(container.textContent).toContain("Step 2 of 2");
    const box = container.querySelector("textarea") as HTMLTextAreaElement;
    await press(box, "Escape");
    expect(container.textContent).toContain("Step 1 of 2");
    expect(checked(option("Beta"))).toBe(true);
  });

  it("answers a confirm step with No", async () => {
    const { choice, click, send } = await render(
      withSteps([{ type: "confirm", prompt: "Ship it?", recommended: true }]),
    );
    expect(choice("Yes").textContent).toContain("Recommended");
    expect(choice("No").textContent).not.toContain("Recommended");
    expect(choice("Send answer").disabled).toBe(true);
    await click(choice("No"));
    expect(choice("No").getAttribute("aria-pressed")).toBe("true");
    expect(choice("Yes").getAttribute("aria-pressed")).toBe("false");
    await click(choice("Send answer"));
    expect(send).toHaveBeenCalledWith("POST", "attention/questions/Q1/answer", {
      answers: [{ type: "confirm", yes: false }],
    });
  });
});

const toasts = () => document.querySelectorAll("li[data-radix-collection-item]");

const DESKTOP = "(hover: hover) and (pointer: fine)";

/** The inbox with the first question and a second one, which is the new item. */
const withSecond = (): Inbox => {
  const first = inboxWith(question({}));
  const second = inboxWith(question({ id: "Q2", question: "Which size?" }));
  return { ...first, items: [...first.items, ...second.items] };
};

function fakeScreen({
  focused,
  desktop,
  visible = true,
}: {
  focused: boolean;
  desktop: boolean;
  visible?: boolean;
}) {
  vi.spyOn(document, "hasFocus").mockReturnValue(focused);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(visible ? "visible" : "hidden");
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === DESKTOP && desktop,
    addEventListener() {},
    removeEventListener() {},
  }));
  const made: string[] = [];
  class FakeNotification {
    static permission = "granted";
    onclick: (() => void) | null = null;
    constructor(title: string) {
      made.push(title);
    }
    close() {}
  }
  vi.stubGlobal("Notification", FakeNotification);
  return made;
}

describe("a new item on Home", () => {
  const NEW_TITLE = "Question from work (proj)";

  it("shows one toast, and no notification, while the page has focus on a desktop", async () => {
    const made = fakeScreen({ focused: true, desktop: true });
    const { later } = await render(question({}));
    await later(withSecond());
    expect(document.body.textContent).toContain(NEW_TITLE);
    expect(toasts()).toHaveLength(1);
    expect(made).toEqual([]);
  });

  it("makes a notification, and no toast, while the page has no focus", async () => {
    const made = fakeScreen({ focused: false, desktop: true });
    const { later } = await render(question({}));
    await later(withSecond());
    expect(made).toEqual([NEW_TITLE]);
    expect(toasts()).toHaveLength(0);
  });

  it("shows no toast on a touch screen", async () => {
    const made = fakeScreen({ focused: true, desktop: false });
    const { later } = await render(question({}));
    await later(withSecond());
    expect(toasts()).toHaveLength(0);
    expect(made).toEqual([]);
  });

  it("shows no toast for the items of the first inbox", async () => {
    fakeScreen({ focused: true, desktop: true });
    await render(question({}));
    expect(toasts()).toHaveLength(0);
  });

  it("makes no toast and no notification for the chat on screen, opened without its id in the hash", async () => {
    const made = fakeScreen({ focused: true, desktop: true });
    window.location.hash = "#/workspaces/W1";
    shownChat = "C1";
    const { later } = await render(question({}));
    await later(withSecond());
    expect(toasts()).toHaveLength(0);
    expect(made).toEqual([]);
  });

  it("makes no notification for the chat on screen while the page is visible without focus", async () => {
    const made = fakeScreen({ focused: false, desktop: true });
    shownChat = "C1";
    const { later } = await render(question({}));
    await later(withSecond());
    expect(made).toEqual([]);
    expect(toasts()).toHaveLength(0);
  });

  it("shows a toast for an item of another chat than the one on screen", async () => {
    const made = fakeScreen({ focused: true, desktop: true });
    shownChat = "C2";
    const { later } = await render(question({}));
    await later(withSecond());
    expect(toasts()).toHaveLength(1);
    expect(made).toEqual([]);
  });

  it("makes a notification for the chat on screen while the page is hidden", async () => {
    const made = fakeScreen({ focused: false, desktop: true, visible: false });
    shownChat = "C1";
    const { later } = await render(question({}));
    await later(withSecond());
    expect(made).toEqual([NEW_TITLE]);
  });

  it("links the toast to the chat and closes it after 8 seconds", async () => {
    fakeScreen({ focused: true, desktop: true });
    vi.useFakeTimers();
    const { later } = await render(question({}));
    await later(withSecond());
    const open = document.querySelector<HTMLAnchorElement>("li[data-radix-collection-item] a");
    expect(open?.getAttribute("href")).toBe("#/workspaces/W1/chats/C1");
    await act(async () => {
      vi.advanceTimersByTime(8_100);
    });
    expect(toasts()).toHaveLength(0);
  });
});

describe("push support around Home", () => {
  it("reports a focused desktop page, so the server sends no push", async () => {
    fakeScreen({ focused: true, desktop: true });
    const { focus } = await render(question({}));
    expect(focus).toHaveBeenCalledWith("POST", "attention/push/focus", {
      page: expect.any(String),
      focused: true,
    });
  });

  it("reports nothing from a touch screen, which has no desktop toast", async () => {
    fakeScreen({ focused: true, desktop: false });
    const { focus } = await render(question({}));
    expect(focus).not.toHaveBeenCalled();
  });

  it("reports focus again every 30 seconds, and reports blur", async () => {
    fakeScreen({ focused: true, desktop: true });
    vi.useFakeTimers();
    const { focus, unmount } = await render(question({}));
    expect(focus).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    expect(focus).toHaveBeenCalledTimes(2);
    expect(focus).toHaveBeenLastCalledWith("POST", "attention/push/focus", {
      page: expect.any(String),
      focused: true,
    });
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(focus).toHaveBeenLastCalledWith("POST", "attention/push/focus", {
      page: expect.any(String),
      focused: false,
    });
    // The server keeps each report under one page id, so it must stay the same across reports.
    const pageIds = focus.mock.calls.map((call) => (call[2] as { page: string }).page);
    expect(new Set(pageIds).size).toBe(1);
    await unmount();
  });

  it("clears the app badge when Home opens", async () => {
    const clearAppBadge = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clearAppBadge });
    await render(question({}));
    expect(clearAppBadge).toHaveBeenCalled();
  });
});

describe("invalid timestamps on Home", () => {
  it("omits epoch-zero and non-finite timestamps instead of rendering 1969", async () => {
    const now = Date.UTC(2026, 11, 24, 15, 0, 0);
    expect(ago(0, now)).toBe("");
    expect(ago(-1, now)).toBe("");
    expect(ago(Number.NaN, now)).toBe("");
    expect(ago(Number.POSITIVE_INFINITY, now)).toBe("");

    const { container } = await renderInbox({
      items: [
        {
          kind: "notice",
          source: "test-source",
          id: "n-zero",
          at: 0,
          title: "Legacy notice",
          detail: "Check status",
          href: "#/workspaces/W1",
        },
      ],
      interrupted: [],
      running: [],
    });
    const card = container.querySelector("[aria-label='Needs you: Legacy notice']") as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.textContent).toContain("Legacy notice");
    expect(card.textContent).not.toContain("1969");
    expect(card.textContent).not.toContain("1970");
    expect(card.textContent).not.toContain("Invalid Date");
    expect(card.querySelector("[title]")).toBeNull();
  });
});
