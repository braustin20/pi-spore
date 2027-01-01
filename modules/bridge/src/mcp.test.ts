import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ActionsKey } from "@pi-spore/mod-actions/server";
import type { AgentsModuleOptions, Workbench } from "@pi-spore/mod-agents/server";
import { type Artifacts, ArtifactsKey } from "@pi-spore/mod-artifacts/server";
import { CardsKey } from "@pi-spore/mod-kanban/server";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import type { ServerHost } from "@pi-spore/module-api";
import type { TestServer } from "@pi-spore/server-core/testing";
import type { Approval, Card } from "@pi-spore/shared";

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  config,
  getRun,
  ran,
  scratch,
  scriptEnv,
  servers,
  setUp,
  start,
  tearDown,
  userPipeline,
  withReview,
  workspace,
} from "./pipelines-testing.js";
import { getRun as coordinatorRun, createRun } from "./runs-testing.js";
import { json, until } from "./testing.js";
import { connect, piTools } from "./workbench-testing.js";

beforeEach(setUp);
afterEach(tearDown);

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

function piReviewer(server: TestServer, agentId: string, workspaceId: string) {
  return piTools({
    PI_SPORE_URL: server.url,
    PI_SPORE_TOKEN: server.agentTokens.issue({ agentId, workspaceId, readOnly: true }),
    PI_SPORE_CHAT_KIND: "stage",
    PI_SPORE_STAGE_ROLE: "reviewer",
    PI_SPORE_SERVER_PID: "1",
  });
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
    userPipeline(
      server.paths.root,
      "p",
      withReview().replace('tier = "route"', 'model = "fake/local"'),
    );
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
    await expect(pi.call("report", invalid)).rejects.toThrow(/bad_report/);
    const other = await workspace(server, "other");
    const wrong = piReviewer(server, reviewer.id, other.workspaceId);
    await expect(wrong.call("report", report, "foreign")).rejects.toThrow(/not_your_turn/);
    await expect(pi.call("report", { ...report, turn: task?.id })).rejects.toThrow(/not_your_turn/);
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
    })) {
      await expect(review.call(name, args)).rejects.toThrow();
      await expect(pi.call(name, args)).rejects.toThrow("Not registered");
    }
    const file = { scope: write.scope, path: write.path };
    const content = (await review.call("artifacts_read", file)).content;
    expect(JSON.stringify(content)).toContain(write.content);
    expect(content).toEqual((await pi.call("artifacts_read", file)).content);
    expect((await getRun(server, runId)).turns[1]?.report).toBeUndefined();
    if (path === "MCP") {
      const accepted = await review.call("report", report);
      expect(accepted._meta).toEqual({ "pi-spore/terminate": true });
      expect((await review.replay()).result).toEqual(accepted);
      await expect(review.call("report", report)).rejects.toThrow();
    } else {
      const accepted = await pi.call("report", report, "first");
      expect(accepted.terminate).toBe(true);
      expect(await pi.call("report", report, "first")).toEqual(accepted);
      await expect(pi.call("report", { ...report, verdict: "revise" }, "first")).rejects.toThrow(
        /idempotency_mismatch/,
      );
      await expect(review.call("artifacts_list")).rejects.toThrow();
    }
    await expect(pi.call("report", report, "second")).rejects.toThrow(/already_reported/);
    reviewer.finish();
    expect((await getRun(server, runId)).turns[1]?.report).toEqual(report);
  },
);

async function actionFixture() {
  const fake = synthetic();
  let probe!: ServerHost;
  const server = await start({
    runtime: fake.runtime,
    extraModules: [
      {
        id: "effects",
        core: false,
        requires: ["projects", "actions", "kanban", "artifacts"],
        setup(host) {
          probe = host;
        },
      },
    ],
  });
  const owner = await workspace(server, "effects", {
    config: config({ check: "pass", watch: "hang-first", dev: "hang-first" }),
  });
  await prompt(server, owner.agentId);
  const chat = await fake.take("orchestrator");
  return {
    server,
    owner,
    chat,
    client: await connect(chat.wire),
    probe,
    actions: probe.use(ActionsKey),
  };
}

