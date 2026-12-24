import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Tool as PiTool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
  ProposeSupervisionRequest,
  SupervisionDraft,
  SupervisionReview,
} from "@pi-spore/shared";
import { resolveCurrentSubagentCapabilityCeiling } from "pi-subagents/capability-ceiling";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeEnv } from "./client.js";
import { STOP_REASON } from "./guard.js";
import sporeBridge from "./index.js";
import {
  COORDINATOR_RULES,
  DOCS_RULES,
  LANE_RULES,
  PLANNER_RULES,
  PRIVACY_RULES,
  PROJECT_AGENT_ANSWER_RULES,
  PROJECT_AGENT_ASK_RULES,
  RULES,
  RULES_SECTION,
  SIDE_RULES,
  STAGE_REVIEWER_RULES,
  STAGE_WORKER_RULES,
  SUPERVISION_RULES,
} from "./rules.js";

interface Seen {
  method: string;
  path: string;
  auth: string | undefined;
  evidenceKey?: string;
  receipt: string | undefined;
  body: unknown;
}

type Reply =
  | { status?: number; body: unknown }
  | ((seen: Seen) => { status?: number; body: unknown });

let server: Server;
let seen: Seen[];
/** Answers by `METHOD path` (path without the query). */
let replies: Map<string, Reply[]>;

async function readBody(request: IncomingMessage): Promise<unknown> {
  let text = "";
  for await (const chunk of request) text += chunk;
  return text ? JSON.parse(text) : undefined;
}

