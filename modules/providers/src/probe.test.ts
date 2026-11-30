import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { actionsModule } from "@pi-spore/mod-actions/server";
import { createAgentsModule } from "@pi-spore/mod-agents/server";
import { artifactsModule } from "@pi-spore/mod-artifacts/server";
import { attentionModule } from "@pi-spore/mod-attention/server";
import { bridgeModule } from "@pi-spore/mod-bridge/server";
import { kanbanModule } from "@pi-spore/mod-kanban/server";
import { pipelinesModule } from "@pi-spore/mod-pipelines/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { runsModule } from "@pi-spore/mod-runs/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import type { Logger } from "@pi-spore/module-api";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import {
  type ProviderCheck,
  type ProviderProbe,
  ProviderProbeResponse,
  parse,
} from "@pi-spore/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeModelServer, startFakeModelServer } from "../test-fixtures/fake-model-server.mjs";
import { createProvidersModule } from "./server.js";

// Every test runs against a FAKE model server (test-fixtures/fake-model-server.mjs). Passing here is not live proof
// of a real provider (that is card Hermes 3.4).

/** The key the fake accepts. The leak test looks for this exact value in everything pi-spore writes. */
const TEST_KEY = "pr0be-9f4d2b7c8e1a6d05";
const KEY_NAME = "strata";
const SECRET_REF = `file:~/.pi-spore/providers/${KEY_NAME}.key`;
const MANIFEST = "providers/strata-v1.json";
const MODEL = "test-model";
const PROMPT = "Say hello in one word.";

let server: TestServer;
let fake: FakeModelServer;
let scratch: string;
let logged: string[];
let projectId: string;

const FAKE_AGENT = fileURLToPath(
  new URL("../../agents/test-fixtures/fake-pi.mjs", import.meta.url),
);

/**
 * The modules under test, with the ones a proposal needs (attention, the bridge, and theirs). The fetch timeout is
 * short, so a server that never answers cannot hang a test. No test here starts a chat.
 */
const modules = (timeoutMs: number) => [
  projectsModule,
  vcsGitModule,
  vcsFolderModule,
  workspacesModule,
  createAgentsModule({
    pi: { command: process.execPath, args: [FAKE_AGENT] },
    resourceArgs: async () => ["--no-extensions"],
    roleDefaults: async () => ({}),
    baseEnv: { PATH: process.env.PATH },
  }),
  actionsModule,
  attentionModule,
  kanbanModule,
  artifactsModule,
  pipelinesModule,
  runsModule,
  bridgeModule,
  createProvidersModule({ timeoutMs }),
];

beforeEach(async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-providers-")));
  logged = [];
  fake = await startFakeModelServer({ key: TEST_KEY });
  server = await createTestServer(modules(1_000), { log: recorder() });
  projectId = await addProject("app");
  writeKey();
  await saveManifest(manifest(), MANIFEST);
});

afterEach(async () => {
  server.close();
  await fake.close();
  for (const other of extraFakes) await other.close();
  extraFakes = [];
  rmSync(scratch, { recursive: true, force: true });
});

/** A log that keeps every line, so the leak test can read what a module logged. */
function recorder(): Logger {
  const line = (level: string, message: string, fields?: Record<string, unknown>) =>
    logged.push(`${level} ${message} ${JSON.stringify(fields ?? {})}`);
  return {
    info: (message, fields) => line("info", message, fields),
    warn: (message, fields) => line("warn", message, fields),
    error: (message, fields) => line("error", message, fields),
  };
}

async function json<T = Record<string, unknown>>(response: Response, status = 200): Promise<T> {
  const body = (await response.json()) as T;
  if (response.status !== status) {
    throw new Error(`Expected ${status}, got ${response.status}: ${JSON.stringify(body)}`);
  }
  return body;
}

async function errorOf(
  response: Response,
  status: number,
): Promise<{ code: string; message: string }> {
  return (await json<{ error: { code: string; message: string } }>(response, status)).error;
}

