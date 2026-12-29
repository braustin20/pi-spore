import { Client, type Transport } from "@modelcontextprotocol/client";
import type { AgentsModuleOptions, Workbench } from "@pi-spore/mod-agents/server";
import { type Artifacts, ArtifactsKey } from "@pi-spore/mod-artifacts/server";
import type { TestServer } from "@pi-spore/server-core/testing";
import type { Approval, Card } from "@pi-spore/shared";
import extension from "@pi-spore/spore-bridge/extension";
import type { WorkbenchTool } from "@pi-spore/spore-bridge/workbench";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  getRun,
  setUp,
  start,
  tearDown,
  userPipeline,
  withReview,
  workspace,
} from "./pipelines-testing.js";
import { getRun as coordinatorRun, createRun } from "./runs-testing.js";
import { asAgent, json } from "./testing.js";

beforeEach(setUp);
afterEach(async () => {
  vi.unstubAllEnvs();
  await tearDown();
});

type Prompt = { wire: Workbench; id: string; finish(): void };

function synthetic() {
  const prompts = new Map<string, ReturnType<typeof Promise.withResolvers<Prompt>>>();
  const next = (role: string) => {
    const pending = prompts.get(role) ?? Promise.withResolvers<Prompt>();
    prompts.set(role, pending);
    return pending;
  };
  const runtime: NonNullable<AgentsModuleOptions["runtime"]> = {
    id: "synthetic",
    capabilities: ["mcp"],
    operations: { select: async (_, provider, id) => ({ provider, id }) },
    async roleDefaults() {
      return {};
    },
    async history() {
      return {
        messages: [{ role: "assistant", provider: "fake", model: "local" }],
        branch: ["reply"],
      };
    },
    async launch({ agent, context, bridgeToken }, emit) {
      expect(bridgeToken).toBeUndefined();
      expect(context.env).toBeUndefined();
      let alive = true;
      return {
        get alive() {
          return alive;
        },
        async ready() {
          return { ref: `synthetic:${agent.id}` };
        },
        async prompt({ workbench }) {
          if (!workbench) throw new Error("No workbench");
          emit({ kind: "started" });
          next(agent.role).resolve({
            wire: workbench,
            id: agent.id,
            finish: () => emit({ kind: "finished", outcome: "completed" }),
          });
          return "started";
        },
        async cancel() {
          emit({ kind: "finished", outcome: "cancelled" });
        },
        async stop() {
          alive = false;
          emit({ kind: "exit", reason: "stopped" });
        },
      };
    },
  };
  return {
    runtime,
    async take(role: string) {
      const prompt = await next(role).promise;
      prompts.delete(role);
      return prompt;
    },
  };
}

async function connect(wire: Workbench) {
  const client = new Client({ name: "synthetic", version: "1" });
  let last = "";
  const transport: Transport = {
    async start() {},
    async close() {
      this.onclose?.();
    },
    async send(request) {
      last = JSON.stringify(request);
      const result = await wire(last);
      if (result) this.onmessage?.(JSON.parse(result));
    },
  };
  await client.connect(transport);
  const { tools } = await client.listTools();
  return {
    instructions: client.getInstructions(),
    names: tools.map((tool) => tool.name).sort(),
    call: (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args }),
    replay: async () => JSON.parse(String(await wire(last))),
  };
}

function piReviewer(server: TestServer, agentId: string, workspaceId: string) {
  vi.stubEnv("PI_SPORE_URL", server.url);
  vi.stubEnv("PI_SPORE_TOKEN", server.agentTokens.issue({ agentId, workspaceId, readOnly: true }));
  vi.stubEnv("PI_SPORE_CHAT_KIND", "stage");
  vi.stubEnv("PI_SPORE_STAGE_ROLE", "reviewer");
  vi.stubEnv("PI_SPORE_SERVER_PID", "1");
  const tools = new Map<string, WorkbenchTool>();
  extension({
    registerTool: (tool: WorkbenchTool) => tools.set(tool.name, tool),
    on() {},
  } as unknown as Parameters<typeof extension>[0]);
  return {
    names: [...tools.keys()].sort(),
    call: (name: string, id: string, args: object) => {
      const tool = tools.get(name);
      if (!tool) throw new Error("Not registered");
      return tool.execute(id, args, undefined, undefined);
    },
  };
}

const prompt = async (server: TestServer, id: string) =>
  json(await server.request("POST", `/api/agents/${id}/prompt`, { message: "Start" }));
const write = { scope: "workspace", path: "brief.md", content: "Build a widget" };

