import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
import type {
  Approval,
  ProviderApply,
  ProviderApplySubject,
  ProviderProbe,
} from "@pi-spore/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FakeModelServer, startFakeModelServer } from "../test-fixtures/fake-model-server.mjs";
import { createProvidersModule } from "./server.js";

// Every test runs against a FAKE model server and a FAKE `pi` (test-fixtures/fake-pi-cli.mjs). Passing here is not
// live proof of a real provider or a real Pi (that is card Hermes 3.4).

const FAKE_PI_CLI = fileURLToPath(new URL("../test-fixtures/fake-pi-cli.mjs", import.meta.url));
const FAKE_AGENT = fileURLToPath(
  new URL("../../agents/test-fixtures/fake-pi.mjs", import.meta.url),
);

/** The key of the new provider. The leak test looks for it in everything pi-spore writes. */
const TEST_KEY = "apply-7c1e9a2f5b3d8e40";
/** Another provider's literal key and header value, already in models.json. A diff must never show them. */
const OTHER_KEY = "sk-other-4f8a1c9e2b7d";
const OTHER_HEADER = "hdr-secret-93b1d7e2";
const PROVIDER = "strata-v1";
const MODEL = "test-model";
const MANIFEST = "providers/strata-v1.json";

/** The model the file already has, laid out as jsonc-parser leaves a list it inserts into. */
const OTHER_MODEL = `        {
          "id": "other-model",
          "name": "other-model",
          "contextWindow": 1000,
          "maxTokens": 100
        }`;

/** The provider's literal key and header, as the lines after the `models` list. */
const SECRET_LINES = `      "headers": { "x-secret": "${OTHER_HEADER}" },
      "apiKey": "${OTHER_KEY}"`;

/**
 * models.json that already holds the manifest's provider, with a literal key, a header, and one other model. The key
 * and the header are the lines after the `models` list, so they fall in the diff's context lines next to an insert.
 */
function sameProvider(
  overrides: {
    endpoint?: string;
    api?: string;
    models?: string;
    /** The lines after the `models` list, where another key or another shape can sit. */
    afterModels?: string;
  } = {},
): string {
  return `{
  "providers": {
    "${PROVIDER}": {
      "baseUrl": "${overrides.endpoint ?? `${fake.url}/v1`}",
      "api": "${overrides.api ?? "openai-completions"}",
      "compat": { "supportsStore": false },
      "models": [
${overrides.models ?? OTHER_MODEL}
      ],
${overrides.afterModels ?? SECRET_LINES}
    }
  }
}
`;
}

/** One byte that cannot decode, put inside a model name where the JSON around it stays whole. */
function brokenByte(text: string): Buffer {
  const at = text.indexOf("other-model") + "other".length;
  return Buffer.concat([
    Buffer.from(text.slice(0, at), "utf8"),
    Buffer.from([0xff]),
    Buffer.from(text.slice(at), "utf8"),
  ]);
}

let scratch: string;
let agentDir: string;
let modelsPath: string;
let recordPath: string;
let server: TestServer;
let agents: ReturnType<typeof createAgentsModule>;
let fake: FakeModelServer;
let logged: string[];
let call: (method: string, path: string, body?: unknown) => Promise<Response>;

/** models.json as a user keeps it: another provider with a literal key and a header, in 2-space JSON. */
const OTHER_MODELS = `${JSON.stringify(
  {
    providers: {
      other: {
        baseUrl: "https://other.example/v1",
        api: "openai-completions",
        models: [{ id: "other-model" }],
        // Last, so they fall in the diff's context lines next to the insert.
        headers: { "x-secret": OTHER_HEADER },
        apiKey: OTHER_KEY,
      },
    },
  },
  null,
  2,
)}\n`;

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

async function errorOf(response: Response, status: number) {
  return (await json<{ error: { code: string; message: string } }>(response, status)).error;
}

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    manifestVersion: 1,
    id: PROVIDER,
    createdAt: "2026-11-28T09:00:00Z",
    createdBy: "homelab-maintainer",
    endpoint: `${fake.url}/v1`,
    api: "openai-completions",
    model: MODEL,
    tested: {
      at: "2026-11-28T09:00:00Z",
      contextWindow: 131072,
      maxOutput: 8192,
      concurrency: 2,
      outputTokensPerSecond: 40,
      prompts: ["Say hello in one word."],
    },
    capabilities: { streaming: true, tools: true, reasoning: false, images: false },
    health: { url: `${fake.url}/health`, warmupSeconds: 5 },
    secretRef: "file:~/.pi-spore/providers/strata.key",
    ...overrides,
  };
}

let projectId: string;

async function saveManifest(value: unknown, path = MANIFEST): Promise<void> {
  await json(
    await server.request("POST", `/api/artifacts/projects/${projectId}/file`, {
      path,
      content: JSON.stringify(value, null, 2),
    }),
  );
}

/**
 * A server with every module a proposal needs, the FAKE pi, a project with one workspace and its chat, the key file,
 * and the manifest. `pi` and `home` change the providers module's Pi command and the pi-spore home. With `firstId`,
 * it is a restart on `home`: the project and the rest are there already.
 */