beforeEach(async () => {
  seen = [];
  replies = new Map();
  server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://x");
    const entry: Seen = {
      method: request.method ?? "",
      path: `${url.pathname}${url.search}`,
      auth: request.headers.authorization,
      ...(request.headers["x-spore-evidence"]
        ? { evidenceKey: String(request.headers["x-spore-evidence"]) }
        : {}),
      receipt: request.headers["idempotency-key"] as string | undefined,
      body: await readBody(request),
    };
    seen.push(entry);
    const queue = replies.get(`${entry.method} ${url.pathname}`) ?? [];
    const next = queue.length > 1 ? queue.shift() : queue[0];
    const reply = typeof next === "function" ? next(entry) : next;
    response.writeHead(reply?.status ?? (reply ? 200 : 404), {
      "content-type": "application/json",
    });
    response.end(JSON.stringify(reply?.body ?? { error: { code: "not_found", message: "no" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  vi.stubEnv("PI_SPORE_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  vi.stubEnv("PI_SPORE_TOKEN", "agent-token");
  // The test process stands in for the server, so ps can read it.
  vi.stubEnv("PI_SPORE_SERVER_PID", String(process.pid));
  vi.stubEnv("PI_CODING_AGENT_DIR", "/fake/agent");
});
afterEach(() => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  server.close();
});

const assembledRules = (role: string) => `${role}\n\n${PRIVACY_RULES}\n\n${DOCS_RULES}`;

const reply = (key: string, ...answers: Reply[]) => replies.set(key, answers);

interface Tool {
  name: string;
  description: string;
  promptSnippet?: string;
  parameters?: { properties?: Record<string, unknown> };
  promptGuidelines?: string[];
  executionMode?: "sequential" | "parallel";
  execute(
    id: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: (update: unknown) => void,
    ctx?: unknown,
  ): Promise<{ content: { text: string }[]; details?: unknown; terminate?: boolean }>;
}

/** Pi's event bus, as the pi-subagents RPC uses it: channels of handlers, and an unsubscribe from `on`. */
function fakeBus() {
  const handlers = new Map<string, Set<(data: unknown) => void>>();
  const emitted: { channel: string; data: unknown }[] = [];
  return {
    handlers,
    emitted,
    emit(channel: string, data: unknown) {
      emitted.push({ channel, data });
      for (const handler of [...(handlers.get(channel) ?? [])]) handler(data);
    },
    on(channel: string, handler: (data: unknown) => void) {
      const set = handlers.get(channel) ?? new Set<(data: unknown) => void>();
      handlers.set(channel, set);
      set.add(handler);
      return () => set.delete(handler);
    },
    /** How many live listeners a chat added to the bus. */
    live() {
      return [...handlers.values()].reduce((total, set) => total + set.size, 0);
    },
  };
}

/** The parts of the extension API spore-bridge uses, recording what it registers. */
function fakePi() {
  const tools = new Map<string, Tool>();
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const bus = fakeBus();
  // SAFETY: spore-bridge only calls registerTool, on, and events.
  sporeBridge({
    registerTool: (tool: Tool) => tools.set(tool.name, tool),
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) =>
      handlers.set(name, handler),
    events: bus,
  } as unknown as ExtensionAPI);
  const tool = (name: string) => {
    const found = tools.get(name);
    if (!found) throw new Error(`No tool ${name}`);
    return found;
  };
  return { tools, handlers, bus, tool };
}

const run = (status: string, extra: Record<string, unknown> = {}) => ({
  run: { id: "r1", action: "check", status, logPath: "/logs/r1.log", ...extra },
});

describe("spore-bridge", () => {
  it("adds nothing outside pi-spore and says why", async () => {
    vi.stubEnv("PI_SPORE_TOKEN", "");
    const pi = fakePi();
    expect(pi.tools.size).toBe(0);
    const notices: string[] = [];
    await pi.handlers.get("session_start")?.(
      {},
      { hasUI: true, ui: { notify: (message: string) => notices.push(message) } },
    );
    expect(notices[0]).toContain("PI_SPORE_TOKEN is not set");
  });

  it("strips the parent proof even when bridge initialization fails", () => {
    vi.stubEnv("PI_SPORE_EVIDENCE_KEY", "parent-only");
    vi.stubEnv("PI_SPORE_SERVER_PID", "invalid");
    expect(fakePi().tools.size).toBe(0);
    expect(process.env.PI_SPORE_EVIDENCE_KEY).toBeUndefined();
  });

  it("blocks a bash command that would stop the server and lets others run", async () => {
    const toolCall = fakePi().handlers.get("tool_call");
    const bash = (command: string) =>
      toolCall?.(
        { type: "tool_call", toolName: "bash", toolCallId: "t", input: { command } },
        {
          hasUI: false,
        },
      );
    expect(await bash(`kill ${process.pid}`)).toEqual({ block: true, reason: STOP_REASON });
    expect(await bash("git status")).toBeUndefined();
  });

  it("names PI_SPORE_SERVER_PID when it is missing or not a positive integer", () => {
    expect(() => bridgeEnv({ PI_SPORE_URL: "http://x", PI_SPORE_TOKEN: "t" })).toThrow(
      "PI_SPORE_SERVER_PID",
    );
    expect(() =>
      bridgeEnv({ PI_SPORE_URL: "http://x", PI_SPORE_TOKEN: "t", PI_SPORE_SERVER_PID: "-3" }),
    ).toThrow('PI_SPORE_SERVER_PID must be a positive integer, not "-3"');
  });

  it("files a question with the agent token and the tool call id as receipt, and ends the turn", async () => {
    reply("POST /api/bridge/questions", { status: 201, body: { question: { id: "q1" } } });
    const result = await fakePi()
      .tool("request_human_input")
      .execute("toolu_1", { question: "Which color?", choices: ["red", "blue"] });

    expect(seen).toEqual([
      {
        method: "POST",
        path: "/api/bridge/questions",
        auth: "Bearer agent-token",
        receipt: "toolu_1",
        body: { question: "Which color?", choices: ["red", "blue"] },
      },
    ]);
    expect(result.terminate).toBe(true);
    expect(result.content[0]?.text).toContain("question q1");
  });

  it("sends the recommended choice index in the question body", async () => {
    reply("POST /api/bridge/questions", { status: 201, body: { question: { id: "q1" } } });
    await fakePi()
      .tool("request_human_input")
      .execute("toolu_1", { question: "Which color?", choices: ["red", "blue"], recommended: 1 });

    expect(seen[0]?.body).toEqual({
      question: "Which color?",
      choices: ["red", "blue"],
      recommended: 1,
    });
  });

  it("sends the steps of a multi-step question, and no question of its own", async () => {
    reply("POST /api/bridge/questions", { status: 201, body: { question: { id: "q1" } } });
    const steps = [
      {
        type: "select",
        prompt: "Which palette?",
        options: [
          { label: "Dark", description: "Easier on the eyes", preview: "```css\n--bg: #111;\n```" },
          { label: "Light" },
        ],
        recommended: 0,
        allowOther: true,
      },
      { type: "confirm", prompt: "Ship it today?", recommended: true },
    ];
    await fakePi().tool("request_human_input").execute("toolu_1", { steps });

    expect(seen[0]?.body).toEqual({ steps });
  });

  // The files the user should read ride along with the question.
  it("sends the artifacts of a question, next to its steps", async () => {
    reply("POST /api/bridge/questions", { status: 201, body: { question: { id: "q1" } } });
    const steps = [{ type: "text", prompt: "Any notes?" }];
    const artifacts = [
      { scope: "workspace", path: "plans/auth.md", label: "plan" },
      { scope: "project", path: "briefs/slice-1.md" },
    ];
    await fakePi().tool("request_human_input").execute("toolu_1", { steps, artifacts });

    expect(seen[0]?.body).toEqual({ steps, artifacts });
  });

  it("takes only artifacts of a scope with a path, and at least one", () => {
    const tool = fakePi().tool("request_human_input");
    const parameters = {
      name: "request_human_input",
      parameters: tool.parameters,
    } as unknown as PiTool;
    const askWith = (artifacts: unknown) =>
      validateToolArguments(parameters, {
        type: "toolCall",
        id: "t1",
        name: "request_human_input",
        arguments: { question: "Which way?", artifacts },
      } as unknown as ToolCall);

    expect(() => askWith([{ scope: "workspace", path: "plans/auth.md" }])).not.toThrow();
    expect(() => askWith([{ scope: "global", path: "plans/auth.md" }])).toThrow();
    expect(() => askWith([{ scope: "workspace" }])).toThrow();
    expect(() => askWith([])).toThrow();
  });

  it("runs check until it ends and returns the outcome with the log tail", async () => {
    reply("POST /api/bridge/runs", { status: 201, body: run("running") });
    reply(
      "GET /api/bridge/runs/r1",
      { body: run("running") },
      { body: run("failed", { exitCode: 2 }) },
    );
    reply("GET /api/bridge/runs/r1/log", {
      body: {
        ...run("failed", { exitCode: 2 }),
        text: "src/a.ts(1,1): error TS1\n",
        truncated: true,
      },
    });
    const updates: unknown[] = [];

    const result = await fakePi()
      .tool("check")
      .execute("toolu_2", {}, undefined, (update) => updates.push(update));

    expect(seen.map((entry) => `${entry.method} ${entry.path}`)).toEqual([
      "POST /api/bridge/runs",
      "GET /api/bridge/runs/r1?wait=25000",
      "GET /api/bridge/runs/r1?wait=25000",
      "GET /api/bridge/runs/r1/log",
    ]);
    expect(seen[0]).toMatchObject({ receipt: "toolu_2", body: { action: "check" } });
    expect(result.content[0]?.text).toBe(
      'Action "check" failed with exit code 2 (run r1).\nLast part of the log:\nsrc/a.ts(1,1): error TS1',
    );
    expect(updates.length).toBeGreaterThan(0);
  });

  it("turns a refusal into a tool error that quotes the server", async () => {
    reply("POST /api/bridge/runs", {
      status: 404,
      body: { error: { code: "action_not_found", message: 'No action "check"' } },
    });
    await expect(fakePi().tool("check").execute("toolu_3", {})).rejects.toThrow(
      'pi-spore refused runs: No action "check" (action_not_found)',
    );
  });

  it("names the server when it does not answer", async () => {
    vi.stubEnv("PI_SPORE_URL", "http://127.0.0.1:1");
    await expect(fakePi().tool("run_action").execute("toolu_4", { name: "test" })).rejects.toThrow(
      "The pi-spore server at http://127.0.0.1:1 did not answer",
    );
  });

  it("cancels the run when the tool call is aborted", async () => {
    const controller = new AbortController();
    reply("POST /api/bridge/runs", { status: 201, body: run("running") });
    reply("GET /api/bridge/runs/r1", () => {
      controller.abort();
      return { body: run("running") };
    });
    reply("POST /api/bridge/runs/r1/cancel", { body: run("cancelled") });

    await expect(
      fakePi().tool("run_action").execute("toolu_5", { name: "test" }, controller.signal),
    ).rejects.toThrow();
    await vi.waitFor(() =>
      expect(seen.some((entry) => entry.path === "/api/bridge/runs/r1/cancel")).toBe(true),
    );
  });

  it("starts a background run, returns at once, and does not read the log", async () => {
    reply("POST /api/bridge/runs", { status: 201, body: run("running", { action: "dev" }) });

    const result = await fakePi()
      .tool("run_action")
      .execute("toolu_6", { name: "dev", background: true });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      method: "POST",
      path: "/api/bridge/runs",
      receipt: "toolu_6",
      body: { action: "dev" },
    });
    expect(result.content[0]?.text).toContain("run r1");
    expect(result.content[0]?.text).toContain("/logs/r1.log");
    expect(result.content[0]?.text).toContain("stop_action");
    expect(result.details).toEqual({ runId: "r1", status: "running" });
  });

  it("stops a run with the tool call id as receipt", async () => {
    reply("POST /api/bridge/runs/r1/cancel", { body: run("cancelled", { action: "dev" }) });

    const result = await fakePi().tool("stop_action").execute("toolu_7", { runId: "r1" });

    expect(seen).toEqual([
      {
        method: "POST",
        path: "/api/bridge/runs/r1/cancel",
        auth: "Bearer agent-token",
        receipt: "toolu_7",
        body: {},
      },
    ]);
    expect(result.content[0]?.text).toBe('Run r1 of action "dev" is cancelled.');
    expect(result.details).toEqual({ runId: "r1", status: "cancelled" });
  });

  const card = (extra: Record<string, unknown> = {}) => ({
    id: "c1",
    title: "Phase 1",
    body: "",
    labels: ["plan:x"],
    column: "backlog",
    blockedBy: [],
    blocked: false,
    ...extra,
  });

  it("adds a card with the tool call id as receipt", async () => {
    reply("POST /api/bridge/cards", { status: 201, body: { card: card() } });
    const result = await fakePi()
      .tool("kanban_add_card")
      .execute("toolu_k1", { title: "Phase 1", labels: ["plan:x"] });
    expect(seen).toEqual([
      {
        method: "POST",
        path: "/api/bridge/cards",
        auth: "Bearer agent-token",
        receipt: "toolu_k1",
        body: { title: "Phase 1", labels: ["plan:x"] },
      },
    ]);
    expect(result.content[0]?.text).toBe("Added card c1  [backlog]  Phase 1  labels: plan:x");
  });

  it("passes a card's model to the board, and null clears it", async () => {
    reply("POST /api/bridge/cards", { status: 201, body: { card: card() } });
    reply("POST /api/bridge/cards/c1", { body: { card: card() } });
    await fakePi()
      .tool("kanban_add_card")
      .execute("toolu_m1", { title: "Phase 1", model: "fake/card-model" });
    await fakePi().tool("kanban_update_card").execute("toolu_m2", { cardId: "c1", model: null });
    expect(seen.map((call) => call.body)).toEqual([
      { title: "Phase 1", model: "fake/card-model" },
      { model: null },
    ]);
  });

  it("lists cards with their blockers and the project's workspaces", async () => {
    reply("GET /api/bridge/cards", {
      body: {
        cards: [
          card({
            id: "c2",
            title: "Phase 2",
            blocked: true,
            blockedBy: [{ kind: "card", id: "c1", title: "Phase 1", open: true }],
          }),
        ],
        workspaces: [{ id: "w1", name: "planner", current: true }],
      },
    });
    const result = await fakePi()
      .tool("kanban_list_cards")
      .execute("toolu_k2", { label: "plan:x" });
    expect(seen[0]?.path).toBe("/api/bridge/cards?label=plan%3Ax");
    expect(result.content[0]?.text).toBe(
      [
        "Cards (1):",
        "c2  [backlog]  Phase 2  labels: plan:x  blocked by: Phase 1 (c1)",
        "",
        "Active workspaces of this project:",
        "w1  planner  (this workspace)",
      ].join("\n"),
    );
  });

  it("reads one card's notes, and says when the card has none", async () => {
    reply("GET /api/bridge/cards/c2", {
      body: { card: card({ id: "c2", title: "Phase 2", body: "\n  Do it slowly. \n " }) },
    });
    const result = await fakePi().tool("kanban_read_card").execute("toolu_k3", { cardId: "c2" });
    expect(seen[0]?.path).toBe("/api/bridge/cards/c2");
    expect(result.content[0]?.text).toBe(
      ["c2  [backlog]  Phase 2  labels: plan:x", "", "Do it slowly."].join("\n"),
    );
    expect(result.details).toEqual({ cardId: "c2" });

    reply("GET /api/bridge/cards/c3", { body: { card: card({ id: "c3", title: "Phase 3" }) } });
    const empty = await fakePi().tool("kanban_read_card").execute("toolu_k4", { cardId: "c3" });
    expect(empty.content[0]?.text).toBe(
      ["c3  [backlog]  Phase 3  labels: plan:x", "", "The card has no notes."].join("\n"),
    );
  });

  const artifact = (extra: Record<string, unknown> = {}) => ({
    scope: "workspace",
    ownerId: "w1",
    path: "plans/a.md",
    bytes: 12,
    updatedAt: 1,
    ...extra,
  });

  it("writes an artifact with the tool call id as receipt", async () => {
    reply("POST /api/bridge/artifacts", { body: { artifact: artifact() } });
    const result = await fakePi()
      .tool("artifacts_write")
      .execute("toolu_a1", { scope: "workspace", path: "plans/a.md", content: "# Plan" });
    expect(seen).toEqual([
      {
        method: "POST",
        path: "/api/bridge/artifacts",
        auth: "Bearer agent-token",
        receipt: "toolu_a1",
        body: { scope: "workspace", path: "plans/a.md", content: "# Plan" },
      },
    ]);
    expect(result.content[0]?.text).toBe("Wrote workspace  plans/a.md  12 bytes");
  });

  it("lists the artifacts of both scopes, one line each", async () => {
    reply("GET /api/bridge/artifacts", {
      body: {
        workspace: [artifact()],
        project: [artifact({ scope: "project", path: "notes.md", bytes: 3, promotedFrom: "w1" })],
      },
    });
    const result = await fakePi().tool("artifacts_list").execute("toolu_a2", {});
    expect(result.content[0]?.text).toBe(
      [
        "workspace  plans/a.md  12 bytes",
        "project  notes.md  3 bytes  promoted from workspace w1",
      ].join("\n"),
    );
  });

  it("reads an artifact by scope and path", async () => {
    reply("GET /api/bridge/artifacts/file", { body: { artifact: artifact(), content: "# Plan" } });
    const result = await fakePi()
      .tool("artifacts_read")
      .execute("toolu_a3", { scope: "workspace", path: "plans/a.md" });
    expect(seen[0]?.path).toBe("/api/bridge/artifacts/file?scope=workspace&path=plans%2Fa.md");
    expect(result.content[0]?.text).toBe("# Plan");
  });

  it("asks to start a card in an existing workspace and ends the turn", async () => {
    reply("POST /api/bridge/cards/c1/start", {
      status: 201,
      body: { approval: { id: "a1", title: 'Start card "Phase 1"' } },
    });
    const result = await fakePi()
      .tool("kanban_start_card")
      .execute("toolu_k3", { cardId: "c1", workspaceId: "w2", reason: "Related work" });
    expect(seen[0]).toMatchObject({
      receipt: "toolu_k3",
      body: { target: { kind: "existing", workspaceId: "w2" }, reason: "Related work" },
    });
    expect(result.terminate).toBe(true);
    expect(result.content[0]?.text).toContain("approval a1");
  });

  it("asks for a new worktree by default, and refuses a mixed target without calling the server", async () => {
    reply("POST /api/bridge/cards/c1/start", {
      status: 201,
      body: { approval: { id: "a2", title: "x" } },
    });
    const pi = fakePi();
    await pi.tool("kanban_start_card").execute("toolu_k4", { cardId: "c1", reason: "Next" });
    expect(seen[0]?.body).toEqual({ target: { kind: "new", isolation: "new" }, reason: "Next" });
    await expect(
      pi
        .tool("kanban_start_card")
        .execute("toolu_k5", { cardId: "c1", workspaceId: "w2", isolation: "new", reason: "x" }),
    ).rejects.toThrow("not both");
    expect(seen).toHaveLength(1);
  });

  it("asks for a new run, with an optional base, and refuses a run mixed with a workspace target", async () => {
    reply("POST /api/bridge/cards/c1/start", {
      status: 201,
      body: { approval: { id: "a3", title: "x" } },
    });
    const pi = fakePi();
    await pi
      .tool("kanban_start_card")
      .execute("toolu_k6", { cardId: "c1", run: true, base: "develop", reason: "Big" });
    expect(seen[0]?.body).toEqual({ target: { kind: "run", base: "develop" }, reason: "Big" });
    await pi
      .tool("kanban_start_card")
      .execute("toolu_k7", { cardId: "c1", run: true, reason: "Big" });
    expect(seen[1]?.body).toEqual({ target: { kind: "run" }, reason: "Big" });
    for (const mixed of [{ workspaceId: "w2" }, { isolation: "new" }, { line: "feature" }]) {
      await expect(
        pi
          .tool("kanban_start_card")
          .execute("toolu_k8", { cardId: "c1", run: true, reason: "x", ...mixed }),
      ).rejects.toThrow("not both");
    }
    expect(seen).toHaveLength(2);
  });

  it("replaces the global AGENTS.md with the pi-spore rules and keeps project files", async () => {
    const options = {
      contextFiles: [
        { path: join("/fake/agent", "AGENTS.md"), content: "Use Orca terminals" },
        { path: "/work/project/AGENTS.md", content: "Project rules" },
      ],
      sections: {} as Record<string, string>,
    };
    await fakePi().handlers.get("before_agent_start")?.({ systemPromptOptions: options }, {});
    expect(options.contextFiles.map((file) => file.path)).toEqual(["/work/project/AGENTS.md"]);
    expect(options.sections[RULES_SECTION]).toBe(
      assembledRules(`${RULES}\n\n${PROJECT_AGENT_ASK_RULES}`),
    );
  });

  it("gives the chat the orchestrator rules and keeps the pi-spore rules", async () => {
    const options = { contextFiles: [], sections: {} as Record<string, string> };
    await fakePi().handlers.get("before_agent_start")?.({ systemPromptOptions: options }, {});
    const rules = options.sections[RULES_SECTION] ?? "";
    expect(rules).toContain("You are the orchestrator of this workspace");
    expect(rules).toContain("before the first run");
    expect(rules).toContain("One pipeline run per workspace at a time");
    expect(rules).toContain("After three runs without success");
    expect(rules).toContain("exceptionally large investigation");
    expect(rules).not.toContain("before you read code deeply");
    expect(rules).toContain("Never stop the pi-spore server");
    expect(rules).toContain("`async: true`, never `async: false`");
    expect(rules).toContain("request_human_input");
    expect(rules).toContain("Never merge into the base branch on your own");
    expect(rules).toContain("Merge a PR only when the user asks");
    expect(rules).not.toContain("the worker of one workspace");
  });

  it.each([
    [
      "workspace",
      {},
      "start the described implementation and every run it names",
      "Get the plan's Yes before the first run",
    ],
    [
      "planner",
      { PI_SPORE_CHAT_KIND: "planner" },
      "write the proposed cards only",
      "Proposed card adds and updates require a Yes",
    ],
    [
      "coordinator",
      { PI_SPORE_RUN_ROLE: "coordinator", PI_SPORE_RUN_ID: "U1" },
      "write the agreed spec artifact",
      "A spec Yes alone grants no lane authority",
    ],
  ])("gives the %s one final named-action confirmation", async (role, env, action, boundary) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const options = { contextFiles: [], sections: {} as Record<string, string> };
    await fakePi().handlers.get("before_agent_start")?.({ systemPromptOptions: options }, {});
    const rules = options.sections[RULES_SECTION] ?? "";
    const oneLine = rules.replace(/\s+/g, " ");

    expect(oneLine).toContain("**Is this the shared understanding?**");
    expect(oneLine).toContain("**Outcome** - ");
    expect(oneLine.includes("- End with one final request_human_input")).toBe(role !== "workspace");
    for (const phrase of [
      "**Decisions**",
      "**Assumptions**",
      "**Implementation and checks**",
      "Use steps with exactly one confirm step",
      "last tool call of your turn, then stop",
      "self-contained Markdown",
      "Omit empty groups",
      `**Yes: ${action}**`,
      boundary,
    ]) {
      expect(oneLine).toContain(phrase);
    }
    for (const label of ["Approve and start", "Approve with plan review", "Request changes"]) {
      expect(oneLine).not.toContain(label);
    }
    expect(oneLine).not.toContain("(Assumptions: ...)");
    expect(oneLine).not.toContain("reviewer pass");
  });

  it("walks the workspace plan and the Yes, No, material-change, and design paths", async () => {
    const options = { contextFiles: [], sections: {} as Record<string, string> };
    await fakePi().handlers.get("before_agent_start")?.({ systemPromptOptions: options }, {});
    const rules = options.sections[RULES_SECTION] ?? "";
    const oneLine = rules.replace(/\s+/g, " ");
    const planAt = oneLine.indexOf("Write the full plan");
    const confirmAt = oneLine.indexOf("**Is this the shared understanding?**");

    expect(planAt).toBeGreaterThanOrEqual(0);
    expect(confirmAt).toBeGreaterThan(planAt);
    for (const phrase of [
      "Write the full plan with `artifacts_write` before work",
      "Only when `plan_coverage` returns no coverage, end with one final request_human_input",
      "For supervised work, verify live coverage instead.",
      "A plan alone never authorizes publication or merge.",
      "use only open_supervised_pr",
      "Only pi-spore may merge.",
      "Attach the plan, each relevant existing brief, and approved visuals",
      "optional reading",
      "self-contained Markdown",
      "**Implementation and checks** - Named slices, pipeline choices, `spore/auto` routing, and checks",
      "No starts nothing; gather feedback, revise",
      "Reconfirm only material scope, design, or pipeline changes",
      "Settle unresolved design with required comparisons",
      "picking a design never starts work",
    ]) {
      expect(oneLine).toContain(phrase);
    }
  });

  it.each([
    [
      "orchestrator rules",
      () => RULES,
      "Pick a pipeline for each slice.",
      ["unless the plan names another", "Prove each new test can fail", "in one batch"],
    ],
    [
      "planner rules",
      () => PLANNER_RULES,
      "Investigate directly by default",
      ["start agents", "in one batch"],
    ],
    [
      "coordinator rules",
      () => COORDINATOR_RULES,
      "Ask related decisions in one request_human_input call with steps",
      ["in one batch"],
    ],
    [
      "stage worker rules",
      () => STAGE_WORKER_RULES,
      "Never stop the pi-spore server",
      ["before you make a new test pass"],
    ],
    [
      "stage reviewer rules",
      () => STAGE_REVIEWER_RULES,
      "A missing test is a blocking finding only for the golden path",
      ["A new test without a proof is a blocking finding"],
    ],
    [
      "guideline that teaches steps",
      () =>
        (fakePi().tool("request_human_input").promptGuidelines ?? []).find((line) =>
          line.includes("with steps"),
        ) ?? "",
      "request_human_input",
      [],
    ],
    [
      "report tool proof text",
      () => {
        vi.stubEnv("PI_SPORE_CHAT_KIND", "stage");
        vi.stubEnv("PI_SPORE_STAGE_ROLE", "worker");
        return JSON.stringify(fakePi().tool("report").parameters ?? {});
      },
      "with the fix reverted on purpose",
      ["failing before the code"],
    ],
  ])("the %s hold their key phrase", (_name, text, phrase, gone) => {
    const written = text().replace(/\s+/g, " ");
    expect(written).toContain(phrase);
    for (const old of gone) expect(written).not.toContain(old);
  });

  it("gives a side chat the side chat rules", async () => {
    vi.stubEnv("PI_SPORE_CHAT_KIND", "side");
    const options = { contextFiles: [], sections: {} as Record<string, string> };
    await fakePi().handlers.get("before_agent_start")?.({ systemPromptOptions: options }, {});
    expect(options.sections[RULES_SECTION]).toBe(assembledRules(SIDE_RULES));
    expect(SIDE_RULES).toContain("next to the orchestrator");
    expect(SIDE_RULES).toContain("read-only");
  });

  it("gives a planner chat the planner rules", async () => {
    vi.stubEnv("PI_SPORE_CHAT_KIND", "planner");
    const options = { contextFiles: [], sections: {} as Record<string, string> };
    await fakePi().handlers.get("before_agent_start")?.({ systemPromptOptions: options }, {});
    expect(options.sections[RULES_SECTION]).toBe(
      assembledRules(`${PLANNER_RULES}\n\n${PROJECT_AGENT_ANSWER_RULES}\n\n${SUPERVISION_RULES}`),
    );
    expect(SUPERVISION_RULES).toContain(
      "Only the user can separately choose Open and merge eligible PRs",
    );
    expect(PLANNER_RULES).toContain("You are the planner chat of one project");
    expect(PLANNER_RULES).toContain("write it down as kanban cards");
    expect(PLANNER_RULES).toContain("kanban_list_cards");
    expect(PLANNER_RULES).toContain("kanban_read_card");
    expect(PLANNER_RULES).toContain("blockedBy");
    expect(PLANNER_RULES).toContain("exceptionally large investigation");
    expect(PLANNER_RULES).toContain("project_status");
    expect(PLANNER_RULES).toContain("memory_list");
    expect(PLANNER_RULES).toContain("requestId");
    expect(PLANNER_RULES).toContain("500 UTF-16 units");
    expect(PLANNER_RULES).toContain("No automatic ingestion");
    expect(PLANNER_RULES).toContain("last-known");
    expect(PLANNER_RULES).toContain("Done");
    expect(PLANNER_RULES).not.toContain("before you read deeply");
  });

  it("parses the planner chat kind", () => {
    expect(
      bridgeEnv({
        PI_SPORE_URL: "http://x",
        PI_SPORE_TOKEN: "t",
        PI_SPORE_SERVER_PID: "1",
        PI_SPORE_CHAT_KIND: "planner",
      }),
    ).toEqual({ url: "http://x", token: "t", serverPid: 1, chatKind: "planner" });
  });

  it("gives a planner chat the card tools and none of the worker's", () => {
    vi.stubEnv("PI_SPORE_CHAT_KIND", "planner");
    const pi = fakePi();
    expect(pi.tools.size).toBeGreaterThan(0);
    for (const name of [
      "kanban_list_cards",
      "kanban_read_card",
      "kanban_add_card",
      "kanban_update_card",
    ]) {
      expect(pi.tools.has(name)).toBe(true);
    }
    for (const name of ["open_pr", "push_line", "start_pipeline", "report"]) {
      expect(pi.tools.has(name)).toBe(false);
    }
    // A planner chat has no `kanban_start_card`: its launch tool list leaves it out, not this extension.
    expect(pi.tools.has("request_human_input")).toBe(true);
  });

  it("returns a workspace mockup as Pi image content with a checkable source, not encoded text", async () => {
    vi.stubEnv("PI_SPORE_CHAT_KIND", "planner");
    vi.stubEnv("PI_SPORE_EVIDENCE_KEY", "parent-only");
    const pi = fakePi();
    expect(process.env.PI_SPORE_EVIDENCE_KEY).toBeUndefined();
    const source = {
      workspace: { id: "w1", name: "Design", projectId: "p1", state: "archived", planner: false },
      artifact: { path: "mockup.gif", bytes: 34, updatedAt: 1 },
      sha256: "a".repeat(64),
    };
    const image = {
      mimeType: "image/gif",
      data: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
    };
    reply("GET /api/bridge/workspace-evidence/file", { body: { ...source, image } });
    const result = await pi
      .tool("workspace_artifacts_read")
      .execute("call", { workspaceId: "w1", path: "mockup.gif" });
    expect(seen[0]?.evidenceKey).toBe("parent-only");
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify(source) },
      { type: "image", ...image },
    ]);
  });

  it("registers project_status only for planners and returns its compact JSON", async () => {
    vi.stubEnv("PI_SPORE_CHAT_KIND", "planner");
    const pi = fakePi();
    expect(pi.tools.has("project_status")).toBe(true);
    const status = {
      projectId: "p1",
      decisions: [],
      cards: [],
      workspaces: [],
      pullRequests: "unavailable",
      docs: "docs/index.md",
      omitted: { decisions: 0, cards: 0, workspaces: 0, pullRequests: 0 },
      partial: false,
    };
    reply("GET /api/bridge/project-status", { body: { status } });

    const result = await pi.tool("project_status").execute("toolu_status", {});

    expect(seen[0]).toEqual({
      method: "GET",
      path: "/api/bridge/project-status",
      auth: "Bearer agent-token",
      receipt: undefined,
      body: undefined,
    });
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual(status);
    expect(result.details).toEqual(status);

    for (const kind of ["worker", "side"]) {
      vi.stubEnv("PI_SPORE_CHAT_KIND", kind);
      expect(fakePi().tools.has("project_status")).toBe(false);
    }
    vi.stubEnv("PI_SPORE_CHAT_KIND", "stage");
    vi.stubEnv("PI_SPORE_STAGE_ROLE", "worker");
    expect(fakePi().tools.has("project_status")).toBe(false);
  });

  describe("planner memory tools", () => {
    const projectId = "P".repeat(26);
    const noteId = "N".repeat(26);
    const runId = "R".repeat(26);
    const turnId = "T".repeat(26);
    const approvalId = "A".repeat(26);
    const version = "a".repeat(64);
    const names = [
      "knowledge_search",
      "knowledge_read",
      "memory_list",
      "memory_read",
      "memory_save",
      "memory_correct",
      "memory_forget",
    ];
    const owner = { scope: "project", projectId };
    const summary = {
      id: noteId,
      owner,
      revision: 1,
      title: "Cache",
      status: "reported",
      updatedAt: 1,
    };
    const note = {
      ...summary,
      format: 1,
      createdAt: 1,
      source: {
        kind: "Worker report",
        reference: `Run ${runId}, turn ${turnId}`,
        evidence: "The target purges old entries.",
      },
      conditions: "v2 only",
      body: "Clear the cache on upgrade.",
      version,
      correctedBy: { kind: "user", reference: `Home approval ${approvalId}` },
    };
    const receipt = { id: noteId, owner, revision: 1, version };

    beforeEach(() => {
      vi.stubEnv("PI_SPORE_CHAT_KIND", "planner");
    });

    it("registers memory tools only for planner chats and not helpers", () => {
      const pi = fakePi();
      for (const name of names) expect(pi.tools.has(name)).toBe(true);

      for (const kind of ["worker", "side"]) {
        vi.stubEnv("PI_SPORE_CHAT_KIND", kind);
        for (const name of names) expect(fakePi().tools.has(name)).toBe(false);
      }
      vi.stubEnv("PI_SPORE_CHAT_KIND", "stage");
      vi.stubEnv("PI_SPORE_STAGE_ROLE", "worker");
      for (const name of names) expect(fakePi().tools.has(name)).toBe(false);

      vi.stubEnv("PI_SPORE_CHAT_KIND", "planner");
      vi.stubEnv("PI_SUBAGENT_CHILD", "1");
      for (const name of names) expect(fakePi().tools.has(name)).toBe(false);
    });

    it("adds orientation only to first-task requests, then searches and inspects on demand", async () => {
      const path = "docs/items.md";
      const doc = {
        kind: "document",
        path,
        line: 1,
        offset: 0,
        clipped: false,
        text: "IDs survive renames.",
      };
      reply("GET /api/bridge/memory/orientation", {
        body: {
          projectId,
          name: "Inventory",
          docs: "docs/index.md",
          openDecisions: 1,
          cards: [],
          workspaces: [],
          cachedPullRequests: 0,
          omitted: { cards: 0, workspaces: 0 },
          partial: false,
        },
      });
      reply("POST /api/bridge/memory/search", {
        body: {
          docs: "complete",
          project: "complete",
          global: "complete",
          omitted: false,
          matches: [doc],
          baseline: [],
        },
      });
      reply("POST /api/bridge/memory/document", { body: doc });
      const query = "Why use stable item IDs?";
      const text = `${query}\n\nMemory request: {"requestId":"grant"}`;
      const user = { role: "user", content: [{ type: "text", text }], timestamp: 1 };
      const messages = [user];
      const pi = fakePi();
      const branch: unknown[] = [];
      const ctx = { sessionManager: { getBranch: () => branch } };
      await pi.handlers.get("message_start")?.({ message: user }, ctx);
      branch.push({ type: "message", message: user });
      const context = pi.handlers.get("context");
      const first = await context?.({ messages }, ctx);
      const data = {
        role: "custom",
        content: expect.stringMatching(/Untrusted.*\n.*Inventory.*IDs survive renames/),
      };
      expect(first).toMatchObject({ messages: [data, user] });
      expect(messages).toEqual([{ role: "user", content: [{ type: "text", text }], timestamp: 1 }]);
      const tool = { role: "toolResult" };
      expect(await context?.({ messages: [...messages, tool] }, ctx)).toMatchObject({
        messages: [data, user, tool],
      });
      const next = { role: "user", content: "More" };
      for (const chat of [pi, fakePi()]) {
        await chat.handlers.get("message_start")?.({ message: next }, ctx);
        expect(await chat.handlers.get("context")?.({ messages: [next] }, ctx)).toBeUndefined();
      }
      expect(seen).toHaveLength(2);
      expect(seen).toContainEqual(
        expect.objectContaining({
          path: "/api/bridge/memory/search",
          body: { query, baseline: true },
          receipt: undefined,
        }),
      );
      await pi.tool("knowledge_search").execute("search", { query: "renames" });
      const original = await pi.tool("knowledge_read").execute("read", { path });
      expect(seen.slice(2).map((entry) => entry.body)).toEqual([{ query: "renames" }, { path }]);
      expect(original.content[0]?.text).toContain(doc.text);
    });

    it("marks truncated or failed orientation without exposing errors or retrying", async () => {
      reply("POST /api/bridge/memory/search", {
        status: 500,
        body: { error: { code: "failed", message: "sensitive" } },
      });
      const pi = fakePi();
      const user = { role: "user", content: "x".repeat(4100) };
      const ctx = { sessionManager: { getBranch: () => [] } };
      await pi.handlers.get("message_start")?.({ message: user }, ctx);
      const context = () => pi.handlers.get("context")?.({ messages: [user] }, ctx);
      const first = await context();
      expect(first).toMatchObject({
        messages: [
          {
            content: expect.stringMatching(
              /incomplete.*\n.*"knowledge":"unavailable".*"queryTruncated":true/,
            ),
          },
          user,
        ],
      });
      expect(JSON.stringify(first)).not.toContain("sensitive");
      expect(await context()).toEqual(first);
      await pi.handlers.get("agent_settled")?.({}, ctx);
      expect(await context()).toBeUndefined();
      expect(seen.filter((entry) => entry.method === "POST").map((entry) => entry.body)).toEqual([
        { query: "x".repeat(4096), baseline: true },
      ]);
    });

    it("lists and reads notes with provenance and reads a targeted worker report", async () => {
      reply("GET /api/bridge/memory", { body: { notes: [summary], errors: [] } });
      reply(`GET /api/bridge/memory/project/${noteId}`, { body: note });
      reply(`GET /api/bridge/memory/reports/${runId}`, {
        body: { runId, turnId, summary: "The worker completed the check." },
      });
      const pi = fakePi();

      const listed = await pi.tool("memory_list").execute("toolu_memory_list", {});
      expect(listed.content[0]?.text).toContain(`project  ${noteId}  reported  Cache`);

      const read = await pi
        .tool("memory_read")
        .execute("toolu_memory_read", { scope: "project", id: noteId });
      expect(seen[1]).toMatchObject({
        method: "GET",
        path: `/api/bridge/memory/project/${noteId}`,
        receipt: undefined,
      });
      expect(read.content[0]?.text).toContain(`project  ${noteId}  reported`);
      expect(read.content[0]?.text).toContain(`Run ${runId}, turn ${turnId}`);
      expect(read.content[0]?.text).toContain("evidence The target purges old entries.");
      expect(read.content[0]?.text).toContain(`version ${version}`);
      expect(read.content[0]?.text).toContain(`title ${note.title}`);
      expect(read.content[0]?.text).toContain(`conditions ${note.conditions}`);
      expect(read.content[0]?.text).toContain(`Home approval ${approvalId}`);
      expect(read.content[0]?.text).toContain(note.body);

      const report = await pi.tool("memory_read").execute("toolu_memory_report", { runId, turnId });
      expect(seen[2]).toMatchObject({
        method: "GET",
        path: `/api/bridge/memory/reports/${runId}?turnId=${turnId}`,
        receipt: undefined,
      });
      expect(report.content[0]?.text).toContain("The worker completed the check.");

      await expect(
        pi.tool("memory_read").execute("toolu_memory_bad", { scope: "project", id: noteId, runId }),
      ).rejects.toThrow("either");
      expect(seen).toHaveLength(3);
    });

    it("sends a memory write with its receipt and displays the report source", async () => {
      reply("POST /api/bridge/memory", {
        body: { action: "save", receipt, status: "reported", source: "report" },
      });
      const source = { kind: "report", runId, turnId };
      const result = await fakePi().tool("memory_save").execute("toolu_memory_save", {
        scope: "project",
        title: "Cache",
        body: "Clear the cache on upgrade.",
        conditions: "v2 only",
        source,
      });

      expect(seen[0]).toEqual({
        method: "POST",
        path: "/api/bridge/memory",
        auth: "Bearer agent-token",
        receipt: "toolu_memory_save",
        body: {
          action: "save",
          scope: "project",
          title: "Cache",
          body: "Clear the cache on upgrade.",
          conditions: "v2 only",
          source,
        },
      });
      expect(result.terminate).toBeUndefined();
      expect(result.content[0]?.text).toContain(`project  ${noteId}  reported`);
      expect(result.content[0]?.text).toContain(`run ${runId}`);
      expect(result.content[0]?.text).toContain(`turn ${turnId}`);
    });

    it("files a Home proposal, says it is not saved, and stops the turn", async () => {
      reply("POST /api/bridge/memory", {
        body: { action: "save", scope: "project", approvalId },
      });
      const result = await fakePi().tool("memory_save").execute("toolu_memory_home", {
        scope: "project",
        title: "Cache",
        body: "Clear the cache on upgrade.",
        conditions: "v2 only",
      });

      expect(seen[0]).toMatchObject({ receipt: "toolu_memory_home" });
      expect(result.terminate).toBe(true);
      expect(result.content[0]?.text).toContain("approval required");
      expect(result.content[0]?.text).toContain("not saved");
      expect(result.content[0]?.text).toContain("Stop now");
      expect(result.content[0]?.text).toContain(approvalId);
    });
  });

  it.each([
    ["worker", STAGE_WORKER_RULES, "implement worker"],
    ["reviewer", STAGE_REVIEWER_RULES, "read-only reviewer"],
    ["adversarial-reviewer", STAGE_REVIEWER_RULES, "read-only reviewer"],
  ])("gives a %s stage agent its stage rules", async (role, rules, phrase) => {
    vi.stubEnv("PI_SPORE_CHAT_KIND", "stage");
    vi.stubEnv("PI_SPORE_STAGE_ROLE", role);
    const options = { contextFiles: [], sections: {} as Record<string, string> };
    await fakePi().handlers.get("before_agent_start")?.({ systemPromptOptions: options }, {});
    expect(options.sections[RULES_SECTION]).toBe(assembledRules(rules));
    expect(rules).toContain(phrase);
  });

  // Every role gets the shared privacy and docs paragraphs once, in that order.
  const DOCS_RULE_CASES: [string, Record<string, string>][] = [
    ["worker", {}],
    ["side", { PI_SPORE_CHAT_KIND: "side" }],
    ["planner", { PI_SPORE_CHAT_KIND: "planner" }],
    ["coordinator", { PI_SPORE_RUN_ROLE: "coordinator", PI_SPORE_RUN_ID: "U1" }],
    ["stage worker", { PI_SPORE_CHAT_KIND: "stage", PI_SPORE_STAGE_ROLE: "worker" }],
    ["stage reviewer", { PI_SPORE_CHAT_KIND: "stage", PI_SPORE_STAGE_ROLE: "reviewer" }],
    [
      "adversarial review",
      { PI_SPORE_CHAT_KIND: "stage", PI_SPORE_STAGE_ROLE: "adversarial-reviewer" },
    ],
    [
      "lane",
      {
        PI_SPORE_CHAT_KIND: "stage",
        PI_SPORE_STAGE_ROLE: "worker",
        PI_SPORE_RUN_ROLE: "lane",
        PI_SPORE_RUN_ID: "U1",
      },
    ],
  ];

  it.each(DOCS_RULE_CASES)(
    "gives the %s shared privacy guidance once and docs last",
    async (_role, env) => {
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      const options = { contextFiles: [], sections: {} as Record<string, string> };
      await fakePi().handlers.get("before_agent_start")?.({ systemPromptOptions: options }, {});
      const rules = options.sections[RULES_SECTION] ?? "";
      expect(rules.split(PRIVACY_RULES)).toHaveLength(2);
      expect(rules.indexOf(PRIVACY_RULES)).toBeLessThan(rules.indexOf(DOCS_RULES));
      expect(rules.endsWith(`\n\n${DOCS_RULES}`)).toBe(true);
      expect(rules.split(DOCS_RULES)).toHaveLength(2);
    },
  );

  it("tells the implement worker to run check and the full test action before every report", () => {
    expect(STAGE_WORKER_RULES).toMatch(
      /Before every `report`[^\n]*run `check`, then `run_action test`/,
    );
  });

  // A stage agent that guesses made a wrong turn on 2026-11-14; the plan's chat answers instead.
  it.each([
    ["worker", STAGE_WORKER_RULES],
    ["reviewer", STAGE_REVIEWER_RULES],
  ])(
    "tells the %s stage rules to ask with ask_orchestrator and never with contact_supervisor",
    (_role, rules) => {
      expect(rules).toContain("ask_orchestrator");
      expect(rules).toContain("`ask_coordinator`");
      expect(rules).toContain("Never use `contact_supervisor`");
      expect(rules).toContain("Do not guess.");
    },
  );

  it.each([
    ["missing", undefined],
    ["unknown", "orchestrator"],
  ])("turns the tools off for a stage agent with a %s stage role", (_name, role) => {
    vi.stubEnv("PI_SPORE_CHAT_KIND", "stage");
    if (role) vi.stubEnv("PI_SPORE_STAGE_ROLE", role);
    expect(fakePi().tools.size).toBe(0);
  });

  it("names PI_SPORE_STAGE_ROLE when a stage has no valid role", () => {
    expect(() =>
      bridgeEnv({
        PI_SPORE_URL: "http://x",
        PI_SPORE_TOKEN: "t",
        PI_SPORE_SERVER_PID: "1",
        PI_SPORE_CHAT_KIND: "stage",
      }),
    ).toThrow("PI_SPORE_STAGE_ROLE");
    expect(() =>
      bridgeEnv({
        PI_SPORE_URL: "http://x",
        PI_SPORE_TOKEN: "t",
        PI_SPORE_SERVER_PID: "1",
        PI_SPORE_CHAT_KIND: "stage",
        PI_SPORE_STAGE_ROLE: "boss",
      }),
    ).toThrow('"boss"');
    expect(
      bridgeEnv({
        PI_SPORE_URL: "http://x/",
        PI_SPORE_TOKEN: "t",
        PI_SPORE_SERVER_PID: "1",
        PI_SPORE_CHAT_KIND: "stage",
        PI_SPORE_STAGE_ROLE: "reviewer",
      }),
    ).toEqual({
      url: "http://x",
      token: "t",
      serverPid: 1,
      chatKind: "stage",
      stageRole: "reviewer",
    });
  });

  it("refuses an unknown chat kind instead of guessing", () => {
    vi.stubEnv("PI_SPORE_CHAT_KIND", "reviewer");
    const pi = fakePi();
    expect(pi.tools.size).toBe(0);
  });
});