/** A project folder under the scratch folder, registered. */
async function addProject(folder: string): Promise<string> {
  const path = join(scratch, folder);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "README.md"), "# App\n");
  const body = await json<{ project: { id: string } }>(
    await server.request("POST", "/api/projects", { path }),
    201,
  );
  return body.project.id;
}

/** The provider key the user puts in pi-spore's providers folder by hand, with the newline an editor adds. */
function writeKey(value = TEST_KEY): void {
  mkdirSync(join(server.paths.root, "providers"), { recursive: true });
  writeFileSync(join(server.paths.root, "providers", `${KEY_NAME}.key`), `${value}\n`);
}

/** A ready manifest for a fake, with these fields changed. */
function manifest(
  overrides: Record<string, unknown> = {},
  at: { url: string } = fake,
): Record<string, unknown> {
  return {
    manifestVersion: 1,
    id: "strata-v1",
    createdAt: "2026-11-28T09:00:00Z",
    createdBy: "homelab-maintainer",
    endpoint: `${at.url}/v1`,
    api: "openai-completions",
    model: MODEL,
    tested: {
      at: "2026-11-28T09:00:00Z",
      contextWindow: 131072,
      maxOutput: 8192,
      concurrency: 2,
      outputTokensPerSecond: 40,
      prompts: [PROMPT],
    },
    capabilities: { streaming: true, tools: true, reasoning: false, images: false },
    health: { url: `${at.url}/health`, warmupSeconds: 5 },
    secretRef: SECRET_REF,
    ...overrides,
  };
}

/** Saves a manifest as a project artifact, the way the user hands one over (ADR 0204, decision 6). */
async function saveManifest(value: unknown, path: string): Promise<string> {
  await json(
    await server.request("POST", `/api/artifacts/projects/${projectId}/file`, {
      path,
      content: JSON.stringify(value, null, 2),
    }),
  );
  return path;
}

const probe = (path = MANIFEST) =>
  server.request("POST", "/api/providers/probes", { projectId, manifest: path });

/** Runs a probe and returns its stored answer, checked against the shared shape. */
async function runProbe(path = MANIFEST): Promise<{ probe: ProviderProbe; text: string }> {
  const response = await probe(path);
  const text = await response.text();
  expect(response.status).toBe(201);
  return { probe: parse(ProviderProbeResponse, JSON.parse(text), "probe answer").probe, text };
}

const checkOf = (probe: ProviderProbe, name: ProviderCheck["name"]) =>
  probe.checks.find((entry) => entry.name === name);

const names = (probe: ProviderProbe) => probe.checks.map((entry) => entry.name);

/** Extra fake servers a test starts itself. afterEach closes them. */
let extraFakes: FakeModelServer[] = [];

async function anotherFake(options: { key?: string } = {}): Promise<FakeModelServer> {
  const other = await startFakeModelServer(options);
  extraFakes.push(other);
  return other;
}

/** The rule of ADR 0205 decision 5, said once: the key is in no answer text, no stored row, and no log line. */
function expectNoKey(...texts: string[]): void {
  const rows = server.store.all<Record<string, unknown>>("SELECT * FROM providers_probes");
  for (const text of [...texts, JSON.stringify(rows), logged.join("\n")]) {
    expect(text).not.toContain(TEST_KEY);
  }
}

/** The tool schema a real endpoint has to accept to pass the tool check. */
const ADD_NUMBERS_SCHEMA = {
  type: "object",
  properties: { a: { type: "integer" }, b: { type: "integer" } },
  required: ["a", "b"],
};

/** What pi-spore sends to a model path, read back from the fake. */
interface SentRequest {
  model: string;
  stream?: boolean;
  max_tokens?: number;
  max_output_tokens?: number;
  stream_options?: { include_usage?: boolean };
  messages?: { role: string; content: string }[];
  input?: string;
  tool_choice?: string;
  tools?: { type: string; name?: string; function?: { name?: string; parameters?: unknown } }[];
}

/** The bodies of the model requests this fake served, oldest first. */
const sent = (): SentRequest[] => fake.bodies() as unknown as SentRequest[];