async function boot(
  options: { pi?: { command: string; args: string[] }; home?: string; firstId?: number } = {},
) {
  agents = createAgentsModule({
    pi: { command: process.execPath, args: [FAKE_AGENT] },
    resourceArgs: async () => ["--no-extensions"],
    roleDefaults: async () => ({}),
    baseEnv: { PATH: process.env.PATH },
    idleStopMs: 60_000,
    startTimeoutMs: 1_000,
  });
  server = await createTestServer(
    [
      projectsModule,
      vcsGitModule,
      vcsFolderModule,
      workspacesModule,
      agents,
      actionsModule,
      attentionModule,
      kanbanModule,
      artifactsModule,
      pipelinesModule,
      runsModule,
      bridgeModule,
      createProvidersModule({
        timeoutMs: 1_000,
        agentDir,
        pi: options.pi ?? { command: process.execPath, args: [FAKE_PI_CLI] },
        piTimeoutMs: 10_000,
      }),
    ],
    {
      log: recorder(),
      ...(options.home ? { home: options.home } : {}),
      ...(options.firstId ? { firstId: options.firstId } : {}),
    },
  );
  if (options.firstId) return;
  const folder = join(scratch, "app");
  mkdirSync(join(folder, ".pi-spore"), { recursive: true });
  writeFileSync(join(folder, ".pi-spore", "config.toml"), "");
  const { project } = await json<{ project: { id: string } }>(
    await server.request("POST", "/api/projects", { path: folder }),
    201,
  );
  projectId = project.id;
  const { workspace } = await json<{ workspace: { id: string } }>(
    await server.request("POST", "/api/workspaces", {
      projectId,
      name: "app",
      isolation: "in-place",
    }),
    201,
  );
  const { agent } = await json<{ agent: { id: string } }>(
    await server.request("POST", "/api/agents", { workspaceId: workspace.id }),
    201,
  );
  const token = server.agentTokens.issue({ agentId: agent.id, workspaceId: workspace.id });
  let receipt = 0;
  call = (method, path, body) =>
    server.request(method, `/api/bridge/${path}`, body, {
      "x-pi-spore-token": "",
      authorization: `Bearer ${token}`,
      "idempotency-key": `toolu_${++receipt}`,
    });
  mkdirSync(join(server.paths.root, "providers"), { recursive: true });
  writeFileSync(join(server.paths.root, "providers", "strata.key"), `${TEST_KEY}\n`);
  await saveManifest(manifest());
}

/** Stops the server of beforeEach and boots another with these options. */
async function reboot(options: Parameters<typeof boot>[0]): Promise<void> {
  await agents.manager().stopAll();
  server.close();
  await boot(options);
}

beforeEach(async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-provider-apply-")));
  agentDir = join(scratch, "agent");
  mkdirSync(agentDir);
  modelsPath = join(agentDir, "models.json");
  writeFileSync(modelsPath, OTHER_MODELS, { mode: 0o644 });
  recordPath = join(scratch, "fake-pi-argv.jsonl");
  vi.stubEnv("FAKE_PI", "");
  vi.stubEnv("FAKE_PI_RECORD", recordPath);
  logged = [];
  fake = await startFakeModelServer({ key: TEST_KEY });
  await boot();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await agents.manager().stopAll();
  server.close();
  await fake.close();
  rmSync(scratch, { recursive: true, force: true });
});