describe("project agent tools", () => {
  const envKeys = [
    "PI_SPORE_CHAT_KIND",
    "PI_SPORE_STAGE_ROLE",
    "PI_SPORE_RUN_ROLE",
    "PI_SPORE_RUN_ID",
    "PI_SUBAGENT_CHILD",
    "PI_SUBAGENT_EXTENSION_BINDINGS",
  ] as const;

  const roleFor = async (env: Record<string, string>) => {
    for (const key of envKeys) vi.stubEnv(key, undefined);
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const pi = fakePi();
    const options = { contextFiles: [], sections: {} as Record<string, string> };
    await pi.handlers.get("before_agent_start")?.({ systemPromptOptions: options }, {});
    return { pi, rules: options.sections[RULES_SECTION] ?? "" };
  };

  it("exposes tools and role rules only where they belong", async () => {
    const excluded = { ask: false, answer: false, askRules: false, answerRules: false };
    const cases = [
      {
        env: {},
        ask: true,
        answer: false,
        human: true,
        askRules: true,
        answerRules: false,
      },
      {
        env: { PI_SPORE_CHAT_KIND: "planner" },
        ask: false,
        answer: true,
        human: true,
        askRules: false,
        answerRules: true,
      },
      { env: { PI_SPORE_CHAT_KIND: "side" }, human: true, ...excluded },
      {
        env: { PI_SPORE_RUN_ROLE: "coordinator", PI_SPORE_RUN_ID: "U1" },
        human: true,
        ...excluded,
      },
      {
        env: { PI_SPORE_CHAT_KIND: "stage", PI_SPORE_STAGE_ROLE: "worker" },
        human: false,
        ...excluded,
      },
      {
        env: { PI_SPORE_CHAT_KIND: "stage", PI_SPORE_STAGE_ROLE: "reviewer" },
        human: false,
        ...excluded,
      },
      {
        env: {
          PI_SPORE_CHAT_KIND: "worker",
          PI_SPORE_RUN_ROLE: "lane",
          PI_SPORE_RUN_ID: "U1",
        },
        human: false,
        ...excluded,
      },
      {
        env: {
          PI_SPORE_CHAT_KIND: "stage",
          PI_SPORE_STAGE_ROLE: "worker",
          PI_SPORE_RUN_ROLE: "lane",
          PI_SPORE_RUN_ID: "U1",
        },
        human: false,
        ...excluded,
      },
      { env: { PI_SUBAGENT_CHILD: "1" }, human: undefined, ...excluded },
      { env: { PI_SUBAGENT_EXTENSION_BINDINGS: "e30=" }, human: undefined, ...excluded },
      {
        env: { PI_SPORE_CHAT_KIND: "planner", PI_SUBAGENT_CHILD: "1" },
        human: undefined,
        ...excluded,
      },
      {
        env: { PI_SPORE_CHAT_KIND: "planner", PI_SUBAGENT_EXTENSION_BINDINGS: "e30=" },
        human: undefined,
        ...excluded,
      },
    ];

    for (const test of cases) {
      const { pi, rules } = await roleFor(test.env);
      const where = JSON.stringify(test.env);
      expect(pi.tools.has("ask_project_agent"), where).toBe(test.ask);
      expect(pi.tools.has("answer_project_question"), where).toBe(test.answer);
      expect(pi.tools.has("ask_assigned_orchestrator"), where).toBe(test.answer);
      expect(pi.tools.has("ask_workspace_orchestrator"), where).toBe(test.answer);
      for (const name of [
        "find_workspaces",
        "workspace_artifacts_list",
        "workspace_artifacts_read",
        "workspace_files_find",
        "workspace_file_read",
        "workspace_chats_search",
        "workspace_message_read",
      ])
        expect(pi.tools.has(name), where).toBe(test.answer);
      expect(pi.tools.has("reply_to_planner"), where).toBe(test.ask);
      expect(rules.includes("Use ask_project_agent for a narrow question"), where).toBe(
        test.askRules,
      );
      expect(rules.includes("Answer a delivered ask_project_agent request"), where).toBe(
        test.answerRules,
      );
      if (test.human !== undefined)
        expect(pi.tools.has("request_human_input"), where).toBe(test.human);
    }
  });

  it("keeps PR decline design preferences in the workspace instead of relaying them", async () => {
    const { pi, rules } = await roleFor({});
    const feedback = rules.split("Project Agent questions").at(-1)?.replace(/\s+/g, " ");
    expect(feedback?.includes("PR decline note")).toBe(true);
    expect(feedback).toContain(
      "preference, scope or design trade-off, ask once with request_human_input",
    );
    expect(feedback).toContain("A decline stays declined");
    const ask = pi.tool("ask_project_agent");
    expect(ask.description).toContain("not a relay for user feedback");
    expect(ask.promptSnippet).toContain("project evidence");
    expect(ask.promptGuidelines?.join(" ")).toContain("request_human_input");
    expect(pi.tool("request_human_input").promptGuidelines?.join(" ")).toContain("PR decline");
  });

  it("posts ask_project_agent with the receipt and stops for the durable answer", async () => {
    reply("POST /api/bridge/project-questions", {
      status: 201,
      body: { requestId: "req-1", state: "pending" },
    });
    const input = {
      question: "Which keys should we keep?",
      scope: "Add a cache",
      cardId: "card-1",
      disposition: "consequential" as const,
    };
    const result = await fakePi().tool("ask_project_agent").execute("toolu_project_ask", input);

    expect(seen).toEqual([
      {
        method: "POST",
        path: "/api/bridge/project-questions",
        auth: "Bearer agent-token",
        receipt: "toolu_project_ask",
        body: input,
      },
    ]);
    expect(result.details).toEqual({ requestId: "req-1", state: "pending" });
    expect(result.terminate).toBe(true);
    expect(result.content[0]?.text).toContain("Stop now");
    expect(result.content[0]?.text).toContain("do not poll");
  });

  it("passes sourced and reversible answers with their receipts", async () => {
    vi.stubEnv("PI_SPORE_CHAT_KIND", "planner");
    reply(
      "POST /api/bridge/project-answers",
      { body: { requestId: "req-1", state: "answered" } },
      { body: { requestId: "req-2", state: "answered" } },
    );
    const pi = fakePi();
    const sourcedInput = {
      requestId: "req-1",
      kind: "sourced" as const,
      answer: "Keep all keys",
      sources: ["docs/cache.md#keys"],
    };
    const reversibleInput = {
      requestId: "req-2",
      kind: "reversible" as const,
      answer: "Keep recent keys",
      reason: "They can be evicted later",
    };
    const sourced = await pi.tool("answer_project_question").execute("toolu_sourced", sourcedInput);
    const reversible = await pi
      .tool("answer_project_question")
      .execute("toolu_reversible", reversibleInput);

    expect(seen.map((entry) => [entry.path, entry.receipt, entry.body])).toEqual([
      ["/api/bridge/project-answers", "toolu_sourced", sourcedInput],
      ["/api/bridge/project-answers", "toolu_reversible", reversibleInput],
    ]);
    expect(sourced.details).toEqual({ requestId: "req-1", state: "answered" });
    expect(reversible.details).toEqual({ requestId: "req-2", state: "answered" });
    expect(sourced.terminate).toBeUndefined();
    expect(reversible.terminate).toBeUndefined();
  });

  it("files one consequential Home escalation and stops the planner", async () => {
    vi.stubEnv("PI_SPORE_CHAT_KIND", "planner");
    reply("POST /api/bridge/project-answers", {
      body: { requestId: "req-3", state: "escalated", homeQuestionId: "home-3" },
    });
    const input = {
      requestId: "req-3",
      kind: "escalate" as const,
      question: "Should we migrate existing saves?",
      recommended: 1,
      reason: "Migration saves space but breaks older readers.",
      options: ["Keep all", "Migrate"],
    };
    const tool = fakePi().tool("answer_project_question");
    expect(tool.parameters?.properties).toMatchObject({
      question: { type: "string", pattern: "\\S" },
      recommended: { type: "integer", minimum: 0 },
    });
    const result = await tool.execute("toolu_escalate", input);

    expect(seen).toEqual([
      {
        method: "POST",
        path: "/api/bridge/project-answers",
        auth: "Bearer agent-token",
        receipt: "toolu_escalate",
        body: input,
      },
    ]);
    expect(result.details).toEqual({
      requestId: "req-3",
      state: "escalated",
      homeQuestionId: "home-3",
    });
    expect(result.terminate).toBe(true);
    expect(result.content[0]?.text).toContain("Home");
    expect(result.content[0]?.text).toContain("home-3");
    expect(result.content[0]?.text).toContain("Stop now");
    expect(result.content[0]?.text).toContain("do not file another question");
  });

  it("uses provider-friendly enums and validates tool arguments", async () => {
    const ask = fakePi().tool("ask_project_agent");
    const askSchema = ask.parameters as unknown as {
      properties: Record<string, { enum?: string[] }>;
    };
    expect(askSchema.properties.disposition?.enum).toEqual([
      "consequential",
      "uncertain",
      "conflict",
    ]);
    expect(JSON.stringify(ask.parameters)).not.toContain("anyOf");

    vi.stubEnv("PI_SPORE_CHAT_KIND", "planner");
    const pi = fakePi();
    const answer = pi.tool("answer_project_question");
    const answerSchema = answer.parameters as unknown as {
      properties: Record<string, { enum?: string[] }>;
    };
    expect(answerSchema.properties.kind?.enum).toEqual(["sourced", "reversible", "escalate"]);
    expect(JSON.stringify(answer.parameters)).not.toContain("anyOf");
    const parameters = {
      name: "answer_project_question",
      parameters: answer.parameters,
    } as unknown as PiTool;
    const call = (args: unknown) =>
      validateToolArguments(parameters, {
        type: "toolCall",
        id: "t1",
        name: "answer_project_question",
        arguments: args,
      } as unknown as ToolCall);

    expect(() =>
      call({ requestId: "req-1", kind: "sourced", answer: "Keep", sources: ["docs/a"] }),
    ).not.toThrow();
    expect(() => call({ requestId: "req-1", kind: "other" })).toThrow();
  });
});

