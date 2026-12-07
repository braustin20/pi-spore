import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import type { ServerModule } from "@pi-spore/module-api";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agents, ModelCall } from "./contract.js";
import { type AgentEvent, AgentsKey, createAgentsModule } from "./server.js";

const FAKE_PI = fileURLToPath(new URL("../test-fixtures/fake-pi.mjs", import.meta.url));
const START = 1_800_000_000_000;

let server: TestServer;
let scratch: string;
let agentsModule: ReturnType<typeof createAgentsModule>;
let api: Agents;
let calls: ModelCall[];
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

/** Records every model call. With `thrown`, a listener that throws it is registered first. */
const listenerModule = (thrown?: unknown): ServerModule => ({
  id: "listener",
  requires: ["agents"],
  core: false,
  setup(host) {
    api = host.use(AgentsKey);
    if (thrown !== undefined)
      api.onModelCall(() => {
        throw thrown;
      });
    api.onModelCall((call) => calls.push(call));
  },
});

async function setup(env: Record<string, string> = {}, options: { thrown?: unknown } = {}) {
  agentsModule = createAgentsModule({
    pi: { command: process.execPath, args: [FAKE_PI] },
    resourceArgs: async () => ["--no-extensions"],
    roleDefaults: async () => ({ provider: "fake", modelId: "fake-1", thinking: "high" }),
    baseEnv: { PATH: process.env.PATH, ...env },
    idleStopMs: 60_000,
    startTimeoutMs: 5_000,
  });
  server = await createTestServer(
    [
      projectsModule,
      vcsGitModule,
      vcsFolderModule,
      workspacesModule,
      agentsModule,
      listenerModule(options.thrown),
    ],
    { startAt: START, log },
  );
}

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-model-calls-")));
  calls = [];
  log.info.mockClear();
  log.warn.mockClear();
  log.error.mockClear();
});
afterEach(async () => {
  await agentsModule?.manager().stopAll();
  server?.close();
  rmSync(scratch, { recursive: true, force: true });
});

async function json<T = Record<string, unknown>>(response: Response, status = 200): Promise<T> {
  const body = (await response.json()) as T;
  if (response.status !== status)
    throw new Error(`Expected ${status}, got ${response.status}: ${JSON.stringify(body)}`);
  return body;
}

/** A folder project with one in-place workspace and its worker agent, on `model` when given. */
async function makeAgent(name = "notes", model?: string) {
  const folder = join(scratch, name);
  mkdirSync(folder, { recursive: true });
  const { project } = await json<{ project: { id: string } }>(
    await server.request("POST", "/api/projects", { path: folder }),
    201,
  );
  const { workspace } = await json<{ workspace: { id: string } }>(
    await server.request("POST", "/api/workspaces", {
      projectId: project.id,
      name: "Chat",
      isolation: "in-place",
    }),
    201,
  );
  const { agent } = await json<{ agent: { id: string } }>(
    await server.request("POST", "/api/agents", {
      workspaceId: workspace.id,
      ...(model ? { model } : {}),
    }),
    201,
  );
  return { agentId: agent.id, workspaceId: workspace.id, folder };
}