it.each(["MCP", "Pi"])(
  "accepts one %s review through the shared pipeline and only replays its receipt",
  async (path) => {
    const fake = synthetic();
    const server = await start({ runtime: fake.runtime });
    const owner = await workspace(server, "review");
    userPipeline(server.paths.root, "p", withReview());
    await prompt(server, owner.agentId);
    const chat = await fake.take("orchestrator");
    const parent = await connect(chat.wire);
    expect((await parent.call("artifacts_write", write)).isError).not.toBe(true);
    await expect(
      parent.call("start_pipeline", { brief: write.path, pipeline: "p", workspaceId: "other" }),
    ).rejects.toThrow();
    const started = await parent.call("start_pipeline", { brief: write.path, pipeline: "p" });
    expect(started._meta).toEqual({ "pi-spore/terminate": true });
    chat.finish();
    const runId = /Pipeline run (\S+)/.exec(JSON.stringify(started.content))?.[1];
    if (!runId) throw new Error("No pipeline run");
    const worker = await fake.take("worker");
    const implement = await connect(worker.wire);
    const task = (await getRun(server, runId)).turns[0];
    expect((await implement.call("report", { turn: task?.id, summary: "Done" })).isError).not.toBe(
      true,
    );
    worker.finish();
    const initial = await fake.take("reviewer");
    const asking = await connect(initial.wire);
    expect((await asking.call("ask_orchestrator", { question: "Which behavior?" }))._meta).toEqual({
      "pi-spore/terminate": true,
    });
    initial.finish();
    const question = (await getRun(server, runId)).turns[1]?.question;
    expect(question?.askedAgentId).toBe(owner.agentId);
    const answerer = await fake.take("orchestrator");
    const answer = await connect(answerer.wire);
    expect(
      (await answer.call("answer_stage", { questionId: question?.id, answer: "As specified" }))
        .isError,
    ).not.toBe(true);
    answerer.finish();
    const reviewer = await fake.take("reviewer");
    expect(reviewer.id).toBe(initial.id);
    expect((await asking.replay()).error).toBeDefined();
    const review = await connect(reviewer.wire);
    const pi = piReviewer(server, reviewer.id, owner.workspaceId);
    expect(review.names).toEqual([
      "artifacts_list",
      "artifacts_read",
      "ask_orchestrator",
      "report",
    ]);
    expect(pi.names).toEqual(review.names);
    expect(review.instructions).toContain("read-only reviewer");
    const turn = (await getRun(server, runId)).turns[1];
    expect(turn?.agentId).toBe(reviewer.id);
    expect(reviewer.id).not.toBe(worker.id);
    const report = { turn: turn?.id, summary: "Checked", verdict: "approve" };
    const invalid = { ...report, tests: [] };
    expect((await review.call("report", invalid)).isError).toBe(true);
    await expect(pi.call("report", "invalid", invalid)).rejects.toThrow(/bad_report/);
    const other = await workspace(server, "other");
    const wrong = asAgent(server, reviewer.id, other.workspaceId);
    expect((await wrong("POST", "reports", report)).status).toBe(403);
    for (const args of [
      { turn: task?.id },
      { workspaceId: other.workspaceId },
      { runId: "other" },
      { verdict: "pass" },
    ])
      await expect(review.call("report", { ...report, ...args })).rejects.toThrow();
    for (const [name, args] of Object.entries({
      artifacts_write: { ...write, content: "Changed" },
      kanban_add_card: { title: "Unauthorized" },
      run_action: { name: "test" },
      request_human_input: { question: "Skip review?" },
      open_pr: { title: "Skip", body: "Not reviewed" },
      push_line: {},
      decide_task_pr: {},
      approve: {},
      constructor: {},
    }))
      await expect(review.call(name, args)).rejects.toThrow();
    const file = { scope: write.scope, path: write.path };
    const content = (await review.call("artifacts_read", file)).content;
    expect(JSON.stringify(content)).toContain(write.content);
    expect(content).toEqual((await pi.call("artifacts_read", "read", file)).content);
    expect((await getRun(server, runId)).turns[1]?.report).toBeUndefined();
    if (path === "MCP") {
      const accepted = await review.call("report", report);
      expect(accepted._meta).toEqual({ "pi-spore/terminate": true });
      expect((await review.replay()).result).toEqual(accepted);
      await expect(review.call("report", report)).rejects.toThrow();
    } else {
      const accepted = await pi.call("report", "first", report);
      expect(accepted.terminate).toBe(true);
      expect(await pi.call("report", "first", report)).toEqual(accepted);
      await expect(pi.call("report", "first", { ...report, verdict: "revise" })).rejects.toThrow(
        /idempotency_mismatch/,
      );
      await expect(review.call("artifacts_list")).rejects.toThrow();
    }
    await expect(pi.call("report", "second", report)).rejects.toThrow(/already_reported/);
    reviewer.finish();
    expect((await getRun(server, runId)).turns[1]?.report).toEqual(report);
  },
);