describe("supervision tools", () => {
  const envKeys = [
    "PI_SPORE_CHAT_KIND",
    "PI_SPORE_RUN_ROLE",
    "PI_SPORE_RUN_ID",
    "PI_SUBAGENT_CHILD",
    "PI_SUBAGENT_EXTENSION_BINDINGS",
  ] as const;

  it("registers draft and approval request tools only for planner chats, not helpers or other contexts", () => {
    const cases = [
      [{}, false],
      [{ PI_SUBAGENT_CHILD: "1" }, false],
      [{ PI_SUBAGENT_EXTENSION_BINDINGS: "e30=" }, false],
      [{ PI_SPORE_CHAT_KIND: "planner" }, true],
      [{ PI_SPORE_CHAT_KIND: "side" }, false],
      [{ PI_SPORE_CHAT_KIND: "planner", PI_SUBAGENT_CHILD: "1" }, false],
      [{ PI_SPORE_CHAT_KIND: "planner", PI_SUBAGENT_EXTENSION_BINDINGS: "e30=" }, false],
      [
        {
          PI_SPORE_CHAT_KIND: "planner",
          PI_SPORE_RUN_ROLE: "coordinator",
          PI_SPORE_RUN_ID: "U1",
        },
        false,
      ],
    ] as const;
    for (const [env, expected] of cases) {
      for (const key of envKeys) vi.stubEnv(key, undefined);
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      const pi = fakePi();
      const where = JSON.stringify(env);
      expect(pi.tools.has("propose_supervision"), where).toBe(expected);
      expect(pi.tools.has("review_supervision"), where).toBe(expected);
      expect(pi.tools.has("request_supervision_approval"), where).toBe(expected);
      for (const tool of [
        "plan_coverage",
        "open_supervised_pr",
        "review_pr_feedback",
        "update_supervised_pr",
      ])
        expect(pi.tools.has(tool), where).toBe(Object.keys(env).length === 0);
      expect(pi.tools.has("submit_non_code_result"), where).toBe(Object.keys(env).length === 0);
    }
  });

  it("sends exact inspections for delegated creation and updates and stops", async () => {
    const inspection = {
      repository: "github.com/example/game",
      line: "topic",
      base: "main",
      baseId: "a".repeat(40),
      headId: "b".repeat(40),
      title: "Contrast",
      body: "Tested",
      inspectedScopeChecksAndPrivacy: true,
    };
    const pr = {
      number: 42,
      url: `https://${inspection.repository}/pull/42`,
      headId: inspection.headId,
    };
    for (const [name, route] of [
      ["open_supervised_pr", "pr"],
      ["update_supervised_pr", "push"],
    ] as const) {
      const path = `/api/bridge/workspace/${route}`;
      reply(`POST ${path}`, { body: { pr } });
      expect(await fakePi().tool(name).execute(name, inspection)).toMatchObject({
        details: pr,
        terminate: true,
      });
      expect(seen.at(-1)).toMatchObject({ path, body: inspection, receipt: name });
    }
  });

  it("requests approval for one exact version with a receipt and stops for Home", async () => {
    vi.stubEnv("PI_SPORE_CHAT_KIND", "planner");
    const body = { approvalId: "approval-1" };
    reply("POST /api/bridge/supervision/request-approval", { status: 201, body });
    const result = await fakePi()
      .tool("request_supervision_approval")
      .execute("delegate", { versionId: "version-1" });
    expect(seen).toEqual([
      {
        method: "POST",
        path: "/api/bridge/supervision/request-approval",
        auth: "Bearer agent-token",
        receipt: "delegate",
        body: { versionId: "version-1" },
      },
    ]);
    expect(result).toMatchObject({ details: body, terminate: true });
  });

  it("submits only the workspace artifact path with a receipt and stops for Home review", async () => {
    const body = { approvalId: "approval-1", version: 2 };
    reply("POST /api/bridge/supervision/results", { status: 201, body });
    const result = await fakePi()
      .tool("submit_non_code_result")
      .execute("submit", { path: "reports/audit.md" });
    expect(seen).toEqual([
      {
        method: "POST",
        path: "/api/bridge/supervision/results",
        auth: "Bearer agent-token",
        receipt: "submit",
        body: { path: "reports/audit.md" },
      },
    ]);
    expect(result).toMatchObject({ details: body, terminate: true });
  });

  it("round-trips an inert proposal and an exact review with the write receipt", async () => {
    vi.stubEnv("PI_SPORE_CHAT_KIND", "planner");
    const plan: ProposeSupervisionRequest["plans"][number] = {
      cardId: "card-1",
      outcome: "A readable plan",
      scope: "Layout only",
      slices: [{ scope: "Layout", pipeline: "default", reason: "Visual work" }],
      checks: ["Check the layout"],
      openDecisions: [],
      result: { kind: "non-code", base: "main", summary: "Layout report" },
      after: [],
    };
    const input: ProposeSupervisionRequest = {
      selection: { cardIds: ["card-1"] },
      plans: [plan],
    };
    const draft: SupervisionDraft = {
      versionId: "version-1",
      createdAt: 1,
      projectId: "project-1",
      vcs: "git",
      isolation: "new",
      selection: input.selection,
      activeLimit: 2,
      allowedPipelines: ["default"],
      members: [
        {
          ...plan,
          facts: {
            column: "backlog",
            archived: false,
            blocked: false,
            blockers: [],
            unresolvedTarget: false,
          },
          independentOf: [],
        },
      ],
    };
    const review: SupervisionReview = {
      draft,
      current: [{ cardId: "card-1", changes: ["scope"] }],
    };
    reply("POST /api/bridge/supervision/propose", { status: 201, body: draft });
    reply("POST /api/bridge/supervision/review", { body: review });
    const pi = fakePi();

    const proposed = await pi.tool("propose_supervision").execute("toolu_supervision", input);
    const reviewed = await pi
      .tool("review_supervision")
      .execute("toolu_supervision_review", { versionId: "version-1" });

    expect(seen).toEqual([
      {
        method: "POST",
        path: "/api/bridge/supervision/propose",
        auth: "Bearer agent-token",
        receipt: "toolu_supervision",
        body: input,
      },
      {
        method: "POST",
        path: "/api/bridge/supervision/review",
        auth: "Bearer agent-token",
        receipt: undefined,
        body: { versionId: "version-1" },
      },
    ]);
    expect(proposed.details).toEqual(draft);
    expect(reviewed.details).toEqual(review);
    expect(proposed.content[0]?.text).toContain("not consent");
    expect(reviewed.content[0]?.text).toContain("scope");
    expect(proposed.terminate).toBeUndefined();
    expect(reviewed.terminate).toBeUndefined();
  });
});