/** The two model requests of a good probe: the generation, then the tool call. */
function sentPair(): [SentRequest, SentRequest] {
  const bodies = sent();
  if (bodies.length !== 2) {
    throw new Error(`Expected two model requests, got ${JSON.stringify(bodies)}`);
  }
  const [stream, tool] = bodies as [SentRequest, SentRequest];
  return [stream, tool];
}

/** The tool check refused these arguments, and says the integers are what is missing. */
function expectNoIntegers(probe: ProviderProbe): void {
  expect(probe.ok).toBe(false);
  expect(checkOf(probe, "tool")?.ok).toBe(false);
  expect(checkOf(probe, "tool")?.detail).toContain("do not hold integer a and b");
}

/** One probe with the fake's tool call answering with exactly these argument bytes. */
async function withToolArgs(args: string): Promise<ProviderProbe> {
  fake.options.toolArgs = args;
  const { probe: got } = await runProbe(
    await saveManifest(manifest(), `providers/args-${Buffer.byteLength(args)}.json`),
  );
  fake.options.toolArgs = undefined;
  return got;
}

/** Saves text as a project artifact, exactly these bytes, so a broken file can be tested. */
async function saveFile(path: string, content: string): Promise<string> {
  await json(
    await server.request("POST", `/api/artifacts/projects/${projectId}/file`, { path, content }),
  );
  return path;
}