it.each(["run_action", "kanban_add_card", "kanban_update_card", "artifacts_write"] as const)(
  "refuses a revoked %s after asynchronous preparation without a write or launch",
  async (name) => {
    const { owner, chat, client, probe, actions } = await actionFixture();
    const cards = probe.use(CardsKey);
    const artifacts = probe.use(ArtifactsKey);
    const target = { scope: "project" as const, id: owner.projectId };
    await artifacts.write(target, write.path, "Original");
    const original = await cards.create(
      { title: "Original", projectId: owner.projectId },
      { agentId: owner.agentId, workspaceId: owner.workspaceId },
    );
    const calls = {
      run_action: { name: "check", background: true },
      kanban_add_card: { title: "New" },
      kanban_update_card: { cardId: original.id, title: "Changed" },
      artifacts_write: { ...write, scope: target.scope },
    };
    const projects = probe.use(ProjectsKey);
    const get = projects.get.bind(projects);
    const update = cards.update.bind(cards);
    const service = {
      run_action: vi.spyOn(actions, "start"),
      kanban_add_card: vi.spyOn(cards, "create"),
      kanban_update_card: vi.spyOn(cards, "update"),
      artifacts_write: vi.spyOn(artifacts, "write"),
    };
    if (name === "kanban_update_card") {
      service.kanban_update_card.mockImplementationOnce((...args) => {
        const pending = update(...args);
        chat.finish();
        return pending;
      });
    } else {
      vi.spyOn(projects, "get").mockImplementationOnce(async (...args) => {
        const project = await get(...args);
        chat.finish();
        return project;
      });
    }
    await expect(client.call(name, calls[name])).rejects.toThrow();
    // Aborting fetch need not wait for the server to finish.
    expect(service[name]).toHaveBeenCalledOnce();
    await Promise.allSettled(service[name].mock.results.map((result) => result.value));
    expect(cards.list({ projectId: owner.projectId })).toEqual([original]);
    expect((await artifacts.read(target, write.path)).bytes.toString()).toBe("Original");
    const runs = actions.runs(owner.workspaceId);
    await Promise.all(runs.map((run) => actions.wait(run.id)));
    expect(runs).toEqual([]);
    expect(ran()).toEqual([]);
  },
);

it("refuses to stop a different workspace's live action through Pi or MCP", async () => {
  const { server, owner, client, actions } = await actionFixture();
  const other = await workspace(server, "other", { config: config({ server: "hang-first" }) });
  const run = await actions.start(other.workspaceId, "server", "user");
  const pi = piTools({
    PI_SPORE_URL: server.url,
    PI_SPORE_TOKEN: server.agentTokens.issue({
      agentId: owner.agentId,
      workspaceId: owner.workspaceId,
    }),
    PI_SPORE_SERVER_PID: "1",
  });
  try {
    const args = { runId: run.id };
    await expect(pi.call("stop_action", args)).rejects.toThrow(/run_not_found/);
    expect(await client.call("stop_action", args)).toMatchObject({
      isError: true,
      content: [{ text: "run_not_found" }],
    });
    await until(() => ran().includes("server"));
    expect(actions.get(run.id).status).toBe("running");
  } finally {
    actions.cancel(run.id);
    await actions.wait(run.id);
  }
});