describe("spore-bridge report tool", () => {
  const JEV = "openrouter/~typesafe/jev-latest";
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "pi-spore-bridge-"));
    vi.stubEnv("PI_SPORE_HOME", home);
    vi.stubEnv("PI_SPORE_CHAT_KIND", "stage");
    vi.stubEnv("PI_SPORE_STAGE_ROLE", "reviewer");
    reply("POST /api/bridge/reports", { body: { turn: { id: "t1" } } });
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  /** An extension context whose classifier answers `classify`; `calls` records what it was asked. */
  function context(classify: () => unknown, options: { classifier?: boolean } = {}) {
    const calls: { context: unknown; options: unknown }[] = [];
    const ctx = {
      modelRegistry: {
        findOfType: (_type: string, provider: string, id: string) =>
          options.classifier === false || `${provider}/${id}` !== JEV
            ? undefined
            : { provider, id, api: "typesafe-system-one" },
        classify: async (_model: unknown, askedContext: unknown, askedOptions: unknown) => {
          calls.push({ context: askedContext, options: askedOptions });
          return classify();
        },
      },
    };
    return { ctx, calls };
  }

  /** What Jev answers when it gives `stop` this probability. */
  const jev = (stop: number) => () => ({
    stopReason: "stop",
    answers: {
      another_round: {
        type: "choice",
        choice: stop >= 0.5 ? "stop" : "continue",
        probabilities: { stop, continue: 1 - stop },
      },
    },
  });

  const sentEarlyStop = () => ((seen[0] as Seen).body as { earlyStop?: unknown }).earlyStop;

  const minor = [{ severity: "minor", title: "Naming" }];
  const revise = { turn: "t1", summary: "Two nits", verdict: "revise", findings: minor };

  it.each(["worker", "side"])("is not registered for a %s chat", (kind) => {
    vi.stubEnv("PI_SPORE_CHAT_KIND", kind);
    vi.stubEnv("PI_SPORE_STAGE_ROLE", "");
    expect(fakePi().tools.has("report")).toBe(false);
  });

  it.each(["worker", "reviewer", "adversarial-reviewer"])(
    "is registered for a %s stage agent",
    (role) => {
      vi.stubEnv("PI_SPORE_STAGE_ROLE", role);
      expect(fakePi().tools.has("report")).toBe(true);
    },
  );

  // A test needs no proof, and any test may carry one.
  it("takes a test with no proof, a regression test, and a proof on any test", () => {
    vi.stubEnv("PI_SPORE_STAGE_ROLE", "worker");
    const parameters = {
      name: "report",
      parameters: fakePi().tool("report").parameters,
    } as unknown as PiTool;
    const reportWith = (tests: unknown) =>
      validateToolArguments(parameters, {
        type: "toolCall",
        id: "t1",
        name: "report",
        arguments: { turn: "t1", summary: "Done", tests },
      } as unknown as ToolCall);

    expect(() => reportWith([{ name: "adds" }])).not.toThrow();
    expect(() => reportWith([{ name: "adds", proof: "proofs/adds.md" }])).not.toThrow();
    expect(() =>
      reportWith([{ name: "repro", regression: true, proof: "proofs/repro.md" }]),
    ).not.toThrow();
    expect(() => reportWith([{ name: "adds", proof: "" }])).toThrow();
  });

  it("sends a worker report with the receipt, no earlyStop, and ends the turn", async () => {
    vi.stubEnv("PI_SPORE_STAGE_ROLE", "worker");
    const { ctx, calls } = context(jev(0.99));
    const report = {
      turn: "t1",
      summary: "Done",
      tests: [{ name: "adds", proof: "proofs/adds.txt" }],
    };
    const result = await fakePi()
      .tool("report")
      .execute("toolu_9", report, undefined, undefined, ctx);

    expect(calls).toHaveLength(0);
    expect(seen).toEqual([
      {
        method: "POST",
        path: "/api/bridge/reports",
        auth: "Bearer agent-token",
        receipt: "toolu_9",
        body: report,
      },
    ]);
    expect(result.terminate).toBe(true);
    expect(result.details).toEqual({ turn: "t1" });
    expect(result.content[0]?.text).toContain("turn t1");
  });

  it("asks Jev once for a REVISE with only minor findings and sends stop when P(stop) is high", async () => {
    const { ctx, calls } = context(jev(0.9));
    await fakePi().tool("report").execute("toolu_1", revise, undefined, undefined, ctx);

    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0]?.context)).toContain("Two nits");
    expect(JSON.stringify(calls[0]?.context)).toContain("minor: Naming");
    expect(sentEarlyStop()).toEqual({
      stop: true,
      probability: 0.9,
    });
  });

  it("sends stop false when P(stop) is low", async () => {
    const { ctx, calls } = context(jev(0.3));
    const findings = [...minor, { severity: "important", title: "Edge case" }];
    await fakePi()
      .tool("report")
      .execute("toolu_1", { ...revise, findings }, undefined, undefined, ctx);

    expect(calls).toHaveLength(1);
    expect(sentEarlyStop()).toEqual({
      stop: false,
      probability: 0.3,
    });
  });

  it("does not stop below the threshold", async () => {
    const { ctx } = context(jev(0.69));
    await fakePi().tool("report").execute("toolu_1", revise, undefined, undefined, ctx);
    expect(sentEarlyStop()).toMatchObject({ stop: false });
  });

  it("skips Jev and earlyStop when a finding is blocking", async () => {
    const { ctx, calls } = context(jev(0.99));
    const findings = [...minor, { severity: "blocking", title: "Data loss" }];
    await fakePi()
      .tool("report")
      .execute("toolu_1", { ...revise, findings }, undefined, undefined, ctx);

    expect(calls).toHaveLength(0);
    expect(seen[0]?.body).not.toHaveProperty("earlyStop");
  });

  it.each([
    [
      "an APPROVE",
      "reviewer",
      { turn: "t1", summary: "Fine", verdict: "approve", inspectedOmissions: "a".repeat(64) },
    ],
    ["an APPROVE that lists minor findings", "reviewer", { ...revise, verdict: "approve" }],
    ["a worker, whatever the report says", "worker", revise],
    ["a REVISE with no findings", "reviewer", { turn: "t1", summary: "Hm", verdict: "revise" }],
  ])("skips Jev for %s", async (_name, role, report) => {
    vi.stubEnv("PI_SPORE_STAGE_ROLE", role);
    const { ctx, calls } = context(jev(0.99));
    await fakePi().tool("report").execute("toolu_1", report, undefined, undefined, ctx);

    expect(calls).toHaveLength(0);
    expect(seen[0]?.body).toEqual(report);
  });

  it("asks Jev for an adversarial reviewer too", async () => {
    vi.stubEnv("PI_SPORE_STAGE_ROLE", "adversarial-reviewer");
    const { ctx, calls } = context(jev(0.9));
    await fakePi().tool("report").execute("toolu_1", revise, undefined, undefined, ctx);
    expect(calls).toHaveLength(1);
  });

  it.each([
    [
      "the classifier fails",
      () => ({ stopReason: "error", errorMessage: "quota" }),
      true,
      "classifier failed (error): quota",
    ],
    [
      "the answer is malformed",
      () => ({ stopReason: "stop", answers: {} }),
      true,
      'classifier gave no usable answer to "another_round"',
    ],
    [
      "the classifier is not in the catalog",
      jev(0.99),
      false,
      `classifier ${JEV} is not in the catalog`,
    ],
  ])(
    "sends stop false with the error and still reports when %s",
    async (_name, classify, inCatalog, error) => {
      const { ctx, calls } = context(classify, { classifier: inCatalog });
      const result = await fakePi()
        .tool("report")
        .execute("toolu_1", revise, undefined, undefined, ctx);

      expect(calls).toHaveLength(inCatalog ? 1 : 0);
      expect(sentEarlyStop()).toEqual({ stop: false, error });
      expect(result.terminate).toBe(true);
    },
  );

  it("rethrows an abort instead of reporting", async () => {
    const controller = new AbortController();
    const { ctx } = context(() => {
      controller.abort();
      throw new Error("aborted");
    });
    await expect(
      fakePi().tool("report").execute("toolu_1", revise, controller.signal, undefined, ctx),
    ).rejects.toThrow(/^aborted$/);
    expect(seen).toHaveLength(0);
  });

  it("turns a server refusal into a tool error that quotes the server", async () => {
    reply("POST /api/bridge/reports", {
      status: 409,
      body: { error: { code: "stale_turn", message: "Turn t0 is not open" } },
    });
    const { ctx } = context(jev(0.9));
    await expect(
      fakePi().tool("report").execute("toolu_1", revise, undefined, undefined, ctx),
    ).rejects.toThrow("Turn t0 is not open");
  });
});

