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
import { DEFAULT_SETTINGS, resolveSettings } from "@pi-spore/router";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import type { Approval, ProviderApply, ProviderRouteSubject } from "@pi-spore/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FakeModelServer, startFakeModelServer } from "../test-fixtures/fake-model-server.mjs";
import { createProvidersModule } from "./server.js";

// Every test runs against a FAKE model server and the FAKE `pi` (test-fixtures/fake-pi-cli.mjs), as apply.test.ts
// does. Passing here is not live proof of a real provider or a real Pi (that is card Hermes 3.4).

const FAKE_PI_CLI = fileURLToPath(new URL("../test-fixtures/fake-pi-cli.mjs", import.meta.url));
const FAKE_AGENT = fileURLToPath(
  new URL("../../agents/test-fixtures/fake-pi.mjs", import.meta.url),
);

/** The key of the new provider. The leak test looks for it in everything pi-spore writes. */
const TEST_KEY = "route-4d1f8b7c2a6e9053";
/** Another provider's literal key, already in models.json. */
const OTHER_KEY = "sk-other-4f8a1c9e2b7d";
const PROVIDER = "strata-v1";
const MODEL = "test-model";
const MANIFEST = "providers/strata-v1.json";
/** The routed model, as the router names it: `provider/id`. */
const Routed = `${PROVIDER}/${MODEL}`;
/** The model the router's own default `localTargets` already names, which pi-spore must not add twice. */
const DEFAULT_TARGET = DEFAULT_SETTINGS.localTargets[0]?.model ?? "strata/none";
const DEFAULT_PROVIDER = DEFAULT_TARGET.slice(0, DEFAULT_TARGET.indexOf("/"));
const DEFAULT_MODEL = DEFAULT_TARGET.slice(DEFAULT_TARGET.indexOf("/") + 1);

let scratch: string;
let agentDir: string;
let modelsPath: string;
/** `<pi-spore home>/settings.json`, the file only the second yes writes. */
let settingsPath: string;
let server: TestServer;
let agents: ReturnType<typeof createAgentsModule>;
let fake: FakeModelServer;
let logged: string[];
let call: (method: string, path: string, body?: unknown) => Promise<Response>;
let workspaceId: string;
let agentId: string;

/** models.json as a user keeps it: another provider with a literal key. */
const OTHER_MODELS = `${JSON.stringify(
  {
    providers: {
      other: {
        baseUrl: "https://other.example/v1",
        api: "openai-completions",
        models: [{ id: "other-model" }],
        apiKey: OTHER_KEY,
      },
    },
  },
  null,
  2,
)}\n`;

