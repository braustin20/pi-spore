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

/** Records every model call; with `throwFirst`, a listener that throws is registered before it. */
const listenerModule = (throwFirst: boolean): ServerModule => ({
  id: "listener",
  requires: ["agents"],
  core: false,
  setup(host) {
    api = host.use(AgentsKey);
    if (throwFirst)
      api.onModelCall(() => {
        throw new Error("listener broke");
      });
    api.onModelCall((call) => calls.push(call));
  },
});

async function setup(env: Record<string, string> = {}, throwFirst = false) {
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
      listenerModule(throwFirst),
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

/** A folder project with one in-place workspace and its worker agent. */
async function makeAgent() {
  const folder = join(scratch, "notes");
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
    await server.request("POST", "/api/agents", { workspaceId: workspace.id }),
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

const assistantStarted = (agentId: string) =>
  piEvents(agentId).some(
    (event) =>
      event.type === "message_start" &&
      (event.message as { role?: string } | undefined)?.role === "assistant",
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
  it("reports a streamed reply with its times, tokens, models, and agent", async () => {
    const callFile = join(scratch, "call.json");
    await setup({ FAKE_PI_CALL: callFile });
    const { agentId, workspaceId, folder } = await makeAgent();
    const T = START + 50_000;
    const usage = { input: 1200, output: 300, cacheRead: 800, cacheWrite: 100, reasoning: 40 };
    writeFileSync(
      callFile,
      JSON.stringify({ timestamp: T, durationMs: 5000, thinkingLevel: "xhigh", usage }),
    );
    const gate = join(folder, ".fake-pi-hold-delta");
    writeFileSync(gate, "");
    await prompt(agentId, "hello");
    await until(() => assistantStarted(agentId));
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
      provider: "fake",
      model: "fake-1",
      thinkingLevel: "xhigh",
      startedAt: T,
      firstTokenAt: call?.firstTokenAt,
      endedAt: T + 5000,
      usage,
      stopReason: "stop",
    });
  });

  it("ends a call without durationMs at the server time of its message_end", async () => {
    await setup();
    const { agentId, folder } = await makeAgent();
    const gate = join(folder, ".fake-pi-hold-end");
    writeFileSync(gate, "");
    await prompt(agentId, "hi");
    // The reply "echo: hi" streams as "ech" and "o: hi"; the fake holds after the last.
    await until(() =>
      piEvents(agentId).some(
        (event) =>
          (event.assistantMessageEvent as { delta?: string } | undefined)?.delta === "o: hi",
      ),
    );
    server.advance(3000);
    const afterAdvance = server.services.now();
    rmSync(gate);
    await until(() => calls.length === 1);

    const [call] = calls;
    expect(call?.firstTokenAt).toBeLessThan(afterAdvance);
    expect(call?.endedAt).toBeGreaterThan(afterAdvance);
    expect(call?.endedAt).toBeLessThan(afterAdvance + 100);
    expect(call?.usage).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 });
  });

  it("reports a refused reply with its error and no first token", async () => {
    const script = join(scratch, "script.json");
    writeFileSync(script, JSON.stringify({ worker: [{ error: "usage limit reached" }] }));
    await setup({ FAKE_PI_SCRIPT: script });
    const { workspaceId } = await makeAgent();
    const stage = server.store.transaction(() => {
      const agent = api.createStage(workspaceId, { role: "worker", title: "Implement" });
      api.deliver(agent.id, "go");
      return agent;
    });
    await until(() => calls.some((call) => call.agentId === stage.id));

    const call = calls.find((each) => each.agentId === stage.id);
    expect(call).toMatchObject({
      role: "worker",
      kind: "stage",
      stopReason: "error",
      errorMessage: "usage limit reached",
    });
    expect(call?.firstTokenAt).toBeUndefined();
  });

  it("holds no prompt, reply, or tool text", async () => {
    await setup();
    const { agentId } = await makeAgent();
    const marker = "MARKER-5f1c9e";
    await prompt(agentId, `bash:echo ${marker}`);
    await until(() => piEvents(agentId).some((event) => event.type === "tool_execution_start"));
    await prompt(agentId, "bash-done");
    await until(() => runsEnded(agentId) === 1);

    // The tool-call message and the reply.
    expect(calls).toHaveLength(2);
    expect(calls.map((call) => call.stopReason)).toEqual(["toolUse", "stop"]);
    for (const call of calls) expect(JSON.stringify(call)).not.toContain(marker);
    expect(JSON.stringify(log.error.mock.calls)).not.toContain(marker);
  });

  it("logs a listener that throws, and the chat still ends with its reply", async () => {
    await setup({}, true);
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
    // The listener after the one that threw still ran.
    expect(calls).toHaveLength(1);
    expect(log.error).toHaveBeenCalledWith("An onModelCall listener failed", {
      agent: agentId,
      error: "Error: listener broke",
    });
  });

  it("does not report an assistant message without usage, and logs that once per agent", async () => {
    await setup({ FAKE_PI_NO_USAGE: "1" });
    const { agentId } = await makeAgent();
    await prompt(agentId, "one");
    await until(() => runsEnded(agentId) === 1);
    await prompt(agentId, "two");
    await until(() => runsEnded(agentId) === 2);

    expect(calls).toEqual([]);
    const notRecorded = log.error.mock.calls.filter(
      ([message]) => message === "A model call is not recorded",
    );
    expect(notRecorded).toHaveLength(1);
    expect(notRecorded[0]?.[1]).toMatchObject({ agent: agentId });
    expect(String(notRecorded[0]?.[1]?.error)).toContain("usage");
    expect(api.get(agentId).status).toBe("idle");
  });
});