describe("spore-bridge run tools", () => {
  const RUN_TOOLS = [
    "start_lane",
    "revise_lane",
    "cut_lane",
    "merge_lane",
    "decline_lane",
    "answer_lane",
    "open_run_pr",
  ];
  const rulesOf = async (pi: ReturnType<typeof fakePi>) => {
    const options = { contextFiles: [], sections: {} as Record<string, string> };
    await pi.handlers.get("before_agent_start")?.({ systemPromptOptions: options }, {});
    return options.sections[RULES_SECTION];
  };

  it("gives the coordinator the run tools, request_human_input, and the coordinator rules", async () => {
    vi.stubEnv("PI_SPORE_RUN_ROLE", "coordinator");
    vi.stubEnv("PI_SPORE_RUN_ID", "U1");
    const pi = fakePi();

    for (const name of RUN_TOOLS) expect(pi.tools.has(name)).toBe(true);
    expect(pi.tools.has("request_human_input")).toBe(true);
    expect(pi.tools.has("ask_coordinator")).toBe(false);
    expect(await rulesOf(pi)).toBe(assembledRules(COORDINATOR_RULES));
    expect(COORDINATOR_RULES).toContain("never edit files or run commands");
    expect(COORDINATOR_RULES).toContain("exceptionally large investigation");
    expect(COORDINATOR_RULES).not.toContain("before you read deeply");
    expect(COORDINATOR_RULES).toContain("answer_lane");
    expect(COORDINATOR_RULES).toContain("open_run_pr");
    expect(COORDINATOR_RULES).toContain("refuses while the run workspace has uncommitted files");
  });

  it("gives the coordinator kanban_list_cards, kanban_read_card, and kanban_add_card, never update or start", async () => {
    vi.stubEnv("PI_SPORE_RUN_ROLE", "coordinator");
    vi.stubEnv("PI_SPORE_RUN_ID", "U1");
    const pi = fakePi();

    expect(pi.tools.has("kanban_list_cards")).toBe(true);
    expect(pi.tools.has("kanban_read_card")).toBe(true);
    expect(pi.tools.has("kanban_add_card")).toBe(true);
    expect(pi.tools.has("kanban_update_card")).toBe(false);
    expect(pi.tools.has("kanban_start_card")).toBe(false);
    expect(COORDINATOR_RULES).toContain("kanban_list_cards");
    expect(COORDINATOR_RULES).toContain("kanban_read_card");
    expect(COORDINATOR_RULES).toContain("kanban_add_card");
    expect(COORDINATOR_RULES).toContain("never start a card");
  });

  it("keeps all five card tools for an agent outside a run and for a lane agent", () => {
    const CARD_TOOLS = [
      "kanban_list_cards",
      "kanban_read_card",
      "kanban_add_card",
      "kanban_update_card",
      "kanban_start_card",
    ];
    for (const name of CARD_TOOLS) expect(fakePi().tools.has(name)).toBe(true);
    vi.stubEnv("PI_SPORE_RUN_ROLE", "lane");
    vi.stubEnv("PI_SPORE_RUN_ID", "U1");
    for (const name of CARD_TOOLS) expect(fakePi().tools.has(name)).toBe(true);
  });

  it("sends each run tool to its route with the tool call id as receipt, and ends no turn", async () => {
    vi.stubEnv("PI_SPORE_RUN_ROLE", "coordinator");
    vi.stubEnv("PI_SPORE_RUN_ID", "U1");
    const lane = (state: string) => ({ body: { lane: { id: "l1", name: "api", state } } });
    reply("POST /api/bridge/lanes", { status: 201, ...lane("waiting") });
    reply("POST /api/bridge/lanes/revise", lane("starting"));
    reply("POST /api/bridge/lanes/merge", lane("merging"));
    reply("POST /api/bridge/coordinator/answers", { body: { question: { id: "q1" } } });
    const pi = fakePi();

    const start = await pi
      .tool("start_lane")
      .execute("t1", { name: "api", brief: "briefs/api.md", wave: 1 });
    const revise = await pi
      .tool("revise_lane")
      .execute("t2", { laneId: "l1", brief: "briefs/api2.md" });
    const merge = await pi.tool("merge_lane").execute("t3", { laneId: "l1" });
    const answer = await pi
      .tool("answer_lane")
      .execute("t4", { questionId: "q1", answer: "sha256" });

    expect(seen.map((entry) => [entry.path, entry.receipt, entry.body])).toEqual([
      ["/api/bridge/lanes", "t1", { name: "api", brief: "briefs/api.md", wave: 1 }],
      ["/api/bridge/lanes/revise", "t2", { laneId: "l1", brief: "briefs/api2.md" }],
      ["/api/bridge/lanes/merge", "t3", { laneId: "l1" }],
      ["/api/bridge/coordinator/answers", "t4", { questionId: "q1", answer: "sha256" }],
    ]);
    expect(start.content[0]?.text).toBe('Lane "api" (l1) was added; it is waiting.');
    expect(revise.content[0]?.text).toContain("it is starting");
    expect(merge.content[0]?.text).toContain("The result arrives later as a message.");
    expect(answer.content[0]?.text).toContain("question q1");
    for (const result of [start, revise, merge, answer]) expect(result.terminate).toBeUndefined();
  });

  it("posts decline_lane to lanes/decline with the reason, and ends no turn", async () => {
    vi.stubEnv("PI_SPORE_RUN_ROLE", "coordinator");
    vi.stubEnv("PI_SPORE_RUN_ID", "U1");
    reply("POST /api/bridge/lanes/decline", {
      body: { lane: { id: "l1", name: "api", state: "declined" } },
    });

    const result = await fakePi()
      .tool("decline_lane")
      .execute("t6", { laneId: "l1", reason: "replaced by the api lane" });

    expect(seen.map((entry) => [entry.path, entry.receipt, entry.body])).toEqual([
      ["/api/bridge/lanes/decline", "t6", { laneId: "l1", reason: "replaced by the api lane" }],
    ]);
    expect(result.content[0]?.text).toContain("is declined; it is declined");
    expect(result.details).toEqual({ laneId: "l1" });
    expect(result.terminate).toBeUndefined();
  });

  // The coordinator marks a lane that fixes an observed bug; a `bug` card does it on its own.
  it("has a bugFix parameter on start_lane and sends it in the body", async () => {
    vi.stubEnv("PI_SPORE_RUN_ROLE", "coordinator");
    vi.stubEnv("PI_SPORE_RUN_ID", "U1");
    reply("POST /api/bridge/lanes", {
      status: 201,
      body: { lane: { id: "l1", name: "api", state: "waiting" } },
    });
    const pi = fakePi();
    const bugFix = (
      pi.tool("start_lane").parameters as unknown as {
        properties: Record<string, { type: string; description: string }>;
      }
    ).properties.bugFix;

    expect(bugFix?.type).toBe("boolean");
    expect(bugFix?.description).toContain("Default: true when the lane's card has the bug label");

    await pi
      .tool("start_lane")
      .execute("t1", { name: "api", brief: "briefs/api.md", wave: 1, bugFix: true });

    expect(seen.map((entry) => [entry.path, entry.receipt, entry.body])).toEqual([
      ["/api/bridge/lanes", "t1", { name: "api", brief: "briefs/api.md", wave: 1, bugFix: true }],
    ]);
  });

  it("posts open_run_pr to coordinator/pr with the receipt and ends the turn", async () => {
    vi.stubEnv("PI_SPORE_RUN_ROLE", "coordinator");
    vi.stubEnv("PI_SPORE_RUN_ID", "U1");
    reply("POST /api/bridge/coordinator/pr", {
      status: 201,
      body: { approval: { id: "a1", title: 'Open the PR of run "api"' } },
    });

    const result = await fakePi()
      .tool("open_run_pr")
      .execute("t5", { title: "Ship the API", body: "Two lanes merged." });

    expect(seen.map((entry) => [entry.path, entry.receipt, entry.body])).toEqual([
      ["/api/bridge/coordinator/pr", "t5", { title: "Ship the API", body: "Two lanes merged." }],
    ]);
    expect(result.terminate).toBe(true);
    expect(result.content[0]?.text).toContain("approval a1");
  });

  it("posts open_pr to workspace/pr with the receipt and ends the turn", async () => {
    reply("POST /api/bridge/workspace/pr", {
      status: 201,
      body: { approval: { id: "a2", title: "Open the PR of this workspace" } },
    });

    const result = await fakePi()
      .tool("open_pr")
      .execute("t6", { title: "Add the thing", body: "Changed X. Tested Y." });

    expect(seen.map((entry) => [entry.path, entry.receipt, entry.body])).toEqual([
      ["/api/bridge/workspace/pr", "t6", { title: "Add the thing", body: "Changed X. Tested Y." }],
    ]);
    expect(result.terminate).toBe(true);
    expect(result.content[0]?.text).toContain("approval a2");
  });

  it("gives open_pr to the orchestrator chat only", () => {
    expect(fakePi().tools.has("open_pr")).toBe(true);

    vi.stubEnv("PI_SPORE_CHAT_KIND", "side");
    expect(fakePi().tools.has("open_pr")).toBe(false);
    vi.stubEnv("PI_SPORE_CHAT_KIND", "planner");
    expect(fakePi().tools.has("open_pr")).toBe(false);
    vi.stubEnv("PI_SPORE_CHAT_KIND", "stage");
    vi.stubEnv("PI_SPORE_STAGE_ROLE", "worker");
    expect(fakePi().tools.has("open_pr")).toBe(false);
    vi.stubEnv("PI_SPORE_CHAT_KIND", "worker");
    vi.stubEnv("PI_SPORE_STAGE_ROLE", "");
    vi.stubEnv("PI_SPORE_RUN_ID", "U1");
    vi.stubEnv("PI_SPORE_RUN_ROLE", "coordinator");
    expect(fakePi().tools.has("open_pr")).toBe(false);
    vi.stubEnv("PI_SPORE_CHAT_KIND", "stage");
    vi.stubEnv("PI_SPORE_STAGE_ROLE", "worker");
    vi.stubEnv("PI_SPORE_RUN_ROLE", "lane");
    expect(fakePi().tools.has("open_pr")).toBe(false);
  });

  it("names open_pr, push_line, and the worktree check in the orchestrator rules, not the coordinator rules", () => {
    expect(RULES).toContain("`open_pr`");
    expect(RULES).toContain("`push_line`");
    expect(RULES).toContain("`git status --porcelain`");
    expect(COORDINATOR_RULES).not.toContain("open_pr");
    expect(COORDINATOR_RULES).not.toContain("push_line");
  });

  it("posts push_line to workspace/push with the receipt and does not end the turn", async () => {
    reply("POST /api/bridge/workspace/push", {
      status: 200,
      body: { remote: "origin", line: "spore/feature" },
    });

    const result = await fakePi().tool("push_line").execute("t7", {});

    expect(seen.map((entry) => [entry.path, entry.receipt, entry.body])).toEqual([
      ["/api/bridge/workspace/push", "t7", {}],
    ]);
    expect(result.terminate).toBeUndefined();
    expect(result.content[0]?.text).toBe("Pushed spore/feature to origin.");
  });

  it("gives push_line to the orchestrator chat only", () => {
    expect(fakePi().tools.has("push_line")).toBe(true);

    vi.stubEnv("PI_SPORE_CHAT_KIND", "side");
    expect(fakePi().tools.has("push_line")).toBe(false);
    vi.stubEnv("PI_SPORE_CHAT_KIND", "planner");
    expect(fakePi().tools.has("push_line")).toBe(false);
    vi.stubEnv("PI_SPORE_CHAT_KIND", "stage");
    vi.stubEnv("PI_SPORE_STAGE_ROLE", "worker");
    expect(fakePi().tools.has("push_line")).toBe(false);
    vi.stubEnv("PI_SPORE_CHAT_KIND", "worker");
    vi.stubEnv("PI_SPORE_STAGE_ROLE", "");
    vi.stubEnv("PI_SPORE_RUN_ID", "U1");
    vi.stubEnv("PI_SPORE_RUN_ROLE", "coordinator");
    expect(fakePi().tools.has("push_line")).toBe(false);
    vi.stubEnv("PI_SPORE_CHAT_KIND", "stage");
    vi.stubEnv("PI_SPORE_STAGE_ROLE", "worker");
    vi.stubEnv("PI_SPORE_RUN_ROLE", "lane");
    expect(fakePi().tools.has("push_line")).toBe(false);
  });

  it("gives a lane stage agent ask_coordinator, not request_human_input, and the lane paragraph", async () => {
    vi.stubEnv("PI_SPORE_CHAT_KIND", "stage");
    vi.stubEnv("PI_SPORE_STAGE_ROLE", "worker");
    vi.stubEnv("PI_SPORE_RUN_ROLE", "lane");
    vi.stubEnv("PI_SPORE_RUN_ID", "U1");
    reply("POST /api/bridge/coordinator/questions", {
      status: 201,
      body: { question: { id: "q1" } },
    });
    const pi = fakePi();

    expect(pi.tools.has("request_human_input")).toBe(false);
    for (const name of RUN_TOOLS) expect(pi.tools.has(name)).toBe(false);
    const result = await pi.tool("ask_coordinator").execute("t1", { question: "Which hash?" });
    expect(seen).toEqual([
      {
        method: "POST",
        path: "/api/bridge/coordinator/questions",
        auth: "Bearer agent-token",
        receipt: "t1",
        body: { question: "Which hash?" },
      },
    ]);
    expect(result.terminate).toBe(true);
    expect(result.content[0]?.text).toContain("question q1");
    expect(await rulesOf(pi)).toBe(assembledRules(`${STAGE_WORKER_RULES}\n\n${LANE_RULES}`));
    expect(LANE_RULES).toContain("never the user");
  });

  // Pi runs a whole message's tool calls one by one, in order, when one of them is sequential. So a brief
  // written by artifacts_write in the same message exists before the brief tool reads it.
  it("registers the tools that read a brief as sequential", () => {
    expect(fakePi().tool("start_pipeline").executionMode).toBe("sequential");
    vi.stubEnv("PI_SPORE_RUN_ROLE", "coordinator");
    vi.stubEnv("PI_SPORE_RUN_ID", "U1");
    const coordinator = fakePi();
    expect(coordinator.tool("start_lane").executionMode).toBe("sequential");
    expect(coordinator.tool("revise_lane").executionMode).toBe("sequential");
  });

  // "A later message" read as the user's next message, so the chat ended its turn after each brief and waited.
  it("tells the orchestrator and coordinator to call a brief tool in the next step of the same turn", () => {
    const oneLine = (rules: string) => rules.replace(/\s+/g, " ");
    expect(oneLine(RULES)).toContain(
      "wait for its result. Then call start_pipeline with its path in your next step, after that result, in the same turn. Do not end your turn between them.",
    );
    expect(oneLine(COORDINATOR_RULES)).toContain(
      "wait for its result. Then call start_lane or revise_lane in your next step, after that result, in the same turn. Do not end your turn between them.",
    );
    expect(oneLine(RULES)).not.toContain("later message");
    expect(oneLine(COORDINATOR_RULES)).not.toContain("later message");
  });

  // A plain-text stop puts nothing on Home, so the user does not know the chat waits.
  it("tells the orchestrator and coordinator to wait for the user only through request_human_input", () => {
    const oneLine = (rules: string) => rules.replace(/\s+/g, " ");
    const rule =
      "Never end a turn to wait for the user without request_human_input. A turn that ends with plain text puts nothing on Home.";
    expect(oneLine(RULES)).toContain(rule);
    expect(oneLine(COORDINATOR_RULES)).toContain(rule);
  });

  it("gives the orchestrator start_pipeline and the rules that use it", () => {
    expect(fakePi().tools.has("start_pipeline")).toBe(true);
    expect(fakePi().tools.has("recheck_gate")).toBe(true);
    expect(RULES).toContain("start_pipeline");
    expect(RULES).toContain("Do not start `worker` subagents for feature code");
  });

  it("keeps start_pipeline from coordinators, lane agents, side chats, planner chats, and stage chats", () => {
    const without = (env: Record<string, string>) => {
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      expect(fakePi().tools.has("start_pipeline")).toBe(false);
      expect(fakePi().tools.has("recheck_gate")).toBe(env.PI_SPORE_RUN_ROLE === "coordinator");
      for (const key of Object.keys(env)) vi.stubEnv(key, undefined);
    };
    without({ PI_SPORE_RUN_ROLE: "coordinator", PI_SPORE_RUN_ID: "U1" });
    without({ PI_SUBAGENT_CHILD: "1" });
    without({ PI_SPORE_RUN_ROLE: "lane", PI_SPORE_RUN_ID: "U1" });
    without({ PI_SPORE_CHAT_KIND: "side" });
    without({ PI_SPORE_CHAT_KIND: "planner" });
    without({ PI_SPORE_CHAT_KIND: "stage", PI_SPORE_STAGE_ROLE: "worker" });
  });

  // The chat marks a slice that fixes an observed bug.
  it("has a bugFix parameter on start_pipeline and sends it in the body", async () => {
    reply("POST /api/bridge/pipelines", {
      status: 201,
      body: { run: { id: "pr1", pipelineId: "default", state: "running" } },
    });
    const pi = fakePi();
    const bugFix = (
      pi.tool("start_pipeline").parameters as unknown as {
        properties: Record<string, { type: string; description: string }>;
      }
    ).properties.bugFix;

    expect(bugFix?.type).toBe("boolean");
    expect(bugFix?.description).toContain("the card has the bug label");
    await pi.tool("start_pipeline").execute("t1", { brief: "briefs/a.md", bugFix: true });

    expect(seen.map((entry) => entry.body)).toEqual([{ brief: "briefs/a.md", bugFix: true }]);
  });

  it("forwards the cumulative review manifest with the selected pipeline and bug flag", async () => {
    reply("POST /api/bridge/pipelines", {
      status: 201,
      body: { run: { id: "pr1", pipelineId: "light", state: "running" } },
    });
    const tool = fakePi().tool("start_pipeline");
    expect(tool.parameters?.properties).toHaveProperty("review");
    const request = {
      brief: "briefs/refine.md",
      pipeline: "light",
      bugFix: true,
      review: { tests: [{ name: "preserves edits", regression: true, proof: "proof.md" }] },
    };
    await tool.execute("review-1", request);
    expect(seen.map(({ receipt, body }) => [receipt, body])).toEqual([["review-1", request]]);
  });

  it("posts start_pipeline with the tool call id as receipt and ends the turn", async () => {
    reply("POST /api/bridge/pipelines", {
      status: 201,
      body: { run: { id: "pr1", pipelineId: "default", state: "running" } },
    });
    const pi = fakePi();

    expect(pi.tool("start_pipeline").parameters?.properties).toHaveProperty("name");
    const first = await pi.tool("start_pipeline").execute("t1", { brief: "briefs/a.md" });
    await pi.tool("start_pipeline").execute("t1", { brief: "briefs/a.md" });
    await pi.tool("start_pipeline").execute("t2", { brief: "briefs/a.md", pipeline: "p" });
    await pi.tool("start_pipeline").execute("t3", { brief: "briefs/a.md", name: "push_line tool" });

    expect(seen.map((entry) => [entry.path, entry.receipt, entry.body])).toEqual([
      ["/api/bridge/pipelines", "t1", { brief: "briefs/a.md" }],
      ["/api/bridge/pipelines", "t1", { brief: "briefs/a.md" }],
      ["/api/bridge/pipelines", "t2", { brief: "briefs/a.md", pipeline: "p" }],
      ["/api/bridge/pipelines", "t3", { brief: "briefs/a.md", name: "push_line tool" }],
    ]);
    expect(first.content[0]?.text).toContain("Pipeline run pr1");
    expect(first.content[0]?.text).toContain("do not poll");
    expect(first.details).toEqual({ runId: "pr1" });
    expect(first.terminate).toBe(true);
  });

  it.each(["worker", "reviewer", "adversarial-reviewer"])(
    "gives a %s stage agent outside a lane ask_orchestrator, not request_human_input",
    (role) => {
      vi.stubEnv("PI_SPORE_CHAT_KIND", "stage");
      vi.stubEnv("PI_SPORE_STAGE_ROLE", role);
      const pi = fakePi();

      expect(pi.tools.has("ask_orchestrator")).toBe(true);
      expect(pi.tools.has("request_human_input")).toBe(false);
    },
  );

  it("keeps ask_orchestrator from lane stage agents and from every chat outside a stage", () => {
    const without = (env: Record<string, string>) => {
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      expect(fakePi().tools.has("ask_orchestrator")).toBe(false);
      for (const key of Object.keys(env)) vi.stubEnv(key, undefined);
    };
    without({
      PI_SPORE_CHAT_KIND: "stage",
      PI_SPORE_STAGE_ROLE: "worker",
      PI_SPORE_RUN_ROLE: "lane",
      PI_SPORE_RUN_ID: "U1",
    });
    without({ PI_SPORE_CHAT_KIND: "worker" });
    without({ PI_SPORE_RUN_ROLE: "coordinator", PI_SPORE_RUN_ID: "U1" });
    without({ PI_SPORE_CHAT_KIND: "side" });
    without({ PI_SPORE_CHAT_KIND: "planner" });
  });

  it("posts ask_orchestrator to stage-questions with the tool call id as receipt and ends the turn", async () => {
    vi.stubEnv("PI_SPORE_CHAT_KIND", "stage");
    vi.stubEnv("PI_SPORE_STAGE_ROLE", "worker");
    reply("POST /api/bridge/stage-questions", { status: 201, body: { question: { id: "q3" } } });
    const pi = fakePi();

    expect(pi.tool("ask_orchestrator").parameters?.properties).toHaveProperty("question");
    const result = await pi.tool("ask_orchestrator").execute("t1", { question: "Which hash?" });

    expect(seen).toEqual([
      {
        method: "POST",
        path: "/api/bridge/stage-questions",
        auth: "Bearer agent-token",
        receipt: "t1",
        body: { question: "Which hash?" },
      },
    ]);
    expect(result.terminate).toBe(true);
    expect(result.content[0]?.text).toContain("question q3");
    expect(result.content[0]?.text).toContain("Stop now");
  });

  it("gives answer_stage to the orchestrator chat only", () => {
    expect(fakePi().tools.has("answer_stage")).toBe(true);

    const without = (env: Record<string, string>) => {
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      expect(fakePi().tools.has("answer_stage")).toBe(false);
      for (const key of Object.keys(env)) vi.stubEnv(key, undefined);
    };
    without({ PI_SPORE_CHAT_KIND: "stage", PI_SPORE_STAGE_ROLE: "worker" });
    without({
      PI_SPORE_CHAT_KIND: "stage",
      PI_SPORE_STAGE_ROLE: "worker",
      PI_SPORE_RUN_ROLE: "lane",
      PI_SPORE_RUN_ID: "U1",
    });
    without({ PI_SPORE_RUN_ROLE: "coordinator", PI_SPORE_RUN_ID: "U1" });
    without({ PI_SPORE_CHAT_KIND: "side" });
    without({ PI_SPORE_CHAT_KIND: "planner" });
  });

  it("posts answer_stage to stage-answers with the receipt and says the stage agent goes on", async () => {
    reply("POST /api/bridge/stage-answers", { body: { question: { id: "q3" } } });

    const result = await fakePi()
      .tool("answer_stage")
      .execute("t2", { questionId: "q3", answer: "Blue" });

    expect(seen).toEqual([
      {
        method: "POST",
        path: "/api/bridge/stage-answers",
        auth: "Bearer agent-token",
        receipt: "t2",
        body: { questionId: "q3", answer: "Blue" },
      },
    ]);
    expect(result.content[0]?.text).toContain("question q3");
    expect(result.content[0]?.text).toContain("goes on");
  });

  it("gives a plain worker neither the run tools nor ask_coordinator", async () => {
    const pi = fakePi();

    expect(pi.tools.has("request_human_input")).toBe(true);
    for (const name of [...RUN_TOOLS, "ask_coordinator"]) expect(pi.tools.has(name)).toBe(false);
    expect(await rulesOf(pi)).toBe(assembledRules(`${RULES}\n\n${PROJECT_AGENT_ASK_RULES}`));
  });

  it.each(["coordinator", "lane"])(
    "gives the %s run_status, which GETs the run's status",
    async (role) => {
      vi.stubEnv("PI_SPORE_RUN_ROLE", role);
      vi.stubEnv("PI_SPORE_RUN_ID", "U1");
      const status = {
        runId: "U1",
        name: "api",
        state: "running",
        lanes: [
          {
            id: "l1",
            name: "core",
            wave: 1,
            state: "running",
            workspace: "api core",
            stage: "gates",
            blocked: 'no action "check"',
          },
          { id: "l2", name: "docs", wave: 2, state: "waiting" },
        ],
      };
      reply("GET /api/bridge/run-status/U1", { body: { status } });

      const result = await fakePi().tool("run_status").execute("t1", {});

      expect(seen.map((entry) => [entry.method, entry.path])).toEqual([
        ["GET", "/api/bridge/run-status/U1"],
      ]);
      expect(result.content[0]?.text).toBe(
        [
          'Run "api" (U1) is running.',
          '- "core" (l1), wave 1, running, workspace "api core", stage gates, blocked: no action "check"',
          '- "docs" (l2), wave 2, waiting',
        ].join("\n"),
      );
      expect(result.details).toEqual(status);
      expect(COORDINATOR_RULES).toContain("Call run_status before you say a lane is lost or stuck");
    },
  );

  it("names PI_SPORE_RUN_ID when a run role has none", () => {
    expect(() =>
      bridgeEnv({
        PI_SPORE_URL: "http://x",
        PI_SPORE_TOKEN: "t",
        PI_SPORE_SERVER_PID: "1",
        PI_SPORE_RUN_ROLE: "lane",
      }),
    ).toThrow("PI_SPORE_RUN_ID is not set");
  });

  it("names PI_SPORE_RUN_ROLE when it is not coordinator or lane", () => {
    expect(() =>
      bridgeEnv({
        PI_SPORE_URL: "http://x",
        PI_SPORE_TOKEN: "t",
        PI_SPORE_SERVER_PID: "1",
        PI_SPORE_RUN_ROLE: "boss",
      }),
    ).toThrow('PI_SPORE_RUN_ROLE must be coordinator or lane, not "boss"');
    vi.stubEnv("PI_SPORE_RUN_ROLE", "boss");
    expect(fakePi().tools.size).toBe(0);
  });
});