it("revokes old connections on finish, replacement and exit without replaying mutations", async () => {
  const fake = synthetic();
  const server = await start({ runtime: fake.runtime });
  const { agentId } = await workspace(server, "chats");
  const begin = async () => {
    await prompt(server, agentId);
    const chat = await fake.take("orchestrator");
    return { ...chat, ...(await connect(chat.wire)) };
  };
  const first = await begin();
  expect(JSON.parse(String(await first.wire("{"))).error.code).toBe(-32700);
  const direct = (method: string, params: object) =>
    first.wire(JSON.stringify({ jsonrpc: "2.0", id: "forged", method, params }));
  expect(await direct("http/post", { path: "/api/attention/approvals" })).toContain(
    "Method not found",
  );
  expect(
    await direct("tools/call", {
      name: "kanban_add_card",
      arguments: { title: "Injected" },
      role: "planner",
    }),
  ).toContain("Invalid parameters");
  const card = await first.call("kanban_add_card", { title: "One" });
  expect((await first.replay()).result).toEqual(card);
  first.finish();
  const second = await begin();
  expect((await first.replay()).error).toBeDefined();
  await expect(first.call("kanban_add_card", { title: "Stale" })).rejects.toThrow();
  await json(await server.request("POST", `/api/agents/${agentId}/stop`, {}));
  await expect(second.call("kanban_add_card", { title: "Exited" })).rejects.toThrow();
  const third = await begin();
  await expect(second.call("kanban_add_card", { title: "Replaced" })).rejects.toThrow();
  expect(JSON.stringify((await third.call("kanban_list_cards")).content)).toContain("Cards (1)");
  expect((await third.call("request_human_input", { question: "Which direction?" }))._meta).toEqual(
    { "pi-spore/terminate": true },
  );
});

it("binds a coordinator to its own run and rechecks the grant after reading a lane brief", async () => {
  const fake = synthetic();
  let artifacts: Artifacts | undefined;
  const server = await start({
    runtime: fake.runtime,
    extraModules: [
      {
        id: "brief-probe",
        core: false,
        requires: ["artifacts"],
        setup(host) {
          artifacts = host.use(ArtifactsKey);
        },
      },
    ],
  });
  const { projectId } = await workspace(server, "runs", { git: true });
  const { run } = await createRun(server, projectId, "first");
  const other = await createRun(server, projectId, "other");
  await prompt(server, run.coordinatorAgentId);
  const chat = await fake.take("orchestrator");
  const client = await connect(chat.wire);
  expect(client.names).toContain("start_lane");
  expect(client.names).not.toContain("run_action");
  await expect(client.call("run_action", { name: "test" })).rejects.toThrow();
  await expect(client.call("run_status", { runId: other.run.id })).rejects.toThrow();
  expect(JSON.stringify((await client.call("run_status")).content)).toContain(run.id);
  await client.call("artifacts_write", write);
  if (!artifacts) throw new Error("No artifacts service");
  const read = artifacts.read.bind(artifacts);
  const brief = vi.spyOn(artifacts, "read").mockImplementationOnce(async (...args) => {
    const file = await read(...args);
    chat.finish();
    return file;
  });
  await expect(
    client.call("start_lane", { name: "api", brief: write.path, wave: 1 }),
  ).rejects.toThrow();
  expect(brief).toHaveBeenCalledOnce();
  brief.mockRestore();
  expect((await coordinatorRun(server, run.id)).lanes).toEqual([]);
});

it("limits a planner to its project and leaves card starts and publication authority with Home", async () => {
  const fake = synthetic();
  const server = await start({ runtime: fake.runtime });
  const { projectId } = await workspace(server, "one");
  const other = await workspace(server, "two");
  const { workspace: planner } = await json<{ workspace: { id: string } }>(
    await server.request("POST", "/api/workspaces/planner", { projectId }),
  );
  const { agent } = await json<{ agent: { id: string } }>(
    await server.request("POST", "/api/agents", { workspaceId: planner.id }),
    201,
  );
  await prompt(server, agent.id);
  const chat = await fake.take("planner");
  const client = await connect(chat.wire);
  expect(client.names).toEqual(
    expect.arrayContaining(["read_task_pr", "decide_task_pr", "kanban_start_card"]),
  );
  const add = async (projectId: string) =>
    (
      await json<{ card: Card }>(
        await server.request("POST", "/api/kanban/cards", { title: "Work", projectId }),
        201,
      )
    ).card.id;
  const foreign = await add(other.projectId);
  expect(
    (await client.call("kanban_update_card", { cardId: foreign, title: "Changed" })).isError,
  ).toBe(true);
  const cardId = await add(projectId);
  expect(
    (
      await client.call("kanban_start_card", {
        cardId,
        workspaceId: other.workspaceId,
        reason: "Start",
      })
    ).isError,
  ).toBe(true);
  const ref = { approvalId: "missing", version: "0".repeat(64) };
  expect((await client.call("read_task_pr", { ...ref, offset: 0 })).isError).toBe(true);
  expect(
    (await client.call("decide_task_pr", { ...ref, decision: "open-and-merge", reason: "Ready" }))
      .isError,
  ).toBe(true);
  for (const name of [
    "open_pr",
    "push_line",
    "merge_lane",
    "approve",
    "change_model",
    "close_unity",
  ])
    await expect(client.call(name)).rejects.toThrow();
  expect(
    (await client.call("kanban_start_card", { cardId, reason: "Start", suggestion: "open" }))._meta,
  ).toEqual({ "pi-spore/terminate": true });
  const { approvals } = await json<{ approvals: Approval[] }>(
    await server.request("GET", "/api/attention/approvals?state=open"),
  );
  expect(approvals).toMatchObject([{ kind: "card-start", state: "open" }]);
  expect(
    (await json<{ card: Card }>(await server.request("GET", `/api/kanban/cards/${foreign}`))).card
      .title,
  ).toBe("Work");
});