async function until(check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const prompt = async (agentId: string, message: string) =>
  json(await server.request("POST", `/api/agents/${agentId}/prompt`, { message }));

/** The Pi events the agent published to its page, in order. */
const piEvents = (agentId: string) =>
  (server.events.eventsOf(`agent:${agentId}`) as AgentEvent[]).flatMap((event) =>
    event.type === "pi" ? [event.event as Record<string, unknown>] : [],
  );

/** Idle statuses after the start-up one: each is the end of a run. */
const runsEnded = (agentId: string) =>
  (server.events.eventsOf(`agent:${agentId}`) as AgentEvent[]).filter(
    (event) => event.type === "status" && event.status === "idle",
  ).length - 1;

const sessionFile = (agentId: string) =>
  server.store.get<{ session_file: string }>(
    "SELECT session_file FROM agents_agents WHERE id = ?",
    agentId,
  )?.session_file;

describe("onModelCall", () => {
  it("reports a streamed reply with its times, tokens, cost, answering model, and agent", async () => {
    const callFile = join(scratch, "call.json");
    await setup({ FAKE_PI_CALL: callFile });
    const { agentId, workspaceId, folder } = await makeAgent();
    const T = START + 50_000;
    const usage = {
      input: 1200,
      output: 300,
      cacheRead: 800,
      cacheWrite: 100,
      reasoning: 40,
      cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.0042 },
    };
    writeFileSync(
      callFile,
      JSON.stringify({
        timestamp: T,
        durationMs: 5000.25,
        thinkingLevel: "xhigh",
        provider: "local",
        model: "qwen-3",
        usage,
      }),
    );
    // The gate holds the first delta, so the clock moves before the first token.
    const gate = join(folder, ".fake-pi-hold-delta");
    writeFileSync(gate, "");
    await prompt(agentId, "hello");
    server.advance(2000);
    const afterAdvance = server.services.now();
    rmSync(gate);
    await until(() => calls.length === 1);

    const [call] = calls;
    expect(call?.firstTokenAt).toBeGreaterThanOrEqual(afterAdvance);
    expect(call).toEqual({
      agentId,
      workspaceId,
      role: "orchestrator",
      kind: "worker",
      sessionFile: sessionFile(agentId),
      requestedModel: "fake/fake-1",
      provider: "local",
      model: "qwen-3",
      thinkingLevel: "xhigh",
      startedAt: T,
      firstTokenAt: call?.firstTokenAt,
      endedAt: T + 5000.25,
      usage: {
        input: 1200,
        output: 300,
        cacheRead: 800,
        cacheWrite: 100,
        reasoning: 40,
        cost: 0.0042,
      },
      stopReason: "stop",
    });
  });

  it("reports a reply whose message has an unusable price, with its tokens and no cost", async () => {
    const callFile = join(scratch, "call.json");
    writeFileSync(
      callFile,
      JSON.stringify({
        usage: { input: 10, output: 2, cacheRead: 5, cacheWrite: 1, reasoning: 0, cost: null },
      }),
    );
    await setup({ FAKE_PI_CALL: callFile });
    const { agentId } = await makeAgent();
    await prompt(agentId, "hello");
    await until(() => calls.length === 1);

    expect(calls[0]?.usage).toEqual({
      input: 10,
      output: 2,
      cacheRead: 5,
      cacheWrite: 1,
      reasoning: 0,
    });
    expect(calls[0]?.stopReason).toBe("stop");
  });

  it("reports a refused reply after a streamed one with its error and no first token", async () => {
    const script = join(scratch, "script.json");
    writeFileSync(script, JSON.stringify({ worker: ["silent", { error: "usage limit reached" }] }));
    await setup({ FAKE_PI_SCRIPT: script });
    const { workspaceId } = await makeAgent();
    const stage = server.store.transaction(() => {
      const agent = api.createStage(workspaceId, { role: "worker", title: "Implement" });
      api.deliver(agent.id, "go");
      api.deliver(agent.id, "retry");
      return agent;
    });
    await until(() => calls.filter((call) => call.agentId === stage.id).length === 2);

    const [streamed, refused] = calls.filter((call) => call.agentId === stage.id);
    expect(streamed).toMatchObject({ role: "worker", kind: "stage", stopReason: "stop" });
    expect(streamed?.firstTokenAt).toBeDefined();
    expect(refused).toMatchObject({
      role: "worker",
      kind: "stage",
      stopReason: "error",
      errorMessage: "usage limit reached",
    });
    expect(refused?.firstTokenAt).toBeUndefined();
  });

  it("holds no prompt, reply, thinking, or tool text", async () => {
    const callFile = join(scratch, "call.json");
    const toolMarker = "TOOL-MARKER-5f1c9e";
    const thinkingMarker = "THINKING-MARKER-a2b7";
    writeFileSync(callFile, JSON.stringify({ thinking: `I think ${thinkingMarker}` }));
    await setup({ FAKE_PI_CALL: callFile });
    const { agentId } = await makeAgent();
    await prompt(agentId, `bash:echo ${toolMarker}`);
    await until(() => piEvents(agentId).some((event) => event.type === "tool_execution_start"));
    await prompt(agentId, "bash-done");
    await until(() => runsEnded(agentId) === 1);

    // The tool-call message and the reply, which has the thinking block.
    expect(calls.map((call) => call.stopReason)).toEqual(["toolUse", "stop"]);
    expect(JSON.stringify(piEvents(agentId))).toContain(thinkingMarker);
    const logged = JSON.stringify([log.error.mock.calls, log.warn.mock.calls, log.info.mock.calls]);
    for (const text of [JSON.stringify(calls), logged]) {
      expect(text).not.toContain(toolMarker);
      expect(text).not.toContain(thinkingMarker);
    }
  });

  // A listener may quote the call's error message, which can echo prompt or tool text.
  const listenerMarker = "LISTENER-MARKER-3d9a";
  it("logs a listener that throws without its text, runs the next one, and ends the chat with its reply", async () => {
    await setup({}, { thrown: new Error(`provider said ${listenerMarker}`) });
    const { agentId } = await makeAgent();
    await prompt(agentId, "hello");
    await until(() => runsEnded(agentId) === 1);

    expect(api.get(agentId).status).toBe("idle");
    expect(
      piEvents(agentId).some(
        (event) =>
          event.type === "message_end" &&
          JSON.stringify((event.message as { content?: unknown }).content).includes("echo: hello"),
      ),
    ).toBe(true);
    expect(calls).toHaveLength(1);
    expect(log.error).toHaveBeenCalledWith("An onModelCall listener failed", { agent: agentId });
    expect(JSON.stringify(log.error.mock.calls)).not.toContain(listenerMarker);
  });
});