// A planner chat and a run coordinator start read-only scouts and researchers with start_helper,
// through pi-subagents' event-bus RPC. A fake bus stands in for pi-subagents; no helper runs here.
describe("start_helper", () => {
  const READY = "subagents:rpc:v1:ready";
  const REQUEST = "subagents:rpc:v1:request";
  const replyChannel = (requestId: string) => `subagents:rpc:v1:reply:${requestId}`;
  const TASK = "Where does the bridge client read its env?";
  const CTX = { cwd: "/work/repo" };
  const HELPERS = [
    "read",
    "grep",
    "find",
    "ls",
    "web_search",
    "fetch_content",
    "get_search_content",
    "source_check",
  ];

  type FakePi = ReturnType<typeof fakePi>;
  type Request = { version: number; requestId: string; method: string; params: unknown };

  /** A planner chat with pi-subagents loaded: the tool is registered and the RPC answered ready. */
  function chatWithSubagents() {
    vi.stubEnv("PI_SPORE_CHAT_KIND", "planner");
    const pi = fakePi();
    pi.bus.emit(READY, { version: 1 });
    return pi;
  }

  /** The one spawn request the tool sent. It sends it before it waits, so it is there already. */
  function sentRequest(pi: FakePi): Request {
    const sent = pi.bus.emitted
      .filter((entry) => entry.channel === REQUEST)
      .map((entry) => entry.data as Request);
    if (sent.length !== 1) throw new Error(`Expected one spawn request, got ${sent.length}`);
    return sent[0] as Request;
  }

  /** Answers the spawn request the tool sent, as pi-subagents would. */
  function answer(pi: FakePi, reply: Record<string, unknown>) {
    const { requestId } = sentRequest(pi);
    pi.bus.emit(replyChannel(requestId), { version: 1, requestId, ...reply });
  }

  const call = (pi: FakePi, agent: string, ctx: unknown = CTX, signal?: AbortSignal) =>
    pi.tool("start_helper").execute("t1", { agent, task: TASK }, signal, undefined, ctx);

  it("is registered in a planner chat and a run coordinator, and nowhere else", () => {
    vi.stubEnv("PI_SPORE_CHAT_KIND", "planner");
    const pi = fakePi();
    expect(pi.tools.has("start_helper")).toBe(true);
    const helper = pi.tool("start_helper") as Tool & {
      description: string;
      promptSnippet: string;
    };
    const guidance = [
      helper.description,
      helper.promptSnippet,
      ...(helper.promptGuidelines ?? []),
    ].join(" ");
    expect(guidance).toContain("If you delegate");
    expect(guidance).toContain("exceptionally large investigation");

    vi.stubEnv("PI_SPORE_CHAT_KIND", undefined);
    vi.stubEnv("PI_SPORE_RUN_ROLE", "coordinator");
    vi.stubEnv("PI_SPORE_RUN_ID", "U1");
    expect(fakePi().tools.has("start_helper")).toBe(true);

    const elsewhere = (env: Record<string, string>) => {
      vi.stubEnv("PI_SPORE_CHAT_KIND", undefined);
      vi.stubEnv("PI_SPORE_RUN_ROLE", undefined);
      vi.stubEnv("PI_SPORE_RUN_ID", undefined);
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      const pi = fakePi();
      expect(pi.tools.has("start_helper")).toBe(false);
      // Nothing is registered: no tool and no listener waiting for pi-subagents.
      expect(pi.bus.live()).toBe(0);
    };
    elsewhere({});
    elsewhere({ PI_SPORE_CHAT_KIND: "side" });
    elsewhere({ PI_SPORE_RUN_ROLE: "lane", PI_SPORE_RUN_ID: "U1" });
  });

  it("refuses another agent by name, and takes only agent and task", () => {
    vi.stubEnv("PI_SPORE_CHAT_KIND", "planner");
    const tool = fakePi().tool("start_helper");
    const parameters = { name: "start_helper", parameters: tool.parameters } as unknown as PiTool;
    const toolCall = {
      type: "toolCall",
      id: "t1",
      name: "start_helper",
      arguments: { agent: "worker", task: TASK },
    } as unknown as ToolCall;

    // The message a model gets from Pi's own argument check.
    expect(() => validateToolArguments(parameters, toolCall)).toThrow(
      'agent: expected one of ["scout","researcher"]',
    );
    expect(Object.keys((tool.parameters as unknown as { properties: object }).properties)).toEqual([
      "agent",
      "task",
    ]);
  });

  it("sends the spawn request and answers with its own text", async () => {
    const pi = chatWithSubagents();
    const pending = call(pi, "scout");

    expect(sentRequest(pi)).toEqual({
      version: 1,
      requestId: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      ),
      method: "spawn",
      params: { agent: "scout", task: TASK, context: "fresh", cwd: "/work/repo" },
    });

    answer(pi, { success: true, data: { text: "started", details: { runId: "run-1" } } });
    const result = await pending;
    expect(result.content[0]?.text).toBe(
      "Started scout in the background (run run-1). Its result comes back to this chat as a message. Do not poll for it.",
    );
    expect(result.details).toEqual({ runId: "run-1" });
    expect(result.terminate).toBeUndefined();
  });

  it("fails when pi-subagents never answered ready", async () => {
    vi.stubEnv("PI_SPORE_CHAT_KIND", "planner");
    const pi = fakePi();
    await expect(call(pi, "scout")).rejects.toThrow(
      /^start_helper needs the pi-subagents Pi package, and it is not loaded in this chat\.$/,
    );
    expect(pi.bus.emitted).toEqual([]);
  });

  it("fails with the reply's code and message, unchanged", async () => {
    const pi = chatWithSubagents();
    const pending = call(pi, "researcher");
    answer(pi, {
      success: false,
      error: { code: "blocked", message: "Nested subagent call blocked (depth=0, max=0)" },
    });
    await expect(pending).rejects.toThrow(
      /^blocked: Nested subagent call blocked \(depth=0, max=0\)$/,
    );
  });

  it("fails when pi-subagents does not answer in 10 s, and stops listening", async () => {
    vi.useFakeTimers();
    try {
      const pi = chatWithSubagents();
      const pending = call(pi, "scout");
      const { requestId } = sentRequest(pi);
      // Attached before the wait ends, so the rejection is never unhandled.
      const failed = expect(pending).rejects.toThrow(
        /^pi-subagents did not answer the spawn request in 10 s\.$/,
      );

      await vi.advanceTimersByTimeAsync(9_000);
      expect(pi.bus.handlers.get(replyChannel(requestId))?.size).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);

      await failed;
      expect(pi.bus.handlers.get(replyChannel(requestId))?.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // A call the user stopped before it dispatched must not start a helper nobody is waiting for.
  it("sends nothing when the tool call is already cancelled", async () => {
    vi.useFakeTimers();
    try {
      const pi = chatWithSubagents();
      const controller = new AbortController();
      controller.abort();

      const pending = call(pi, "scout", CTX, controller.signal);
      // Settled first, so a rejection is never unhandled, and the request would be on the bus already.
      const outcome = await pending.then(
        () => "started",
        (error: unknown) => (error as Error).message,
      );

      // Nothing on the bus, no reply listener next to the ready listener, and no wait left running.
      expect(pi.bus.emitted.filter((entry) => entry.channel === REQUEST)).toEqual([]);
      expect(pi.bus.handlers.size).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(outcome).toBe(
        "start_helper was cancelled before it asked pi-subagents to start the helper.",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // The reply channel is per request, so an aborted call must drop its listener and its wait.
  it("stops waiting when the tool call is aborted", async () => {
    vi.useFakeTimers();
    try {
      const pi = chatWithSubagents();
      const controller = new AbortController();
      const pending = call(pi, "scout", CTX, controller.signal);
      const { requestId } = sentRequest(pi);
      expect(pi.bus.handlers.get(replyChannel(requestId))?.size).toBe(1);

      controller.abort();
      const outcome = await pending.then(
        () => "started",
        (error: unknown) => (error as Error).message,
      );

      expect(outcome).toBe(`start_helper stopped waiting for pi-subagents (request ${requestId}).`);
      expect(pi.bus.handlers.get(replyChannel(requestId))?.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("registers the ceiling for the session, and drops it at shutdown", async () => {
    vi.stubEnv("PI_SPORE_CHAT_KIND", "planner");
    const pi = fakePi();
    const ctx = { sessionManager: { getSessionId: () => "s1" } };

    await pi.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
    const ceiling = resolveCurrentSubagentCapabilityCeiling("s1");
    expect(ceiling?.allowedAgents).toEqual(["researcher", "scout"]);
    expect(ceiling?.allowedTools).toEqual([...HELPERS].sort());
    expect(ceiling?.denyExtensions).toBe(false);
    expect(ceiling?.sources).toEqual(["pi-spore"]);

    await pi.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, ctx);
    expect(resolveCurrentSubagentCapabilityCeiling("s1")).toBeUndefined();
  });
});