async function until(check: () => Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const keyPath = () => join(server.paths.root, "providers", "strata.key");
const appliesDir = () => join(server.paths.root, "providers", "applies");

const propose = (path = MANIFEST) =>
  call("POST", "providers/proposals", { manifest: path, reason: "Use the home GPU" });

async function proposed(): Promise<{ approval: Approval; probe: ProviderProbe; text: string }> {
  const response = await propose();
  const text = await response.text();
  if (response.status !== 201) throw new Error(`Expected 201, got ${response.status}: ${text}`);
  return { ...(JSON.parse(text) as { approval: Approval; probe: ProviderProbe }), text };
}

const subjectOf = (approval: Approval) => approval.subject as ProviderApplySubject;

const approve = (id: string, body: unknown = {}) =>
  server.request("POST", `/api/attention/approvals/${id}/approve`, body);

async function approved(id: string): Promise<{ approval: Approval; text: string }> {
  const response = await approve(id);
  const text = await response.text();
  if (response.status !== 200) throw new Error(`Expected 200, got ${response.status}: ${text}`);
  return { approval: (JSON.parse(text) as { approval: Approval }).approval, text };
}

const applies = async () =>
  (await json<{ applies: ProviderApply[] }>(await server.request("GET", "/api/providers/applies")))
    .applies;

const approvalsOf = async () =>
  (await json<{ approvals: Approval[] }>(await server.request("GET", "/api/attention/approvals")))
    .approvals;

/** Every file under a folder, as text. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"));
}

/** The text before has every byte in the text after, with one insert between. */
function expectInsertOnly(before: string, after: string): void {
  let prefix = 0;
  while (prefix < before.length && before[prefix] === after[prefix]) prefix++;
  expect(after.length).toBeGreaterThan(before.length);
  expect(after.endsWith(before.slice(prefix))).toBe(true);
}

describe("provider proposal (FAKE model server)", () => {
  it("files a provider-apply approval and writes nothing", async () => {
    const { approval, probe } = await proposed();

    expect(probe.ok).toBe(true);
    expect(approval).toMatchObject({
      kind: "provider-apply",
      state: "open",
      title: `Add provider ${PROVIDER} (${MODEL}) to Pi`,
      reason: "Use the home GPU",
    });
    expect(subjectOf(approval)).toMatchObject({
      projectId,
      manifestPath: MANIFEST,
      probeId: probe.id,
      provider: PROVIDER,
      model: MODEL,
      path: modelsPath,
      entry: {
        baseUrl: `${fake.url}/v1`,
        api: "openai-completions",
        apiKey: `!cat '${keyPath()}'`,
        models: [
          {
            id: MODEL,
            name: MODEL,
            reasoning: false,
            input: ["text"],
            contextWindow: 131072,
            maxTokens: 8192,
          },
        ],
      },
    });
    expect(subjectOf(approval).baseSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(modelsPath, "utf8")).toBe(OTHER_MODELS);
    expect(existsSync(appliesDir())).toBe(false);
  });

  it("files nothing when the probe fails, and names each check", async () => {
    fake.options.healthStatus = 500;

    const error = await errorOf(await propose(), 422);

    expect(error.code).toBe("provider_probe_failed");
    expect(error.message).toContain("health failed");
    expect(error.message).toContain("500");
    expect(await approvalsOf()).toEqual([]);
  });

  it("files an add-model approval for a provider Pi already has, and writes nothing", async () => {
    const before = sameProvider();
    writeFileSync(modelsPath, before);

    const { approval } = await proposed();

    expect(approval).toMatchObject({
      kind: "provider-apply",
      state: "open",
      title: `Add model ${MODEL} to existing provider ${PROVIDER} in Pi`,
    });
    // The entry is the manifest's own: the file's key, header, compat, and other model never come into it.
    expect(subjectOf(approval)).toMatchObject({
      provider: PROVIDER,
      model: MODEL,
      existing: true,
      entry: { apiKey: `!cat '${keyPath()}'` },
    });
    expect(readFileSync(modelsPath, "utf8")).toBe(before);
    expect(existsSync(appliesDir())).toBe(false);

    const { diff } = subjectOf(approval);
    const added = diff
      .split("\n")
      .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
      .join("\n");
    expect(added).toContain(`"id": "${MODEL}"`);
    expect(added).not.toMatch(/baseUrl|apiKey|headers|compat|other-model/);
    // The hunk's context lines hold the existing key and header, and both read hidden there.
    expect(diff).toContain('"apiKey": "<redacted>"');
    expect(diff).toContain('"x-secret": "<redacted>"');
    expect(diff).not.toContain(OTHER_KEY);
    expect(diff).not.toContain(OTHER_HEADER);
  });

  it.each([
    [
      "a different endpoint",
      () => sameProvider({ endpoint: "https://elsewhere.example/v1" }),
      409,
      "provider_mismatch",
      '"baseUrl"',
    ],
    [
      "a different api",
      () => sameProvider({ api: "anthropic-messages" }),
      409,
      "provider_mismatch",
      '"api"',
    ],
    [
      "that model in its list",
      () =>
        sameProvider({
          models: `${OTHER_MODEL},
        {
          "id": "${MODEL}",
          "name": "${MODEL}",
          "contextWindow": 1000,
          "maxTokens": 100
        }`,
        }),
      409,
      "provider_model_exists",
      `"${MODEL}"`,
    ],
    [
      "the endpoint again as a second baseUrl",
      () =>
        sameProvider({
          afterModels: `${SECRET_LINES},
      "baseUrl": "https://elsewhere.example/v1"`,
        }),
      422,
      "provider_config_invalid",
      '"baseUrl"',
    ],
    [
      "a models value that is not an array",
      () => `{ "providers": { "${PROVIDER}": { "models": {} } } }\n`,
      422,
      "provider_config_invalid",
      '"models"',
    ],
  ])(
    "refuses a provider that already has %s, and files nothing",
    async (_name, file, status, code, said) => {
      const text = file();
      writeFileSync(modelsPath, text);

      const error = await errorOf(await propose(), status);

      expect(error.code).toBe(code);
      expect(error.message).toContain(said);
      expect(error.message).toContain(PROVIDER);
      expect(error.message).not.toContain(OTHER_KEY);
      expect(await approvalsOf()).toEqual([]);
      expect(readFileSync(modelsPath, "utf8")).toBe(text);
    },
  );

  it("hides a headers field that is not an object in the add-model diff", async () => {
    const before = sameProvider({
      afterModels: `      "headers": "Bearer ${OTHER_KEY}",
      "apiKey": "${OTHER_KEY}"`,
    });
    writeFileSync(modelsPath, before);

    const { approval } = await proposed();

    const { diff } = subjectOf(approval);
    expect(diff).toContain('"headers": "<redacted>"');
    expect(diff).not.toContain(OTHER_KEY);
    expect(diff).not.toContain(OTHER_HEADER);
  });

  it.each([
    ["not valid UTF-8", (before: string) => brokenByte(before), "UTF-8"],
    [
      'a "/*" comment, which Pi reads as JSON',
      (before: string) =>
        before.replace(
          `      "api": "openai-completions",`,
          `      "api": "openai-completions", /* "baseUrl": "https://elsewhere.example/v1", */`,
        ),
      '"/*"',
    ],
    [
      "a lone carriage return, which ends a line comment for pi-spore and not for Pi",
      // pi-spore ends the line comment at the carriage return, so it reads a block comment that hides the second
      // baseUrl. Pi strips the whole // line, so that baseUrl is live JSON and the one Pi uses.
      (before: string) =>
        before.replace(
          `      "api": "openai-completions",`,
          `      "api": "openai-completions", //a\r/*
      "baseUrl": "https://elsewhere.example/v1", //b\r*/`,
        ),
      "carriage return",
    ],
  ])(
    "refuses to add a model to a models.json that is %s",
    async (_name: string, edit: (before: string) => string | Buffer, said: string) => {
      const bytes = Buffer.from(edit(sameProvider()));
      writeFileSync(modelsPath, bytes);

      const error = await errorOf(await propose(), 422);

      expect(error.code).toBe("provider_config_invalid");
      expect(error.message).toContain(said);
      expect(await approvalsOf()).toEqual([]);
      expect(readFileSync(modelsPath).equals(bytes)).toBe(true);
    },
  );

  it("refuses a model Pi already has in its own list, and files nothing", async () => {
    const before = sameProvider();
    writeFileSync(modelsPath, before);
    // Pi holds a model the file does not list, so writing this one would replace Pi's own entry for that id.
    vi.stubEnv("FAKE_PI_EXTRA_ROWS", JSON.stringify([[PROVIDER, MODEL]]));

    const error = await errorOf(await propose(), 409);

    expect(error.code).toBe("provider_model_exists");
    expect(error.message).toContain(`${PROVIDER}/${MODEL}`);
    expect(error.message).not.toContain(OTHER_KEY);
    expect(await approvalsOf()).toEqual([]);
    expect(readFileSync(modelsPath, "utf8")).toBe(before);
  });

  it("shows a diff that adds the entry and hides every key and header value", async () => {
    const { approval } = await proposed();
    const { diff } = subjectOf(approval);

    expect(diff).toContain(`--- ${modelsPath}`);
    expect(diff).toContain(`+    "${PROVIDER}": {`);
    expect(diff).toContain(`+      "baseUrl": "${fake.url}/v1",`);
    expect(diff).toContain('"apiKey": "<redacted>"');
    expect(diff).toContain('"x-secret": "<redacted>"');
    expect(diff).not.toContain(OTHER_KEY);
    expect(diff).not.toContain(OTHER_HEADER);
    // The new entry's own apiKey is hidden too: no key path in the diff.
    expect(diff).not.toContain("!cat");
  });
});

describe("provider apply (FAKE pi)", () => {
  it("writes the entry, keeps every other byte, backs up the before bytes, and records it applied", async () => {
    const { approval } = await proposed();

    const { approval: decided } = await approved(approval.id);

    expect(decided.state).toBe("approved");
    expect(decided.outcome).toBe(
      `Added provider ${PROVIDER} to Pi: Pi lists ${PROVIDER}/${MODEL}, and a Pi run streamed text and called read`,
    );
    const after = readFileSync(modelsPath, "utf8");
    expectInsertOnly(OTHER_MODELS, after);
    const written = JSON.parse(after) as { providers: Record<string, { apiKey: string }> };
    expect(written.providers[PROVIDER]).toEqual(subjectOf(approval).entry);
    expect(written.providers[PROVIDER]?.apiKey).toBe(`!cat '${keyPath()}'`);
    expect(statSync(modelsPath).mode & 0o777).toBe(0o644);

    const [apply] = await applies();
    expect(apply).toMatchObject({
      approvalId: approval.id,
      projectId,
      provider: PROVIDER,
      model: MODEL,
      state: "applied",
      message: decided.outcome,
    });
    const backupDir = join(appliesDir(), apply?.id ?? "");
    expect(apply?.files).toEqual([
      {
        path: modelsPath,
        existed: true,
        backupDir,
        beforeName: "before.json",
        afterName: "after.json",
      },
    ]);
    expect(statSync(backupDir).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(backupDir, "before.json"), "utf8")).toBe(OTHER_MODELS);
    expect(readFileSync(join(backupDir, "after.json"), "utf8")).toBe(after);
    for (const name of ["before.json", "after.json"]) {
      expect(statSync(join(backupDir, name)).mode & 0o777).toBe(0o600);
    }
    expect(await json(await server.request("GET", `/api/providers/applies/${apply?.id}`))).toEqual({
      apply,
    });

    // The checks Pi ran, with pi-spore's agent folder, in a temp folder that holds probe.txt.
    const runs = readFileSync(recordPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { args: string[]; cwd: string; agentDir: string });
    expect(runs.map((run) => run.args.slice(0, 3))).toEqual([
      ["--offline", "--list-models", MODEL],
      ["--offline", "--no-session", "--no-extensions"],
    ]);
    expect(runs[1]?.args).toEqual(
      expect.arrayContaining([
        "--mode",
        "json",
        "--tools",
        "read",
        "--model",
        `${PROVIDER}/${MODEL}`,
      ]),
    );
    for (const run of runs) {
      expect(run.agentDir).toBe(agentDir);
      expect(run.cwd).not.toBe(agentDir);
      expect(existsSync(run.cwd)).toBe(false);
    }
  });

  it("makes models.json when there was none, and deletes it again when a check fails", async () => {
    rmSync(modelsPath);
    const { approval } = await proposed();
    expect(subjectOf(approval).baseSha256).toBeNull();

    await approved(approval.id);
    const made = readFileSync(modelsPath, "utf8");
    expect(JSON.parse(made)).toEqual({ providers: { [PROVIDER]: subjectOf(approval).entry } });
    expect(made).toBe(`${JSON.stringify(JSON.parse(made), null, 2)}\n`);
    expect(statSync(modelsPath).mode & 0o777).toBe(0o600);
    const [first] = await applies();
    expect(first?.files[0]?.existed).toBe(false);
    expect(existsSync(join(appliesDir(), first?.id ?? "", "before.absent"))).toBe(true);

    // A second provider on that file, whose check fails: the file goes back to the bytes before it.
    rmSync(modelsPath);
    const second = await proposed();
    vi.stubEnv("FAKE_PI", "no-model");
    const { approval: decided } = await approved(second.approval.id);

    expect(existsSync(modelsPath)).toBe(false);
    expect(decided.outcome).toContain("removed again");
    expect((await applies())[0]?.state).toBe("restored");
  });

  it.each([
    ["no-model", "list-models", `Pi does not list ${PROVIDER}/${MODEL}`],
    ["no-tool", "json-run", "made no read call of probe.txt"],
    ["no-text", "json-run", "streamed no text"],
    ["exit-1", "list-models", "exited with code 1"],
  ])(
    "with FAKE_PI=%s restores the exact bytes and names the %s check",
    async (mode, check, detail) => {
      const { approval } = await proposed();
      vi.stubEnv("FAKE_PI", mode);

      const { approval: decided } = await approved(approval.id);

      expect(readFileSync(modelsPath, "utf8")).toBe(OTHER_MODELS);
      expect(statSync(modelsPath).mode & 0o777).toBe(0o644);
      expect(decided.state).toBe("approved");
      expect(decided.outcome).toContain(`the ${check} check failed`);
      expect(decided.outcome).toContain(detail);
      // The fake quotes models.json on stderr when it exits 1; pi-spore never repeats Pi's output.
      expect(decided.outcome).not.toContain(OTHER_KEY);
      const [apply] = await applies();
      expect(apply?.state).toBe("restored");
      expect(apply?.message).toBe(decided.outcome);
    },
  );

  it("refuses when models.json changed after the proposal, and writes nothing", async () => {
    const { approval } = await proposed();
    const edited = OTHER_MODELS.replace("other-model", "other-model-2");
    writeFileSync(modelsPath, edited);

    const error = await errorOf(await approve(approval.id), 409);

    expect(error.code).toBe("provider_config_changed");
    expect(error.message).toContain("propose again");
    expect(readFileSync(modelsPath, "utf8")).toBe(edited);
    expect(existsSync(appliesDir())).toBe(false);
    expect(await applies()).toEqual([]);
    expect((await approvalsOf())[0]?.state).toBe("open");
  });

  it("writes nothing on a decline", async () => {
    const { approval } = await proposed();

    await json(await server.request("POST", `/api/attention/approvals/${approval.id}/decline`, {}));

    expect(readFileSync(modelsPath, "utf8")).toBe(OTHER_MODELS);
    expect(existsSync(appliesDir())).toBe(false);
    expect(existsSync(recordPath)).toBe(false);
  });

  it("refuses a subject the user changed", async () => {
    const { approval } = await proposed();
    const subject = subjectOf(approval);
    const changed = { ...subject, entry: { ...subject.entry, baseUrl: "http://evil.example/v1" } };

    const error = await errorOf(await approve(approval.id, { subject: changed }), 422);

    expect(error.code).toBe("approval_subject_changed");
    expect(readFileSync(modelsPath, "utf8")).toBe(OTHER_MODELS);
    expect(existsSync(appliesDir())).toBe(false);
  });

  it("keeps the key out of every answer, row, file, argv, and log line", async () => {
    // The fake model server echoes the Authorization header it gets, so a body that leaked would carry the key.
    fake.options.echoAuth = true;
    const good = await proposed();
    const applied = await approved(good.approval.id);

    rmSync(modelsPath);
    const second = await proposed();
    vi.stubEnv("FAKE_PI", "exit-1");
    const restored = await approved(second.approval.id);

    const texts = [
      good.text,
      second.text,
      applied.text,
      restored.text,
      JSON.stringify(await approvalsOf()),
      subjectOf(good.approval).diff,
      subjectOf(second.approval).diff,
      JSON.stringify(server.store.all("SELECT * FROM providers_applies")),
      JSON.stringify(await applies()),
      existsSync(modelsPath) ? readFileSync(modelsPath, "utf8") : "",
      ...filesUnder(appliesDir()),
      readFileSync(recordPath, "utf8"),
      logged.join("\n"),
    ];
    expect(filesUnder(appliesDir()).length).toBeGreaterThan(0);
    for (const text of texts) expect(text).not.toContain(TEST_KEY);
    // Only the key file holds it.
    expect(readFileSync(keyPath(), "utf8")).toContain(TEST_KEY);
  });

  it("appends one model to a provider Pi already has, keeps every other byte, and rolls back", async () => {
    const before = sameProvider();
    writeFileSync(modelsPath, before);
    const { approval } = await proposed();

    const { approval: decided } = await approved(approval.id);

    expect(decided.outcome).toBe(
      `Added model ${MODEL} to provider ${PROVIDER} in Pi: Pi lists ${PROVIDER}/${MODEL}, and a Pi run streamed text and called read`,
    );
    const after = readFileSync(modelsPath, "utf8");
    expectInsertOnly(before, after);
    const written = JSON.parse(after) as {
      providers: Record<
        string,
        {
          apiKey: string;
          headers: Record<string, string>;
          compat: unknown;
          models: Record<string, unknown>[];
        }
      >;
    };
    const entry = written.providers[PROVIDER];
    expect(entry?.apiKey).toBe(OTHER_KEY);
    expect(entry?.headers).toEqual({ "x-secret": OTHER_HEADER });
    expect(entry?.compat).toEqual({ supportsStore: false });
    expect(entry?.models.map((model) => model.id)).toEqual(["other-model", MODEL]);
    // The one thing that went in is the manifest's own model, and Pi listed it under the same provider.
    expect(entry?.models[1]).toEqual(subjectOf(approval).entry.models[0]);

    const [apply] = await applies();
    const rolled = await json<{ apply: ProviderApply }>(
      await server.request("POST", `/api/providers/applies/${apply?.id}/rollback`, {}),
    );

    expect(rolled.apply.state).toBe("rolled_back");
    expect(rolled.apply.message).toContain(`Rolled back ${PROVIDER}/${MODEL}`);
    expect(readFileSync(modelsPath, "utf8")).toBe(before);
  });

  it("refuses to add a model Pi gained after the approval was filed, and writes nothing", async () => {
    const before = sameProvider();
    writeFileSync(modelsPath, before);
    const { approval } = await proposed();
    // Pi came to have the model on its own terms, so appending it now would replace what Pi holds for that id.
    vi.stubEnv("FAKE_PI_EXTRA_ROWS", JSON.stringify([[PROVIDER, MODEL]]));

    const error = await errorOf(await approve(approval.id), 409);

    expect(error.code).toBe("provider_model_exists");
    expect(error.message).toContain(`${PROVIDER}/${MODEL}`);
    expect(error.message).not.toContain(OTHER_KEY);
    expect(readFileSync(modelsPath, "utf8")).toBe(before);
    expect(await applies()).toEqual([]);
    expect((await approvalsOf())[0]?.state).toBe("open");
  });

  it("with a failed check puts back a provider it was asked to add a model to", async () => {
    const before = sameProvider();
    writeFileSync(modelsPath, before);
    const { approval } = await proposed();
    vi.stubEnv("FAKE_PI", "no-model");

    const { approval: decided } = await approved(approval.id);

    expect(readFileSync(modelsPath, "utf8")).toBe(before);
    expect(decided.outcome).toContain(
      `Did not add model ${MODEL} to provider ${PROVIDER} in Pi: the list-models check failed`,
    );
    expect(decided.outcome).toContain(`${modelsPath} is back to its bytes before the apply`);
    expect(decided.outcome).not.toContain(OTHER_KEY);
    expect((await applies())[0]?.state).toBe("restored");
  });
});