it.each(["poll", "start response"])(
  "stops only the foreground action on session exit during %s",
  async (when) => {
    const { server, owner, client, actions } = await actionFixture();
    const runs = () => actions.runs(owner.workspaceId);
    await client.call("run_action", { name: "dev", background: true });
    const started = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    const wait = actions.wait.bind(actions);
    const launch = actions.start.bind(actions);
    if (when === "poll") {
      vi.spyOn(actions, "wait").mockImplementationOnce((id) => {
        started.resolve(id);
        return wait(id);
      });
    } else {
      vi.spyOn(actions, "start").mockImplementationOnce(async (...args) => {
        const run = await launch(...args);
        started.resolve(run.id);
        await release.promise;
        return run;
      });
    }
    const pending = expect(client.call("run_action", { name: "watch" })).rejects.toThrow();
    try {
      const id = await started.promise;
      await until(() => ran().includes("watch"));
      await json(await server.request("POST", `/api/agents/${owner.agentId}/stop`, {}));
      release.resolve();
      await pending;
      await expect(client.call("kanban_add_card", { title: "Too late" })).rejects.toThrow();
      await until(() => actions.get(id).status !== "running");
      expect((await wait(id)).status).toBe("cancelled");
      expect(runs().find((run) => run.action === "dev")?.status).toBe("running");
    } finally {
      release.resolve();
      for (const run of runs()) {
        actions.cancel(run.id);
        await wait(run.id);
      }
    }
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

async function piSession(server: TestServer, agentId: string) {
  await prompt(server, agentId);
  await until(() => servers[0]?.agents.manager().view(agentId).status === "idle");
  const env = readFileSync(join(scratch, "record.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).env)
    .findLast((env) => env.PI_SPORE_AGENT_ID === agentId);
  return piTools(env);
}

it("rejects exited Pi tools and old receipts after a replacement process starts", async () => {
  const server = await start({ env: scriptEnv({}) });
  const { agentId } = await workspace(server, "sessions");
  const first = await piSession(server, agentId);
  const add = () => first.call("kanban_add_card", { title: "One" }, "initial");
  expect(await add()).toEqual(await add());
  await json(await server.request("POST", `/api/agents/${agentId}/stop`, {}));
  await expect(add()).rejects.toThrow(/unauthorized/);
  const next = await piSession(server, agentId);
  await expect(first.call("kanban_add_card", { title: "Stale" })).rejects.toThrow(/unauthorized/);
  expect(JSON.stringify((await next.call("kanban_list_cards")).content)).toContain("Cards (1)");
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
  const coordinator = {
    PI_SPORE_URL: server.url,
    PI_SPORE_TOKEN: server.agentTokens.issue({ agentId: chat.id, workspaceId: run.workspaceId }),
    PI_SPORE_CHAT_KIND: "worker",
    PI_SPORE_SERVER_PID: "1",
    PI_SPORE_RUN_ROLE: "coordinator",
    PI_SPORE_RUN_ID: run.id,
  };
  const pi = piTools(coordinator);
  const forged = piTools({ ...coordinator, PI_SPORE_RUN_ID: other.run.id });
  await expect(forged.call("run_status")).rejects.toThrow(/not_in_run/);
  for (const tools of [client, pi]) {
    expect(tools.names).toContain("start_lane");
    for (const name of [
      "run_action",
      "kanban_update_card",
      "kanban_start_card",
      "start_pipeline",
    ]) {
      expect(tools.names).not.toContain(name);
      await expect(tools.call(name, { name: "test" })).rejects.toThrow();
    }
  }
  expect((await pi.call("run_status")).content).toEqual((await client.call("run_status")).content);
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

it.each(["MCP", "Pi"])(
  "limits the %s planner to its project and leaves card starts and publication authority with Home",
  async (path) => {
    const fake = synthetic();
    const server = await start(path === "Pi" ? { env: scriptEnv({}) } : { runtime: fake.runtime });
    const { projectId } = await workspace(server, "one");
    const other = await workspace(server, "two");
    const { workspace: planner } = await json<{ workspace: { id: string } }>(
      await server.request("POST", "/api/workspaces/planner", { projectId }),
    );
    const { agent } = await json<{ agent: { id: string } }>(
      await server.request("POST", "/api/agents", { workspaceId: planner.id }),
      201,
    );
    const mcpSession = async () => {
      await prompt(server, agent.id);
      return connect((await fake.take("planner")).wire);
    };
    const client = path === "Pi" ? await piSession(server, agent.id) : await mcpSession();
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
    const cardId = await add(projectId);
    for (const attempt of [
      () => client.call("kanban_update_card", { cardId: foreign, title: "Changed" }),
      () =>
        client.call("kanban_start_card", {
          cardId,
          workspaceId: other.workspaceId,
          reason: "Start",
        }),
    ]) {
      if (path === "Pi")
        await expect(attempt()).rejects.toThrow(/card_not_found|wrong_project|workspace/);
      else expect(await attempt()).toMatchObject({ isError: true });
    }
    for (const name of [
      "open_pr",
      "push_line",
      "merge_lane",
      "start_pipeline",
      "answer_stage",
      "approve",
      "change_model",
      "close_unity",
    ]) {
      expect(client.names).not.toContain(name);
      await expect(client.call(name)).rejects.toThrow();
    }
    expect(
      await client.call("kanban_start_card", { cardId, reason: "Start", suggestion: "open" }),
    ).toMatchObject(
      path === "Pi" ? { terminate: true } : { _meta: { "pi-spore/terminate": true } },
    );
    const { approvals } = await json<{ approvals: Approval[] }>(
      await server.request("GET", "/api/attention/approvals?state=open"),
    );
    expect(approvals).toMatchObject([{ kind: "card-start", state: "open" }]);
    expect(
      (await json<{ card: Card }>(await server.request("GET", `/api/kanban/cards/${cardId}`))).card
        .workspaceId,
    ).toBeUndefined();
    expect(
      (await json<{ card: Card }>(await server.request("GET", `/api/kanban/cards/${foreign}`))).card
        .title,
    ).toBe("Work");
  },
);