/** settings.json as a user keeps it: other sections, its own target, and its own tiers. */
const OWN_SETTINGS = (modelTier?: string): string =>
  `${JSON.stringify(
    {
      server: { port: 7420 },
      router: {
        classifier: "openrouter/~typesafe/jev-latest",
        localTargets: [
          {
            model: "custom/one",
            thinking: "high",
            contextWindow: 4096,
            budget: 0.25,
            concurrency: 1,
          },
        ],
      },
      tiers: { "custom/one": "light", ...(modelTier === undefined ? {} : { [Routed]: modelTier }) },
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

/** A server with every module a proposal needs, the FAKE pi, a project with one workspace and its chat, the key
 * file, and the manifest. No `settings.json`: the tests make one when they need it. */
async function boot() {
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
        pi: { command: process.execPath, args: [FAKE_PI_CLI] },
        piTimeoutMs: 10_000,
      }),
    ],
    { log: recorder() },
  );
  settingsPath = join(server.paths.root, "settings.json");
  const folder = join(scratch, "app");
  mkdirSync(join(folder, ".pi-spore"), { recursive: true });
  writeFileSync(join(folder, ".pi-spore", "config.toml"), "");
  const { project } = await json<{ project: { id: string } }>(
    await server.request("POST", "/api/projects", { path: folder }),
    201,
  );
  projectId = project.id;
  const workspace = await json<{ workspace: { id: string } }>(
    await server.request("POST", "/api/workspaces", {
      projectId,
      name: "app",
      isolation: "in-place",
    }),
    201,
  );
  workspaceId = workspace.workspace.id;
  const agent = await json<{ agent: { id: string } }>(
    await server.request("POST", "/api/agents", { workspaceId }),
    201,
  );
  agentId = agent.agent.id;
  const token = server.agentTokens.issue({ agentId, workspaceId });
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

beforeEach(async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-provider-route-")));
  agentDir = join(scratch, "agent");
  mkdirSync(agentDir);
  modelsPath = join(agentDir, "models.json");
  writeFileSync(modelsPath, OTHER_MODELS, { mode: 0o644 });
  vi.stubEnv("FAKE_PI", "");
  vi.stubEnv("FAKE_PI_RECORD", join(scratch, "fake-pi-argv.jsonl"));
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

const appliesDir = () => join(server.paths.root, "providers", "applies");

const propose = () =>
  call("POST", "providers/proposals", { manifest: MANIFEST, reason: "Use the GPU" });

/** Probes and proposes, and returns the `provider-apply` approval. */
async function proposed(): Promise<Approval> {
  const response = await propose();
  const text = await response.text();
  if (response.status !== 201) throw new Error(`Expected 201, got ${response.status}: ${text}`);
  return (JSON.parse(text) as { approval: Approval }).approval;
}

const approve = (id: string, body: unknown = {}) =>
  server.request("POST", `/api/attention/approvals/${id}/approve`, body);

/** One yes on Home. It answers the decided approval, whose `outcome` is what the asking agent reads. */
async function approved(request: Approval | string): Promise<Approval> {
  const response = await approve(typeof request === "string" ? request : request.id);
  const text = await response.text();
  if (response.status !== 200) throw new Error(`Expected 200, got ${response.status}: ${text}`);
  return (JSON.parse(text) as { approval: Approval }).approval;
}

const applies = async () =>
  (await json<{ applies: ProviderApply[] }>(await server.request("GET", "/api/providers/applies")))
    .applies;

/** The newest apply, which in these tests is the only one. */
async function applyOf(): Promise<ProviderApply> {
  const [apply] = await applies();
  if (apply === undefined) throw new Error("No apply was recorded");
  return apply;
}

const approvalsOf = async () =>
  (await json<{ approvals: Approval[] }>(await server.request("GET", "/api/attention/approvals")))
    .approvals;

/** The `provider-route` approvals, newest first. Yes 1 files exactly one. */
const routeApprovals = async () =>
  (await approvalsOf()).filter((approval) => approval.kind === "provider-route");

const routeApproval = async (): Promise<Approval> => {
  const [route] = await routeApprovals();
  if (route === undefined) throw new Error("No provider-route approval was filed");
  return route;
};

const routeSubjectOf = (approval: Approval) => approval.subject as ProviderRouteSubject;

/** Yes 2, then rollback, as the user does from Home. */
const rollback = (id: string) =>
  server.request("POST", `/api/providers/applies/${id}/rollback`, {});

/**
 * The name pi-spore writes `settings.json` through. A folder there lets every other step run and stops the write
 * itself, so a test can cover a write that fails after the store already took the route.
 */
const writeBlock = () => join(server.paths.root, `.settings.json.pi-spore-${process.pid}.tmp`);
const blockSettingsWrite = () => mkdirSync(writeBlock());
const unblockSettingsWrite = () => rmSync(writeBlock(), { recursive: true, force: true });

/** A store that takes the route record and refuses to take it back. */
const refuseUnrecord = () =>
  server.store.run(
    `CREATE TRIGGER no_unrecord BEFORE UPDATE ON providers_applies
     WHEN NEW.routed_at IS NULL BEGIN SELECT RAISE(ABORT, 'the store is closed'); END`,
  );

/** Every file under a folder, as text. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"));
}

/**
 * Every byte of the text before is in the text after, in order: pi-spore inserted, and rewrote none of the file
 * (ADR 0205, decision 5).
 */
function expectInserts(before: string, after: string): void {
  expect(after.length).toBeGreaterThan(before.length);
  let at = 0;
  for (let i = 0; i < after.length && at < before.length; i++) {
    if (after[i] === before[at]) at++;
  }
  expect(at).toBe(before.length);
  expect(after).toContain(Routed);
}

/** Yes 1 approved and good: what the user sees next, and no write. */
describe("provider route approval (FAKE pi)", () => {
  it("files one provider-route approval with the settings change, and leaves settings.json absent", async () => {
    const apply = await proposed();

    const applied = await approved(apply.id);

    expect(applied.outcome).toContain(`Added provider ${PROVIDER} to Pi`);
    expect(existsSync(settingsPath)).toBe(false);
    expect(await routeApprovals()).toHaveLength(1);
    const route = await routeApproval();
    expect(route).toMatchObject({
      kind: "provider-route",
      state: "open",
      agentId,
      workspaceId,
      title: `Route spore/auto to ${Routed} as a local target`,
    });
    expect(route.reason).toContain("131072");
    expect(route.reason).toContain("2 sessions at once");
    expect(routeSubjectOf(route)).toEqual({
      applyId: (await applyOf()).id,
      path: settingsPath,
      baseSha256: null,
      target: {
        model: Routed,
        thinking: "off",
        contextWindow: 131072,
        budget: 0.5,
        concurrency: 2,
        healthUrl: `${fake.url}/health`,
      },
      tier: "local",
      diff: expect.stringContaining('"localTargets"'),
    });
    expect(routeSubjectOf(route).diff).toContain(Routed);
    // The diff is a redacted view: no key ever reaches Home.
    expect(routeSubjectOf(route).diff).not.toContain(TEST_KEY);
  });

  it("files no route approval for an apply a Pi check restored", async () => {
    const apply = await proposed();
    vi.stubEnv("FAKE_PI", "no-model");

    await approved(apply.id);

    expect(await routeApprovals()).toEqual([]);
    expect(existsSync(settingsPath)).toBe(false);
  });

  it("routes the provider that was applied, even after someone replaces the manifest", async () => {
    const apply = await proposed();
    // The manifest is a project artifact: an agent or a person can rewrite it between the two yeses. The route
    // takes the applied provider from the apply subject, never from this mutable file (ADR 0205, decision 7).
    await saveManifest(manifest({ id: "later-v2", model: "other-model" }));

    await approved(apply.id);

    const route = await routeApproval();
    expect(routeSubjectOf(route).target.model).toBe(Routed);
    expect(route.title).toBe(`Route spore/auto to ${Routed} as a local target`);
    expect(route.reason).toContain(`Added ${PROVIDER} to Pi and probed it`);
    expect(existsSync(settingsPath)).toBe(false);
  });

  it("routes the window and sessions the probe tested, not what a later manifest says", async () => {
    const apply = await proposed();
    await saveManifest(
      manifest({
        tested: {
          at: "2026-11-28T09:00:00Z",
          contextWindow: 262144,
          maxOutput: 8192,
          concurrency: 9,
          outputTokensPerSecond: 40,
          prompts: ["Say hello in one word."],
        },
        capabilities: { streaming: true, tools: true, reasoning: true, images: false },
        health: { url: `${fake.url}/later-health`, warmupSeconds: 0 },
      }),
    );

    await approved(apply.id);

    expect(routeSubjectOf(await routeApproval()).target).toEqual({
      model: Routed,
      thinking: "off",
      contextWindow: 131072,
      budget: 0.5,
      concurrency: 2,
      healthUrl: `${fake.url}/health`,
    });
  });

  it("refuses a model the router's own default targets already name, and says the route was not filed", async () => {
    fake.options.models = [DEFAULT_MODEL];
    await saveManifest(manifest({ id: DEFAULT_PROVIDER, model: DEFAULT_MODEL }));

    const applied = await approved(await proposed());

    // A file that names no targets runs on the router's defaults, so that model is already routed: adding a second
    // target for it would leave the router using the first.
    expect((await applyOf()).state).toBe("applied");
    expect(applied.outcome).toContain("It did not file the route approval");
    expect(applied.outcome).toContain(`already has a local target for ${DEFAULT_TARGET}`);
    expect(await routeApprovals()).toEqual([]);
    expect(existsSync(settingsPath)).toBe(false);
  });

  it("still applies, and names the settings file it could not read, when settings.json is a folder", async () => {
    mkdirSync(settingsPath);
    const apply = await proposed();

    const applied = await approved(apply.id);

    expect((await applyOf()).state).toBe("applied");
    expect(applied.outcome).toContain("It did not file the route approval");
    expect(applied.outcome).toContain(`${settingsPath} (EISDIR)`);
    expect(applied.outcome).not.toContain(MANIFEST);
    expect(await routeApprovals()).toEqual([]);
  });

  it("refuses a model that is already a local target, and says the route was not filed", async () => {
    const settings = OWN_SETTINGS().replace('"custom/one"', `"${Routed}"`);
    writeFileSync(settingsPath, settings, { mode: 0o644 });
    const apply = await proposed();

    const applied = await approved(apply.id);

    expect((await applyOf()).state).toBe("applied");
    expect(applied.outcome).toContain("It did not file the route approval");
    expect(applied.outcome).toContain("already has a local target");
    expect(applied.outcome).toContain(Routed);
    expect((await applyOf()).message).toBe(applied.outcome);
    expect(await routeApprovals()).toEqual([]);
    expect(readFileSync(settingsPath, "utf8")).toBe(settings);
    expect(logged.join("\n")).toContain("Provider route approval was not filed");
  });

  it("still applies, and says the route was not filed, when settings.json is a file the router refuses", async () => {
    // `router.cloud` is gone (ADR 0141), so the router would refuse the whole file.
    writeFileSync(settingsPath, '{ "router": { "cloud": true } }\n');
    const apply = await proposed();

    const applied = await approved(apply.id);

    expect((await applyOf()).state).toBe("applied");
    expect(applied.outcome).toContain("It did not file the route approval");
    expect(applied.outcome).toContain('was replaced by "router.ladders"');
    expect(await routeApprovals()).toEqual([]);
    expect(readFileSync(settingsPath, "utf8")).toBe('{ "router": { "cloud": true } }\n');
  });

  it("still applies, and says the route was not filed, when settings.json is not JSON", async () => {
    writeFileSync(settingsPath, "{ router: \n");
    const apply = await proposed();

    const applied = await approved(apply.id);

    expect((await applyOf()).state).toBe("applied");
    expect(applied.outcome).toContain("It did not file the route approval");
    expect(applied.outcome).toContain("is not valid JSON");
    expect(await routeApprovals()).toEqual([]);
    expect(readFileSync(settingsPath, "utf8")).toBe("{ router: \n");
  });

  it("refuses a route subject the user changed, and writes nothing", async () => {
    await approved(await proposed());
    const subject = routeSubjectOf(await routeApproval());
    const changed = { ...subject, target: { ...subject.target, concurrency: 64 } };

    const error = await errorOf(
      await approve((await routeApproval()).id, { subject: changed }),
      422,
    );

    expect(error.code).toBe("approval_subject_changed");
    expect(existsSync(settingsPath)).toBe(false);
  });
});

/** Yes 2 approved: the settings.json it writes, in the three shapes the file comes in. */
describe("provider route approve (FAKE pi)", () => {
  it("makes settings.json with the default target and the new one, and names the model local", async () => {
    await approved(await proposed());

    const routed = await approved((await routeApproval()).id);

    expect(routed.outcome).toBe(
      `Routed spore/auto to ${Routed} as a local target: a 131072 token context window and 2 sessions at once (apply ${(await applyOf()).id}).`,
    );
    const text = readFileSync(settingsPath, "utf8");
    expect(text).toBe(`${JSON.stringify(JSON.parse(text), null, 2)}\n`);
    const settings = resolveSettings(JSON.parse(text), settingsPath);
    // Strata stays: a new list is the router's default list plus the new target.
    expect(settings.localTargets.map((target) => target.model)).toEqual([
      DEFAULT_SETTINGS.localTargets[0]?.model,
      Routed,
    ]);
    expect(settings.localTargets[1]).toEqual({
      model: Routed,
      thinking: "off",
      contextWindow: 131072,
      budget: 0.5,
      concurrency: 2,
      healthUrl: `${fake.url}/health`,
    });
    expect(settings.tiers[Routed]).toBe("local");
    expect(statSync(settingsPath).mode & 0o777).toBe(0o600);

    // The route is recorded on the apply, and its before and after bytes are kept next to the apply's own.
    const apply = await applyOf();
    const backupDir = join(appliesDir(), apply.id);
    expect(apply).toMatchObject({ state: "applied", routedAt: expect.any(Number) });
    expect(apply.files[1]).toEqual({
      path: settingsPath,
      existed: false,
      backupDir,
      beforeName: "settings-before.absent",
      afterName: "settings-after.json",
    });
    expect(existsSync(join(backupDir, "settings-before.absent"))).toBe(true);
    expect(readFileSync(join(backupDir, "settings-after.json"), "utf8")).toBe(text);
    expect(statSync(join(backupDir, "settings-after.json")).mode & 0o777).toBe(0o600);
    expect(await json(await server.request("GET", `/api/providers/applies/${apply.id}`))).toEqual({
      apply,
    });
  });

  it("adds the default list and the new target to a settings.json that names no target", async () => {
    const settings = '{\n  "server": { "port": 7420 },\n  "router": { "classifier": "x/y" }\n}\n';
    writeFileSync(settingsPath, settings, { mode: 0o644 });
    await approved(await proposed());

    await approved((await routeApproval()).id);

    const text = readFileSync(settingsPath, "utf8");
    expectInserts(settings, text);
    const resolved = resolveSettings(JSON.parse(text), settingsPath);
    // Strata stays, because a file with no list of its own means the router's default list.
    expect(resolved.localTargets.map((target) => target.model)).toEqual([
      DEFAULT_SETTINGS.localTargets[0]?.model,
      Routed,
    ]);
    expect(resolved.classifier).toBe("x/y");
    expect((JSON.parse(text) as { server: { port: number } }).server.port).toBe(7420);
  });

  it("appends to a settings.json the user wrote, keeps every other byte, and leaves its tier alone", async () => {
    const settings = OWN_SETTINGS("heavy");
    writeFileSync(settingsPath, settings, { mode: 0o644 });
    // A reasoning model gets the `high` level, which is what the router asks it with.
    await saveManifest(
      manifest({ capabilities: { streaming: true, tools: true, reasoning: true, images: false } }),
    );

    await approved(await proposed());
    // Yes 1 changed no routing.
    expect(readFileSync(settingsPath, "utf8")).toBe(settings);
    const route = await routeApproval();
    expect(routeSubjectOf(route)).toMatchObject({ baseSha256: expect.any(String) });
    expect(routeSubjectOf(route).tier).toBeUndefined();
    expect(routeSubjectOf(route).target.thinking).toBe("high");

    await approved(route.id);

    const text = readFileSync(settingsPath, "utf8");
    expectInserts(settings, text);
    const resolved = resolveSettings(JSON.parse(text), settingsPath);
    expect(resolved.localTargets.map((target) => target.model)).toEqual(["custom/one", Routed]);
    expect(resolved.localTargets[0]).toEqual({
      model: "custom/one",
      thinking: "high",
      contextWindow: 4096,
      budget: 0.25,
      concurrency: 1,
    });
    // pi-spore never changes a tier, so the file still calls this model `heavy`.
    expect(resolved.tiers[Routed]).toBe("heavy");
    expect(resolved.tiers["custom/one"]).toBe("light");
    expect(statSync(settingsPath).mode & 0o777).toBe(0o644);
  });

  it("adds the tier to a tiers section the file already has", async () => {
    const settings = OWN_SETTINGS();
    writeFileSync(settingsPath, settings, { mode: 0o644 });
    await approved(await proposed());

    await approved((await routeApproval()).id);

    const text = readFileSync(settingsPath, "utf8");
    expectInserts(settings, text);
    expect(resolveSettings(JSON.parse(text), settingsPath).tiers[Routed]).toBe("local");
    expect(resolveSettings(JSON.parse(text), settingsPath).tiers["custom/one"]).toBe("light");
  });

  it("refuses when settings.json changed after the filing, and writes nothing", async () => {
    await approved(await proposed());
    const route = await routeApproval();
    const edited = '{\n  "router": { "classifier": "x/y" }\n}\n';
    writeFileSync(settingsPath, edited, { mode: 0o644 });

    const error = await errorOf(await approve(route.id), 409);

    expect(error.code).toBe("provider_config_changed");
    expect(error.message).toContain("propose again");
    expect(readFileSync(settingsPath, "utf8")).toBe(edited);
    expect((await routeApproval()).state).toBe("open");
    const apply = await applyOf();
    expect(apply.routedAt).toBeUndefined();
    expect(apply.files).toHaveLength(1);
    expect(readdirSync(join(appliesDir(), apply.id)).sort()).toEqual(["after.json", "before.json"]);
  });

  it("writes nothing on a route decline", async () => {
    await approved(await proposed());
    const route = await routeApproval();

    await json(await server.request("POST", `/api/attention/approvals/${route.id}/decline`, {}));

    expect(existsSync(settingsPath)).toBe(false);
    expect((await routeApproval()).state).toBe("declined");
    const apply = await applyOf();
    expect(apply.routedAt).toBeUndefined();
    expect(apply.files).toHaveLength(1);
  });

  it("leaves settings.json alone and keeps the approval open when the route cannot be recorded", async () => {
    const settings = OWN_SETTINGS();
    writeFileSync(settingsPath, settings, { mode: 0o644 });
    await approved(await proposed());
    const route = await routeApproval();
    // A store that refuses the route's record, after the file is written.
    server.store.run(
      `CREATE TRIGGER no_route_record BEFORE UPDATE ON providers_applies
       BEGIN SELECT RAISE(ABORT, 'the store is full'); END`,
    );

    expect((await approve(route.id)).status).toBe(500);

    expect(readFileSync(settingsPath, "utf8")).toBe(settings);
    expect((await routeApproval()).state).toBe("open");
  });

  it("keeps no route record when settings.json cannot be written, and a second approve writes it", async () => {
    const settings = OWN_SETTINGS();
    writeFileSync(settingsPath, settings, { mode: 0o644 });
    await approved(await proposed());
    const route = await routeApproval();
    blockSettingsWrite();

    const failed = await errorOf(await approve(route.id), 500);

    expect(failed.code).toBe("route_write_failed");
    expect(failed.message).toContain(settingsPath);
    expect(readFileSync(settingsPath, "utf8")).toBe(settings);
    expect((await routeApproval()).state).toBe("open");
    const stopped = await applyOf();
    expect(stopped.files).toHaveLength(1);
    expect(stopped.routedAt).toBeUndefined();

    unblockSettingsWrite();
    await approved(route.id);

    expectInserts(settings, readFileSync(settingsPath, "utf8"));
    const routed = await applyOf();
    expect(routed.files).toHaveLength(2);
    expect(routed.routedAt).toBeDefined();
  });

  it("tells how to recover when settings.json cannot be written and the record cannot be removed", async () => {
    const settings = OWN_SETTINGS();
    writeFileSync(settingsPath, settings, { mode: 0o644 });
    await approved(await proposed());
    const route = await routeApproval();
    refuseUnrecord();
    blockSettingsWrite();

    const failed = await errorOf(await approve(route.id), 500);

    expect(failed.code).toBe("route_record_left");
    expect(failed.message).toContain(settingsPath);
    expect(failed.message).toContain("approve again");
    expect(failed.message).toContain("roll the apply back");
    expect(readFileSync(settingsPath, "utf8")).toBe(settings);
    expect((await routeApproval()).state).toBe("open");

    // Both ways the message offers work: the next approve writes the file, and it records the route once.
    unblockSettingsWrite();
    await approved(route.id);

    expectInserts(settings, readFileSync(settingsPath, "utf8"));
    const apply = await applyOf();
    expect(apply.files.filter((entry) => entry.path === settingsPath)).toHaveLength(1);
    expect(apply.routedAt).toBeDefined();
  });

  it("rolls back a route whose record survived a failed settings write", async () => {
    await approved(await proposed());
    const route = await routeApproval();
    refuseUnrecord();
    blockSettingsWrite();

    expect((await approve(route.id)).status).toBe(500);

    unblockSettingsWrite();
    const rolled = await json<{ apply: ProviderApply }>(await rollback((await applyOf()).id));

    // The record is what lets the rollback finish the job: no routed settings.json is left unaccounted for.
    expect(rolled.apply.state).toBe("rolled_back");
    expect(existsSync(settingsPath)).toBe(false);
    expect(readFileSync(modelsPath, "utf8")).toBe(OTHER_MODELS);
  });

  it("rolls back the user's own settings.json a failed route write left alone", async () => {
    const settings = OWN_SETTINGS();
    writeFileSync(settingsPath, settings, { mode: 0o644 });
    const modelsBefore = readFileSync(modelsPath);
    await approved(await proposed());
    const route = await routeApproval();
    // The same broken approve as the row above, on a settings.json the user already had: the record stays and the
    // file holds the bytes from before the route.
    refuseUnrecord();
    blockSettingsWrite();

    const failed = await errorOf(await approve(route.id), 500);

    expect(failed.code).toBe("route_record_left");

    unblockSettingsWrite();
    // The other way the 500 offers. The file was never written, so the rollback takes models.json back and keeps
    // every byte the user had, rather than blaming the record for a file pi-spore never touched.
    const rolled = await json<{ apply: ProviderApply }>(await rollback((await applyOf()).id));

    expect(rolled.apply.state).toBe("rolled_back");
    expect(rolled.apply.message).toContain(`${settingsPath} is already back`);
    expect(readFileSync(settingsPath, "utf8")).toBe(settings);
    expect(readFileSync(modelsPath).equals(modelsBefore)).toBe(true);
    expect((await routeApproval()).state).toBe("open");
  });

  it("keeps settings.json a link, on the route and on the rollback", async () => {
    const dotfiles = join(scratch, "dotfiles");
    mkdirSync(dotfiles);
    const real = join(dotfiles, "settings.json");
    const settings = OWN_SETTINGS();
    writeFileSync(real, settings);
    symlinkSync(real, settingsPath);
    await approved(await proposed());

    await approved((await routeApproval()).id);

    expect(lstatSync(settingsPath).isSymbolicLink()).toBe(true);
    expectInserts(settings, readFileSync(real, "utf8"));

    await rollback((await applyOf()).id);

    expect(lstatSync(settingsPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe(settings);
  });
});

/** The one action that undoes an apply and its route (ADR 0205, decision 8). */
describe("provider apply rollback (FAKE pi)", () => {
  it("restores both files byte for byte, records it, and refuses a second rollback", async () => {
    writeFileSync(settingsPath, OWN_SETTINGS(), { mode: 0o644 });
    const modelsBefore = readFileSync(modelsPath);
    const settingsBefore = readFileSync(settingsPath);
    await approved(await proposed());
    await approved((await routeApproval()).id);
    expect(readFileSync(modelsPath).equals(modelsBefore)).toBe(false);
    expect(readFileSync(settingsPath).equals(settingsBefore)).toBe(false);

    const { apply } = await json<{ apply: ProviderApply }>(await rollback((await applyOf()).id));

    expect(apply.state).toBe("rolled_back");
    expect(apply.rolledBackAt).toEqual(expect.any(Number));
    expect(apply.message).toContain(`Rolled back provider ${PROVIDER}`);
    expect(apply.message).toContain(modelsPath);
    expect(apply.message).toContain(settingsPath);
    expect(readFileSync(modelsPath).equals(modelsBefore)).toBe(true);
    expect(readFileSync(settingsPath).equals(settingsBefore)).toBe(true);
    // Each file keeps the mode it had, as it does on an apply's restore.
    expect(statSync(modelsPath).mode & 0o777).toBe(0o644);
    expect(statSync(settingsPath).mode & 0o777).toBe(0o644);
    // The route is gone, so the router keeps only the target the user wrote.
    expect(
      resolveSettings(
        JSON.parse(readFileSync(settingsPath, "utf8")),
        settingsPath,
      ).localTargets.map((target) => target.model),
    ).toEqual(["custom/one"]);

    const error = await errorOf(await rollback(apply.id), 409);
    expect(error.code).toBe("apply_not_rollbackable");
    expect(error.message).toContain("rolled_back");
    expect(readFileSync(modelsPath).equals(modelsBefore)).toBe(true);
  });

  it("restores models.json alone, and leaves settings.json untouched, when the apply was never routed", async () => {
    writeFileSync(settingsPath, OWN_SETTINGS(), { mode: 0o644 });
    const modelsBefore = readFileSync(modelsPath);
    const settingsBefore = readFileSync(settingsPath);
    await approved(await proposed());

    const { apply } = await json<{ apply: ProviderApply }>(await rollback((await applyOf()).id));

    expect(apply.state).toBe("rolled_back");
    expect(readFileSync(modelsPath).equals(modelsBefore)).toBe(true);
    expect(readFileSync(settingsPath).equals(settingsBefore)).toBe(true);
  });

  it("removes models.json again when it did not exist before the apply", async () => {
    rmSync(modelsPath);
    await approved(await proposed());
    expect(existsSync(modelsPath)).toBe(true);

    const { apply } = await json<{ apply: ProviderApply }>(await rollback((await applyOf()).id));

    expect(existsSync(modelsPath)).toBe(false);
    expect(apply.state).toBe("rolled_back");
    expect(apply.message).toContain("is removed again, as it did not exist before");
  });

  it("refuses to roll back after someone edited models.json, and changes neither file", async () => {
    writeFileSync(settingsPath, OWN_SETTINGS(), { mode: 0o644 });
    await approved(await proposed());
    await approved((await routeApproval()).id);
    const edited = `${readFileSync(modelsPath, "utf8")} `;
    const settingsNow = readFileSync(settingsPath);
    writeFileSync(modelsPath, edited);

    const error = await errorOf(await rollback((await applyOf()).id), 409);

    expect(error.code).toBe("provider_file_changed");
    expect(error.message).toContain(modelsPath);
    expect(readFileSync(modelsPath, "utf8")).toBe(edited);
    expect(readFileSync(settingsPath).equals(settingsNow)).toBe(true);
    expect((await applyOf()).state).toBe("applied");
  });

  it("rolls back a failed apply whose file pi-spore could not restore", async () => {
    const modelsBefore = readFileSync(modelsPath);
    // A check that cannot restore leaves the file as pi-spore wrote it, with its after bytes kept (ADR 0205,
    // decision 8): the user can still roll it back once the folder is writable again.
    vi.stubEnv("FAKE_PI", "lock-dir");
    try {
      await approved(await proposed());
    } finally {
      chmodSync(agentDir, 0o755);
    }
    const apply = await applyOf();
    expect(apply.state).toBe("failed");
    expect(readFileSync(modelsPath).equals(modelsBefore)).toBe(false);

    const rolled = await json<{ apply: ProviderApply }>(await rollback(apply.id));

    expect(rolled.apply.state).toBe("rolled_back");
    expect(rolled.apply.rolledBackAt).toBeDefined();
    expect(readFileSync(modelsPath).equals(modelsBefore)).toBe(true);
    expect(rolled.apply.message).toContain(`Rolled back provider ${PROVIDER}`);
    expect(rolled.apply.message).toContain("is back to its bytes before the apply");
  });

  it("restores settings.json first, so a rollback that cannot finish still stops the route", async () => {
    writeFileSync(settingsPath, OWN_SETTINGS(), { mode: 0o644 });
    const settingsBefore = readFileSync(settingsPath);
    await approved(await proposed());
    await approved((await routeApproval()).id);
    const modelsNow = readFileSync(modelsPath);
    // pi-spore cannot write a temp file in a folder it cannot write, so the models.json restore fails.
    chmodSync(agentDir, 0o500);

    try {
      const stopped = await errorOf(await rollback((await applyOf()).id), 500);
      expect(stopped.code).toBe("rollback_incomplete");
      expect(stopped.message).toContain(settingsPath);
      expect(stopped.message).toContain("roll it back again");
    } finally {
      chmodSync(agentDir, 0o755);
    }

    // Routing stopped first: the router no longer knows the model, and models.json is as pi-spore left it.
    expect(readFileSync(settingsPath).equals(settingsBefore)).toBe(true);
    expect(readFileSync(modelsPath).equals(modelsNow)).toBe(true);
    expect((await applyOf()).state).toBe("applied");

    // The same action finishes the job: settings.json already holds its bytes from before the apply, so the retry
    // restores models.json and ends rolled_back rather than blaming that restore for changing the file.
    const rolled = await json<{ apply: ProviderApply }>(await rollback((await applyOf()).id));

    expect(rolled.apply.state).toBe("rolled_back");
    expect(
      readFileSync(modelsPath).equals(
        readFileSync(join(appliesDir(), rolled.apply.id, "before.json")),
      ),
    ).toBe(true);
    expect(readFileSync(settingsPath).equals(settingsBefore)).toBe(true);
    expect(rolled.apply.message).toContain(`${settingsPath} is already back`);
  });

  it("refuses to roll back an apply that a failed Pi check already restored", async () => {
    const apply = await proposed();
    vi.stubEnv("FAKE_PI", "no-model");
    await approved(apply.id);

    const error = await errorOf(await rollback((await applyOf()).id), 409);

    expect(error.code).toBe("apply_not_rollbackable");
    expect(error.message).toContain("restored");
  });

  it("refuses an open route approval after a rollback, and writes no settings.json", async () => {
    await approved(await proposed());
    const route = await routeApproval();

    const { apply } = await json<{ apply: ProviderApply }>(await rollback((await applyOf()).id));
    const error = await errorOf(await approve(route.id), 409);

    expect(apply.state).toBe("rolled_back");
    expect(error.code).toBe("apply_not_applied");
    expect(error.message).toContain(Routed);
    expect(existsSync(settingsPath)).toBe(false);
    expect((await routeApproval()).state).toBe("open");
  });

  it("refuses to roll back when the bytes it wrote are no longer in its backups", async () => {
    await approved(await proposed());
    const apply = await applyOf();
    rmSync(join(appliesDir(), apply.id, "after.json"));
    const modelsNow = readFileSync(modelsPath);

    const error = await errorOf(await rollback(apply.id), 409);

    expect(error.code).toBe("apply_backup_missing");
    expect(error.message).toContain("after.json");
    expect(readFileSync(modelsPath).equals(modelsNow)).toBe(true);
    expect((await applyOf()).state).toBe("applied");
  });

  it("answers 404 for an apply that does not exist", async () => {
    const error = await errorOf(await rollback("01NOPE"), 404);

    expect(error.code).toBe("apply_not_found");
  });

  it("opens only for the user's token (ADR 0205, decision 9)", async () => {
    await approved(await proposed());
    const apply = await applyOf();
    const token = server.agentTokens.issue({ agentId, workspaceId });

    const asAgent = await server.request(
      "POST",
      `/api/providers/applies/${apply.id}/rollback`,
      {},
      { "x-pi-spore-token": "", authorization: `Bearer ${token}` },
    );

    expect(asAgent.status).toBe(401);
    expect((await applyOf()).state).toBe("applied");
  });
});

describe("provider route leaks (FAKE pi)", () => {
  it("keeps the key out of the route approval, settings.json, its backups, and the rollback answer", async () => {
    // The fake model server echoes the Authorization header it gets, so a body that leaked would carry the key.
    fake.options.echoAuth = true;
    await approved(await proposed());
    const route = await routeApproval();
    const routeAnswer = await approve(route.id);
    const answerText = await routeAnswer.text();
    const settings = readFileSync(settingsPath, "utf8");

    const rolledBack = await rollback((await applyOf()).id);

    const texts = [
      JSON.stringify(await approvalsOf()),
      routeSubjectOf(route).diff,
      answerText,
      settings,
      await rolledBack.text(),
      logged.join("\n"),
    ];
    const backups = filesUnder(appliesDir());
    expect(backups.length).toBeGreaterThan(2);
    for (const text of texts) {
      expect(text).not.toContain(TEST_KEY);
      // The approvals carry the redacted diff of models.json: another provider's key stays out too.
      expect(text).not.toContain(OTHER_KEY);
    }
    // The backups keep the file's own bytes, so only the new provider's key must never appear (ADR 0205, decision 4).
    for (const text of [...backups, settings]) expect(text).not.toContain(TEST_KEY);
    // Only the key file holds it.
    expect(readFileSync(join(server.paths.root, "providers", "strata.key"), "utf8")).toContain(
      TEST_KEY,
    );
  });
});