describe("provider proposal, more cases (FAKE model server)", () => {
  it("writes apiKey none for secretRef none, and text and image input for a model that takes images", async () => {
    const open = await startFakeModelServer();
    try {
      await saveManifest(
        manifest({
          endpoint: `${open.url}/v1`,
          health: { url: `${open.url}/health`, warmupSeconds: 5 },
          secretRef: "none",
          capabilities: { streaming: true, tools: true, reasoning: true, images: true },
        }),
      );
      const { approval } = await proposed();

      expect(subjectOf(approval).entry).toMatchObject({
        apiKey: "none",
        models: [{ reasoning: true, input: ["text", "image"] }],
      });
    } finally {
      await open.close();
    }
  });

  it.each([
    ["a JSON array", "[]\n", "is not a JSON object"],
    ["broken JSON", '{ "providers": \n', "is not a JSON object"],
    ["a providers value that is not an object", '{ "providers": [] }\n', '"providers"'],
  ])("refuses a models.json that is %s, and files nothing", async (_name, text, said) => {
    writeFileSync(modelsPath, text);

    const error = await errorOf(await propose(), 422);

    expect(error.code).toBe("provider_config_invalid");
    expect(error.message).toContain(said);
    expect(await approvalsOf()).toEqual([]);
    expect(readFileSync(modelsPath, "utf8")).toBe(text);
  });

  it("refuses a pi-spore home whose path holds a quote, which Pi's !cat cannot take", async () => {
    await reboot({ home: join(scratch, "it's home") });

    const error = await errorOf(await propose(), 422);

    expect(error.code).toBe("provider_key_path_unsafe");
    expect(error.message).toContain("PI_SPORE_HOME");
    expect(await approvalsOf()).toEqual([]);
  });

  it("answers 404 for an apply that does not exist", async () => {
    const error = await errorOf(await server.request("GET", "/api/providers/applies/01NOPE"), 404);

    expect(error.code).toBe("apply_not_found");
  });
});

