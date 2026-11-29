import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifactsModule } from "@pi-spore/mod-artifacts/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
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

/** The modules under test. The fetch timeout is short, so a server that never answers cannot hang a test. */
const modules = (timeoutMs: number) => [
  projectsModule,
  vcsGitModule,
  vcsFolderModule,
  workspacesModule,
  artifactsModule,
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
function manifest(overrides: Record<string, unknown> = {}, at = fake): Record<string, unknown> {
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
    fake.options.outputTokens = 4_000; // more than the 32 tokens the probe asked for
    const path = await saveManifest(manifest(), "providers/o.json");

    const { probe: got } = await runProbe(path);

    expect(got.ok).toBe(false);
    expect(names(got)).toEqual(["health", "models", "stream"]);
    expect(checkOf(got, "stream")?.detail).toContain("4000");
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
    for (const text of [...texts, JSON.stringify(rows), logged.join("\n")]) {
      expect(text).not.toContain(TEST_KEY);
    }
    // The key file still holds it: only the reporting is clean.
    expect(readFileSync(join(server.paths.root, "providers", `${KEY_NAME}.key`), "utf8")).toContain(
      TEST_KEY,
    );
  });
});
