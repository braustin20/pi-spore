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
import type { RoleDefaults } from "./launch.js";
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

async function setup(
  env: Record<string, string> = {},
  options: { thrown?: unknown; roleDefaults?: RoleDefaults } = {},
) {
  agentsModule = createAgentsModule({
    pi: { command: process.execPath, args: [FAKE_PI] },
    resourceArgs: async () => ["--no-extensions"],
    roleDefaults: async () =>
      options.roleDefaults ?? { provider: "fake", modelId: "fake-1", thinking: "high" },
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

/** The streamed `assistantMessageEvent`s the agent published, in order. */
const updates = (agentId: string) =>
  piEvents(agentId).flatMap((event) =>
    event.type === "message_update"
      ? [event.assistantMessageEvent as { type: string; delta?: string }]
      : [],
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

/** Holds the agent's next message at the gate file `name` while `during` runs, then lets it go. */
function holdAt(folder: string, name: string, reached: () => boolean, during: () => void) {
  const gate = join(folder, name);
  writeFileSync(gate, "");
  return {
    release: async () => {
      await until(reached);
      during();
      rmSync(gate);
    },
  };
}

describe("onModelCall", () => {
  it("reports a streamed reply with its times, tokens, answering model, and agent", async () => {
    const callFile = join(scratch, "call.json");
    await setup({ FAKE_PI_CALL: callFile });
    const { agentId, workspaceId, folder } = await makeAgent();
    const T = START + 50_000;
    const usage = { input: 1200, output: 300, cacheRead: 800, cacheWrite: 100, reasoning: 40 };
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
    // The gate holds after `text_start`, before the first delta.
    let afterAdvance = 0;
    const gate = holdAt(
      folder,
      ".fake-pi-hold-delta",
      () => updates(agentId).some((update) => update.type === "text_start"),
      () => {
        server.advance(2000);
        afterAdvance = server.services.now();
      },
    );
    await prompt(agentId, "hello");
    await gate.release();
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
      usage,
      stopReason: "stop",
    });
  });

  it("ends a call with a zero durationMs at its start", async () => {
    const callFile = join(scratch, "call.json");
    await setup({ FAKE_PI_CALL: callFile });
    const { agentId } = await makeAgent();
    writeFileSync(callFile, JSON.stringify({ timestamp: START + 9, durationMs: 0 }));
    await prompt(agentId, "hello");
    await until(() => calls.length === 1);
    expect(calls[0]).toMatchObject({ startedAt: START + 9, endedAt: START + 9 });
  });

  it("ends a call without durationMs at the server time of its message_end", async () => {
    await setup();
    const { agentId, folder } = await makeAgent();
    let afterAdvance = 0;
    // The reply "echo: hi" streams as "ech" and "o: hi"; the gate holds after the last.
    const gate = holdAt(
      folder,
      ".fake-pi-hold-end",
      () => updates(agentId).some((update) => update.delta === "o: hi"),
      () => {
        server.advance(3000);
        afterAdvance = server.services.now();
      },
    );
    await prompt(agentId, "hi");
    await gate.release();
    await until(() => calls.length === 1);

    const [call] = calls;
    expect(call?.firstTokenAt).toBeLessThan(afterAdvance);
    expect(call?.endedAt).toBeGreaterThan(afterAdvance);
    expect(call?.endedAt).toBeLessThan(afterAdvance + 100);
    expect(call?.usage).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 });
  });

  // The gate holds right after the first delta of a message, so a later delta comes after the advance.
  it.each([
    { first: "text_delta", message: "hello", file: {}, stopReason: "stop" },
    { first: "thinking_delta", message: "hello", file: { thinking: "hmm" }, stopReason: "stop" },
    { first: "toolcall_delta", message: "bash:ls", file: {}, stopReason: "toolUse" },
  ])(
    "takes the first token from the first $first, not a later delta",
    async ({ first, message, file, stopReason }) => {
      const callFile = join(scratch, "call.json");
      writeFileSync(callFile, JSON.stringify(file));
      await setup({ FAKE_PI_CALL: callFile });
      const { agentId, folder } = await makeAgent();
      let afterAdvance = 0;
      const gate = holdAt(
        folder,
        ".fake-pi-hold-next",
        () => updates(agentId).some((update) => update.type === first),
        () => {
          server.advance(2000);
          afterAdvance = server.services.now();
        },
      );
      await prompt(agentId, message);
      await gate.release();
      await until(() => calls.length === 1);

      expect(calls[0]?.stopReason).toBe(stopReason);
      expect(calls[0]?.firstTokenAt).toBeDefined();
      expect(calls[0]?.firstTokenAt).toBeLessThan(afterAdvance);
      if (message.startsWith("bash:")) await prompt(agentId, "bash-done");
    },
  );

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

  it("reports an aborted reply with the first token of its partial stream", async () => {
    await setup();
    const { agentId } = await makeAgent();
    await prompt(agentId, "slow:2000");
    await until(() => updates(agentId).some((update) => update.type === "text_delta"));
    await json(await server.request("POST", `/api/agents/${agentId}/abort`));
    await until(() => calls.length === 1);

    expect(calls[0]?.stopReason).toBe("aborted");
    expect(calls[0]?.firstTokenAt).toBeDefined();
  });

  it("gives the chat's stored model as the requested model when Pi names none, and omits an unknown one", async () => {
    await setup({ FAKE_PI_STATE_MODEL: "none" }, { roleDefaults: {} });
    const routed = await makeAgent("routed", "spore/auto");
    const unknown = await makeAgent("unknown");
    await prompt(routed.agentId, "one");
    await prompt(unknown.agentId, "one");
    await until(() => calls.length === 2);

    const of = (agentId: string) => calls.find((call) => call.agentId === agentId);
    expect(of(routed.agentId)?.requestedModel).toBe("spore/auto");
    expect(of(unknown.agentId)).toBeDefined();
    expect(of(unknown.agentId)).not.toHaveProperty("requestedModel");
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

  it.each([
    { thrown: new Error("listener broke"), logged: "Error: listener broke" },
    { thrown: Object.create(null), logged: "a thrown value that cannot be shown as text" },
  ])(
    "logs a listener that throws $logged, runs the next one, and the chat still ends with its reply",
    async ({ thrown, logged }) => {
      await setup({}, { thrown });
      const { agentId } = await makeAgent();
      await prompt(agentId, "hello");
      await until(() => runsEnded(agentId) === 1);

      expect(api.get(agentId).status).toBe("idle");
      expect(
        piEvents(agentId).some(
          (event) =>
            event.type === "message_end" &&
            JSON.stringify((event.message as { content?: unknown }).content).includes(
              "echo: hello",
            ),
        ),
      ).toBe(true);
      expect(calls).toHaveLength(1);
      expect(log.error).toHaveBeenCalledWith("An onModelCall listener failed", {
        agent: agentId,
        error: logged,
      });
    },
  );

  it("does not report an assistant message without usage, and logs that once for each agent", async () => {
    await setup({ FAKE_PI_NO_USAGE: "1" });
    const one = await makeAgent("one");
    const two = await makeAgent("two");
    for (const { agentId } of [one, two]) {
      await prompt(agentId, "first");
      await until(() => runsEnded(agentId) === 1);
      await prompt(agentId, "second");
      await until(() => runsEnded(agentId) === 2);
    }

    expect(calls).toEqual([]);
    const notRecorded = log.error.mock.calls.filter(
      ([message]) => message === "A model call is not recorded",
    );
    expect(notRecorded.map(([, fields]) => fields?.agent)).toEqual([one.agentId, two.agentId]);
    expect(String(notRecorded[0]?.[1]?.error)).toContain("usage");
    expect(api.get(one.agentId).status).toBe("idle");
  });

  it("logs a message with a wrong field type without its content, and reports the next valid one", async () => {
    const callFile = join(scratch, "call.json");
    const marker = "BAD-MARKER-77c1";
    writeFileSync(
      callFile,
      JSON.stringify({
        thinking: marker,
        usage: { input: marker, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      }),
    );
    await setup({ FAKE_PI_CALL: callFile });
    const { agentId } = await makeAgent();
    await prompt(agentId, `say ${marker}`);
    await until(() => runsEnded(agentId) === 1);

    expect(calls).toEqual([]);
    const notRecorded = log.error.mock.calls.filter(
      ([message]) => message === "A model call is not recorded",
    );
    expect(notRecorded).toHaveLength(1);
    expect(String(notRecorded[0]?.[1]?.error)).toContain("/usage/input");
    expect(JSON.stringify(log.error.mock.calls)).not.toContain(marker);

    rmSync(callFile);
    await prompt(agentId, "again");
    await until(() => calls.length === 1);
    expect(calls[0]?.stopReason).toBe("stop");
  });
});