describe("provider probe", () => {
  it("probes a good openai-completions provider, stores it, and answers it again by GET", async () => {
    const { probe: got } = await runProbe();

    expect(got).toMatchObject({
      projectId,
      manifestPath: MANIFEST,
      manifestId: "strata-v1",
      model: MODEL,
      ok: true,
    });
    expect(got.checks.map((entry) => [entry.name, entry.ok])).toEqual([
      ["health", true],
      ["models", true],
      ["stream", true],
      ["tool", true],
    ]);
    // Times from the module clock: the probe spans its checks, and every check has both ends.
    expect(got.startedAt).toBeLessThan(got.checks[0]?.startedAt ?? 0);
    expect(got.finishedAt).toBeGreaterThan(checkOf(got, "tool")?.finishedAt ?? 0);
    for (const entry of got.checks) {
      expect(entry.startedAt).toBeLessThan(entry.finishedAt);
      expect(entry.detail.length).toBeGreaterThan(0);
    }

    const again = await json(await server.request("GET", `/api/providers/probes/${got.id}`), 200);
    expect(again).toEqual({ probe: got });
  });

  it("probes a good openai-responses provider", async () => {
    const path = await saveManifest(manifest({ api: "openai-responses" }), "providers/b.json");

    const { probe: got } = await runProbe(path);

    expect(got.ok).toBe(true);
    expect(names(got)).toEqual(["health", "models", "stream", "tool"]);
    // The responses dialect: `input`, not `messages`.
    const streamed = fake
      .bodies()
      .find((body) => (body as { stream?: boolean }).stream === true) as Record<string, unknown>;
    expect(streamed).toMatchObject({ model: MODEL, input: PROMPT, stream: true });
  });

  it("fails the models check, naming the model, when the list does not hold it", async () => {
    fake.options.models = ["some-other-model"];
    const path = await saveManifest(manifest(), "providers/c.json");

    const { probe: got } = await runProbe(path);

    expect(got.ok).toBe(false);
    expect(names(got)).toEqual(["health", "models"]);
    expect(checkOf(got, "models")?.detail).toContain(MODEL);
  });

  it("fails the health check when the health URL answers 500, and runs no other check", async () => {
    fake.options.healthStatus = 500;
    const path = await saveManifest(manifest(), "providers/d.json");

    const { probe: got } = await runProbe(path);

    expect(got.ok).toBe(false);
    expect(names(got)).toEqual(["health"]);
    expect(checkOf(got, "health")?.detail).toContain("500");
  });

  it("fails the stream check and runs no tool check when nothing streams", async () => {
    fake.options.noStream = true;
    const path = await saveManifest(manifest(), "providers/e.json");

    const { probe: got } = await runProbe(path);

    expect(got.ok).toBe(false);
    expect(names(got)).toEqual(["health", "models", "stream"]);
    expect(checkOf(got, "health")?.ok).toBe(true);
    expect(checkOf(got, "models")?.ok).toBe(true);
    expect(checkOf(got, "stream")?.ok).toBe(false);
    // The failed probe is stored too, so a reader can see what was wrong.
    expect(
      server.store.get<{ ok: number }>("SELECT ok FROM providers_probes WHERE id = ?", got.id)?.ok,
    ).toBe(0);
  });

  it("fails the stream check when the stream reports no token count", async () => {
    fake.options.outputTokens = undefined; // text, but no claim about what it spent
    const path = await saveManifest(manifest(), "providers/n.json");

    const { probe: got } = await runProbe(path);

    expect(got.ok).toBe(false);
    expect(names(got)).toEqual(["health", "models", "stream"]);
    expect(checkOf(got, "stream")?.detail).toContain("token count");
  });

  it("fails the stream check when the reported token count is more than the request allowed", async () => {
    fake.options.outputTokens = 4_000; // more than the 1024 tokens the probe asked for
    const path = await saveManifest(manifest(), "providers/o.json");

    const { probe: got } = await runProbe(path);

    expect(got.ok).toBe(false);
    expect(names(got)).toEqual(["health", "models", "stream"]);
    expect(checkOf(got, "stream")?.detail).toContain("4000");
  });

  it("fails the models check when the answer is bigger than pi-spore reads", async () => {
    // A broken or hostile endpoint must not make a probe read a body of any size.
    fake.options.padBytes = 3 * 1024 * 1024;
    const { probe: got } = await runProbe();

    expect(got.ok).toBe(false);
    expect(names(got)).toEqual(["health", "models"]);
    expect(checkOf(got, "models")?.detail).toContain("more than 2097152 bytes");
  });

  it("fails the tool check when the tool call arguments are not JSON", async () => {
    fake.options.brokenToolArgs = true;
    const path = await saveManifest(manifest(), "providers/f.json");

    const { probe: got } = await runProbe(path);

    expect(got.ok).toBe(false);
    expect(names(got)).toEqual(["health", "models", "stream", "tool"]);
    expect(checkOf(got, "tool")?.ok).toBe(false);
  });

  it("fails the first check and stops when the server never answers", async () => {
    fake.options.hold = true; // no answer at all, so the module's 1 s fetch timeout is what ends it

    const { probe: got } = await runProbe();

    expect(got.ok).toBe(false);
    expect(names(got)).toEqual(["health"]);
    expect(checkOf(got, "health")?.detail).toContain("no answer");
  });

  it("sends the key as a Bearer token to the model paths and never to the health URL", async () => {
    const { probe: got } = await runProbe();
    expect(got.ok).toBe(true);

    const byPath = new Map(fake.requests.map((entry) => [entry.path, entry]));
    expect(byPath.get("/health")?.headers.authorization).toBeUndefined();
    expect(byPath.get("/v1/models")?.headers.authorization).toBe(`Bearer ${TEST_KEY}`);
    expect(byPath.get("/v1/chat/completions")?.headers.authorization).toBe(`Bearer ${TEST_KEY}`);
  });

  it("sends no Authorization header at all when the manifest says secretRef none", async () => {
    const open = await startFakeModelServer();
    try {
      const path = await saveManifest(manifest({ secretRef: "none" }, open), "providers/h.json");

      const { probe: got } = await runProbe(path);

      expect(got.ok).toBe(true);
      expect(open.requests.length).toBe(4);
      for (const entry of open.requests) expect(entry.headers.authorization).toBeUndefined();
    } finally {
      await open.close();
    }
  });

  it("refuses a manifest whose key file is missing, naming the ref", async () => {
    rmSync(join(server.paths.root, "providers", `${KEY_NAME}.key`));

    const error = await errorOf(await probe(), 422);

    expect(error.code).toBe("provider_key_missing");
    expect(error.message).toContain(SECRET_REF);
    expect(fake.requests).toEqual([]);
  });

  it("refuses a key file that holds nothing", async () => {
    writeKey("   ");

    const error = await errorOf(await probe(), 422);

    expect(error.code).toBe("provider_key_missing");
    expect(error.message).toContain(SECRET_REF);
  });

  it("refuses a manifest with a field pi-spore does not read", async () => {
    const path = await saveManifest(manifest({ apiKey: "please-ignore-me" }), "providers/j.json");

    const error = await errorOf(await probe(path), 422);

    expect(error.code).toBe("bad_manifest");
    expect(error.message).toContain("provider manifest");
  });

  it("answers 404 for a probe that was never run", async () => {
    expect((await probe()).status).toBe(201);

    const error = await errorOf(await server.request("GET", "/api/providers/probes/01NOPE"), 404);

    expect(error.code).toBe("probe_not_found");
  });

  it("keeps the key out of every answer, stored row, and log line", async () => {
    // The fake puts the Authorization header it received into every body, so a body that leaked into a detail, a
    // stored check, or a log line would carry the key.
    fake.options.echoAuth = true;
    const texts: string[] = [];

    const good = await runProbe();
    texts.push(good.text);
    expect(good.probe.ok).toBe(true);

    fake.options.noStream = true;
    const noStream = await runProbe(await saveManifest(manifest(), "providers/k.json"));
    texts.push(noStream.text);
    expect(noStream.probe.ok).toBe(false);

    fake.options.noStream = false;
    fake.options.brokenToolArgs = true;
    const brokenTool = await runProbe(await saveManifest(manifest(), "providers/l.json"));
    texts.push(brokenTool.text);
    expect(brokenTool.probe.ok).toBe(false);

    fake.options.brokenToolArgs = false;
    fake.options.models = ["other-model"];
    const wrongModel = await runProbe(await saveManifest(manifest(), "providers/m.json"));
    texts.push(wrongModel.text);
    expect(wrongModel.probe.ok).toBe(false);

    const rows = server.store.all<Record<string, unknown>>("SELECT * FROM providers_probes");
    expect(rows.length).toBe(4);
    expectNoKey(...texts);
    // The key file still holds it: only the reporting is clean.
    expect(readFileSync(join(server.paths.root, "providers", `${KEY_NAME}.key`), "utf8")).toContain(
      TEST_KEY,
    );
  });

  it("asks the completions endpoint for the model, the prompt, a small cap, and the tool it must call", async () => {
    expect((await runProbe()).probe.ok).toBe(true);
    const [stream, tool] = sentPair();

    // A gateway that ignores the cap, or answers with prose instead of the usage, must not be the one that passes.
    expect(Object.keys(stream).sort()).toEqual([
      "max_tokens",
      "messages",
      "model",
      "stream",
      "stream_options",
    ]);
    expect(stream).toMatchObject({
      model: MODEL,
      messages: [{ role: "user", content: PROMPT }],
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 1024,
    });

    expect(Object.keys(tool).sort()).toEqual([
      "max_tokens",
      "messages",
      "model",
      "tool_choice",
      "tools",
    ]);
    expect(tool.messages).toHaveLength(1);
    expect(tool.tools).toHaveLength(1);
    expect(tool).toMatchObject({
      model: MODEL,
      messages: [{ role: "user", content: expect.stringContaining("add_numbers") }],
      max_tokens: 1024,
      tool_choice: "required",
      tools: [
        { type: "function", function: { name: "add_numbers", parameters: ADD_NUMBERS_SCHEMA } },
      ],
    });
  });

  it("asks the responses endpoint the same way, in its own field names", async () => {
    const path = await saveManifest(manifest({ api: "openai-responses" }), "providers/n.json");
    expect((await runProbe(path)).probe.ok).toBe(true);
    const [stream, tool] = sentPair();

    expect(Object.keys(stream).sort()).toEqual(["input", "max_output_tokens", "model", "stream"]);
    expect(stream).toMatchObject({
      model: MODEL,
      input: PROMPT,
      stream: true,
      max_output_tokens: 1024,
    });

    expect(Object.keys(tool).sort()).toEqual([
      "input",
      "max_output_tokens",
      "model",
      "tool_choice",
      "tools",
    ]);
    expect(tool.tools).toHaveLength(1);
    expect(tool).toMatchObject({
      model: MODEL,
      input: expect.stringContaining("add_numbers"),
      max_output_tokens: 1024,
      tool_choice: "required",
      tools: [{ type: "function", name: "add_numbers", parameters: ADD_NUMBERS_SCHEMA }],
    });
  });

  it("refuses a key file whose value cannot go in a header, naming the ref and not the value", async () => {
    // Two lines is a mistake in the file. Sent as a header it would fail inside the runtime, whose error text quotes
    // the rejected value in full, so pi-spore refuses the file first and sends nothing.
    writeKey(`${TEST_KEY}\nsecond line`);
    const error = await errorOf(await probe(), 422);

    expect(error.code).toBe("provider_key_invalid");
    expect(error.message).toContain(SECRET_REF);
    expectNoKey(error.message);
    expect(fake.requests).toHaveLength(0);
  });

  it("refuses a key file that cannot be read, naming the ref", async () => {
    const keyPath = join(server.paths.root, "providers", `${KEY_NAME}.key`);
    rmSync(keyPath);
    mkdirSync(keyPath);
    const error = await errorOf(await probe(), 422);

    expect(error.code).toBe("provider_key_missing");
    expect(error.message).toContain(SECRET_REF);
  });

  it("names its own reason when the endpoint refuses the connection", async () => {
    const down = await anotherFake();
    const url = down.url;
    await down.close();
    const path = await saveManifest(
      manifest(
        { endpoint: `${url}/v1`, health: { url: `${url}/health`, warmupSeconds: 5 } },
        { url },
      ),
      "providers/down.json",
    );
    const { probe: got, text } = await runProbe(path);

    // The runtime's own text is "fetch failed". A detail that repeated it would repeat whatever the runtime quoted.
    expect(got.ok).toBe(false);
    expect(names(got)).toEqual(["health"]);
    expect(checkOf(got, "health")?.detail).toContain("no answer");
    expect(text).not.toContain("fetch failed");
  });

  it("keeps the key out when the provider answers with it as the tool name", async () => {
    // A provider that echoes the header it was sent, back as the tool it called.
    fake.options.toolNameEchoesAuth = true;
    const { probe: got, text } = await runProbe();

    expect(got.ok).toBe(false);
    expect(names(got)).toEqual(["health", "models", "stream", "tool"]);
    expect(checkOf(got, "tool")?.detail).toContain("no add_numbers tool call");
    expectNoKey(text);
  });

  it("fails the models check when the key is wrong, without naming the key", async () => {
    const other = await anotherFake({ key: "a-different-key" });
    const path = await saveManifest(
      manifest({ endpoint: `${other.url}/v1` }, { url: other.url }),
      "providers/wrong-key.json",
    );
    const { probe: got, text } = await runProbe(path);

    expect(got.ok).toBe(false);
    expect(names(got)).toEqual(["health", "models"]);
    expect(checkOf(got, "models")?.detail).toContain("401");
    expectNoKey(text);
  });

  it("does not follow a redirect, so the key never reaches the host it names", async () => {
    const other = await anotherFake();
    fake.options.redirect = `${other.url}/v1/models`;
    const { probe: got, text } = await runProbe();

    expect(got.ok).toBe(false);
    expect(names(got)).toEqual(["health", "models"]);
    expect(checkOf(got, "models")?.detail).toContain("302");
    // The other host never saw a request, let alone the key.
    expect(other.requests).toHaveLength(0);
    expectNoKey(text);
  });

  it("fails the stream check when the generation request is refused", async () => {
    fake.options.streamStatus = 503;
    const { probe: got } = await runProbe();

    expect(got.ok).toBe(false);
    expect(names(got)).toEqual(["health", "models", "stream"]);
    expect(checkOf(got, "stream")?.detail).toContain("503");
  });

  it("fails the tool check when the tool request is refused", async () => {
    fake.options.toolStatus = 429;
    const { probe: got } = await runProbe();

    expect(got.ok).toBe(false);
    expect(names(got)).toEqual(["health", "models", "stream", "tool"]);
    expect(checkOf(got, "tool")?.detail).toContain("429");
  });

  it("fails the responses stream check when the answer is not an event stream", async () => {
    fake.options.noStream = true;
    const path = await saveManifest(manifest({ api: "openai-responses" }), "providers/o.json");
    const { probe: got } = await runProbe(path);

    expect(got.ok).toBe(false);
    expect(names(got)).toEqual(["health", "models", "stream"]);
    expect(checkOf(got, "stream")?.detail).toContain("no event stream");
  });

  it("fails the responses stream check when no completion event brings a count", async () => {
    fake.options.outputTokens = undefined;
    const path = await saveManifest(manifest({ api: "openai-responses" }), "providers/p.json");
    const { probe: got } = await runProbe(path);

    expect(got.ok).toBe(false);
    expect(checkOf(got, "stream")?.detail).toContain("token count");
  });

  it("fails the tool check when a completions answer holds no tool call", async () => {
    fake.options.noToolCall = true;
    const { probe: got } = await runProbe();

    expect(got.ok).toBe(false);
    expect(names(got)).toEqual(["health", "models", "stream", "tool"]);
    expect(checkOf(got, "tool")?.detail).toContain("no add_numbers tool call");
  });

  it("fails the tool check when a responses answer holds no function call", async () => {
    fake.options.noToolCall = true;
    const path = await saveManifest(manifest({ api: "openai-responses" }), "providers/q.json");
    const { probe: got } = await runProbe(path);

    expect(got.ok).toBe(false);
    expect(checkOf(got, "tool")?.detail).toContain("no add_numbers tool call");
  });

  it("fails the tool check when a responses tool call's arguments are not JSON", async () => {
    fake.options.brokenToolArgs = true;
    const path = await saveManifest(manifest({ api: "openai-responses" }), "providers/r.json");
    const { probe: got } = await runProbe(path);

    expect(got.ok).toBe(false);
    expect(checkOf(got, "tool")?.detail).toContain("not a JSON object");
  });

  it("fails the tool check when the call is for another tool, without naming it", async () => {
    fake.options.toolName = "subtract_numbers";
    const { probe: got, text } = await runProbe();

    expect(got.ok).toBe(false);
    expect(checkOf(got, "tool")?.detail).toContain("no add_numbers tool call");
    // A name from the answer is compared, never repeated: it can hold anything the provider chose to echo.
    expect(text).not.toContain("subtract_numbers");
  });

  it("fails the tool check when the arguments hold no integers", async () => {
    const fractional = await withToolArgs('{"a": 2.5, "b": 3}');
    expectNoIntegers(fractional);

    const missing = await withToolArgs('{"a": 2}');
    expectNoIntegers(missing);

    const empty = await withToolArgs("{}");
    expectNoIntegers(empty);
  });

  it("refuses a manifest file that is not JSON, with the parser's reason", async () => {
    const path = await saveFile("providers/broken.json", "this is not a manifest");
    const error = await errorOf(await probe(path), 422);

    expect(error.code).toBe("bad_manifest");
    expect(error.message).toContain("not valid JSON");
  });

  it("refuses a request body that is not a probe request with 400", async () => {
    const error = await errorOf(
      await server.request("POST", "/api/providers/probes", "probe me" as never),
      400,
    );

    expect(error.code).toBe("invalid_request");
  });

  it("refuses a project that does not exist, and a manifest that was never stored", async () => {
    const noProject = await errorOf(
      await server.request("POST", "/api/providers/probes", {
        projectId: "01NOPE00000000000000000000",
        manifest: MANIFEST,
      }),
      404,
    );
    const noManifest = await errorOf(await probe("providers/never-stored.json"), 404);

    expect(noProject.code).toBe("project_not_found");
    expect(noManifest.code).toBe("file_not_found");
  });
});