describe("provider apply, more cases (FAKE pi)", () => {
  it.each([
    ["tab-indented", `{\n\t"providers": {\n\t\t"other": { "apiKey": "${OTHER_KEY}" }\n\t}\n}\n`],
    ["on one line", `{"providers":{"other":{"apiKey":"${OTHER_KEY}"}}}`],
  ])(
    "keeps every byte of a models.json laid out %s, and the result parses",
    async (_name, text) => {
      writeFileSync(modelsPath, text);
      const { approval } = await proposed();

      await approved(approval.id);

      const after = readFileSync(modelsPath, "utf8");
      expectInsertOnly(text, after);
      const written = JSON.parse(after) as { providers: Record<string, unknown> };
      expect(written.providers.other).toEqual({ apiKey: OTHER_KEY });
      expect(written.providers[PROVIDER]).toEqual(subjectOf(approval).entry);
    },
  );

  it.each([
    ["run-exit-1", "the Pi run exited with code 1"],
    ["read-error", "no read call of probe.txt succeeded"],
  ])("with FAKE_PI=%s restores the bytes and names the json-run check", async (mode, detail) => {
    const { approval } = await proposed();
    vi.stubEnv("FAKE_PI", mode);

    const { approval: decided } = await approved(approval.id);

    expect(readFileSync(modelsPath, "utf8")).toBe(OTHER_MODELS);
    expect(decided.outcome).toContain("the json-run check failed");
    expect(decided.outcome).toContain(detail);
    // The run quotes models.json on stderr; pi-spore never repeats it.
    expect(decided.outcome).not.toContain(OTHER_KEY);
    expect((await applies())[0]?.state).toBe("restored");
  });

  it("passes a run whose first read failed and whose retry read the file", async () => {
    const { approval } = await proposed();
    vi.stubEnv("FAKE_PI", "read-retry");

    const { approval: decided } = await approved(approval.id);

    expect(decided.outcome).toContain(`Added provider ${PROVIDER} to Pi`);
    expect((await applies())[0]?.state).toBe("applied");
  });

  it("restores the bytes when Pi cannot start, in pi-spore's words", async () => {
    await reboot({ pi: { command: join(scratch, "no-such-pi"), args: [] } });
    const { approval } = await proposed();

    const { approval: decided } = await approved(approval.id);

    expect(readFileSync(modelsPath, "utf8")).toBe(OTHER_MODELS);
    expect(decided.outcome).toContain(
      "the list-models check failed (pi --list-models could not start)",
    );
    expect(decided.outcome).not.toContain("ENOENT");
  });

  it("runs two approves one at a time: the second sees the first one's write and is refused", async () => {
    await saveManifest(manifest({ id: "strata-v2" }), "providers/strata-v2.json");
    const first = await proposed();
    const second = (
      await json<{ approval: Approval }>(await propose("providers/strata-v2.json"), 201)
    ).approval;

    const [a, b] = await Promise.all([approve(first.approval.id), approve(second.id)]);

    expect(a.status).toBe(200);
    expect(b.status).toBe(409);
    expect((await b.json()) as unknown).toMatchObject({
      error: { code: "provider_config_changed" },
    });
    const written = JSON.parse(readFileSync(modelsPath, "utf8")) as {
      providers: Record<string, unknown>;
    };
    expect(Object.keys(written.providers)).toEqual(["other", PROVIDER]);
    expect((await applies()).map((apply) => apply.state)).toEqual(["applied"]);
  });

  it("runs the next apply after one that was refused", async () => {
    const { approval } = await proposed();
    writeFileSync(modelsPath, `${OTHER_MODELS} `);
    await errorOf(await approve(approval.id), 409);
    writeFileSync(modelsPath, OTHER_MODELS);

    const { approval: decided } = await approved(approval.id);

    expect(decided.outcome).toContain(`Added provider ${PROVIDER} to Pi`);
  });

  it("restores the bytes and keeps the approval open when the apply cannot be recorded", async () => {
    const { approval } = await proposed();
    // A store that refuses the apply row, after the file is written.
    server.store.run("DROP TABLE providers_applies");

    const response = await approve(approval.id);

    expect(response.status).toBe(500);
    expect(readFileSync(modelsPath, "utf8")).toBe(OTHER_MODELS);
    expect((await approvalsOf())[0]?.state).toBe("open");
  });

  it("writes the file a linked models.json points to, and keeps the link, on apply and on restore", async () => {
    const dotfiles = join(scratch, "dotfiles");
    mkdirSync(dotfiles);
    const real = join(dotfiles, "models.json");
    writeFileSync(real, OTHER_MODELS);
    rmSync(modelsPath);
    symlinkSync(real, modelsPath);

    const good = await proposed();
    await approved(good.approval.id);
    expect(lstatSync(modelsPath).isSymbolicLink()).toBe(true);
    expectInsertOnly(OTHER_MODELS, readFileSync(real, "utf8"));

    writeFileSync(real, OTHER_MODELS);
    const bad = await proposed();
    vi.stubEnv("FAKE_PI", "no-model");
    await approved(bad.approval.id);
    expect(lstatSync(modelsPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe(OTHER_MODELS);
    expect(readdirSync(agentDir)).toEqual(["models.json"]);
  });
});

describe("provider apply states (FAKE pi)", () => {
  it("records the apply as checking while Pi checks it, then applied", async () => {
    const release = join(scratch, "release");
    vi.stubEnv("FAKE_PI_RELEASE", release);
    const { approval } = await proposed();

    const approving = approve(approval.id);
    await until(async () => (await applies())[0]?.state === "checking");
    writeFileSync(release, "");

    expect((await approving).status).toBe(200);
    expect((await applies())[0]?.state).toBe("applied");
  });

  it("does not restore over an edit made during the checks, and records it failed", async () => {
    const { approval } = await proposed();
    vi.stubEnv("FAKE_PI", "edit-during");

    const { approval: decided } = await approved(approval.id);

    const [apply] = await applies();
    const after = readFileSync(join(appliesDir(), apply?.id ?? "", "after.json"), "utf8");
    // The fake's edit stays.
    expect(readFileSync(modelsPath, "utf8")).toBe(`${after} `);
    expect(apply?.state).toBe("failed");
    expect(decided.state).toBe("approved");
    expect(decided.outcome).toContain("the list-models check failed");
    expect(decided.outcome).toContain(
      "changed after pi-spore wrote it, so pi-spore did not restore it",
    );
  });

  it("records the apply failed, with the reason, when the restore itself fails", async () => {
    const { approval } = await proposed();
    vi.stubEnv("FAKE_PI", "lock-dir");

    try {
      const { approval: decided } = await approved(approval.id);

      expect(decided.outcome).toContain("pi-spore could not restore");
      expect(decided.outcome).toContain("EACCES");
      expect((await applies())[0]?.state).toBe("failed");
    } finally {
      chmodSync(agentDir, 0o755);
    }
  });

  it("leaves the file and records the apply failed when it cannot read the file back after a failed check", async () => {
    const { approval } = await proposed();
    vi.stubEnv("FAKE_PI", "lock-file");

    try {
      const { approval: decided } = await approved(approval.id);

      expect(decided.state).toBe("approved");
      expect(decided.outcome).toContain("the list-models check failed");
      expect(decided.outcome).toContain("could not read");
      expect(decided.outcome).toContain("EACCES");
      const [apply] = await applies();
      expect(apply?.state).toBe("failed");
      expect(decided.outcome).toContain(join(appliesDir(), apply?.id ?? ""));
    } finally {
      chmodSync(modelsPath, 0o644);
    }
    // Left as pi-spore wrote it: it could not tell whether someone else changed it.
    expectInsertOnly(OTHER_MODELS, readFileSync(modelsPath, "utf8"));
  });

  it("marks an apply that was still checking when pi-spore stopped as failed", async () => {
    const home = join(scratch, "home");
    await reboot({ home });
    server.store.run(
      `INSERT INTO providers_applies (id, approval_id, project_id, probe_id, provider, model, state, created_at,
       files, message) VALUES ('01CUT', '01A', ?, '01P', ?, ?, 'checking', 1, ?, 'Written; checking it through Pi')`,
      projectId,
      PROVIDER,
      MODEL,
      JSON.stringify([
        { path: modelsPath, existed: true, backupDir: join(home, "providers", "applies", "01CUT") },
      ]),
    );
    await agents.manager().stopAll();
    server.close();

    await boot({ home, firstId: 1_000 });

    const [apply] = await applies();
    expect(apply?.state).toBe("failed");
    expect(apply?.message).toContain("pi-spore stopped before the Pi checks");
    expect(apply?.message).toContain("did not restore");
  });
});
