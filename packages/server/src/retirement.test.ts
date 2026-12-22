import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type MessagingPeer, MessagingPeerKey } from "@pi-spore/mod-messaging/server";
import type { ServerModule } from "@pi-spore/module-api";
import { setupModules } from "@pi-spore/server-core";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import { MessagingAssistant, parse, SettingsView } from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { serverModules } from "./modules.js";

const hermes = serverModules.find((module) => module.id === "hermes");
if (!hermes) throw new Error("Missing Hermes registry entry");
const providers = serverModules.find((module) => module.id === "providers");
if (!providers) throw new Error("Missing Providers registry entry");
const offlineModules = serverModules.filter((module) => module.id !== "usage");
let server: TestServer;
beforeEach(async () => {
  server = await createTestServer([]);
});
afterEach(() => {
  server.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function start(...retired: ServerModule[]) {
  return setupModules(
    retired,
    retired.map((module) => module.id),
    server.services,
  );
}

async function blocked(module: ServerModule, category: string) {
  const setup = vi.fn();
  const resume = vi.spyOn(server.services.jobs, "resume");
  const changes = () => server.store.get("SELECT total_changes()");
  const before = changes();
  for (const disabled of [[], [module.id]]) {
    await expect(
      setupModules(
        [{ id: "first", requires: [], core: true, setup }, module],
        disabled,
        server.services,
      ),
    ).rejects.toThrow(
      `Unresolved ${module.id} ${category}. Resolve it with the previous version of pi-spore and retry.`,
    );
  }
  expect(setup).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
  expect(changes()).toEqual(before);
  resume.mockRestore();
}

it("allows fresh and settled installs with unrelated Home and PR work", async () => {
  await start(hermes, providers);
  server.store.migrate("previous", [
    `
    CREATE TABLE hermes_handoffs(id, state, resolution, resent_as);
    INSERT INTO hermes_handoffs VALUES ('a', 'uncertain', 'resent', 'b'), ('b', 'completed', NULL, NULL),
      ('c', 'uncertain', 'dropped', NULL), ('d', 'cancelled', 'interrupted', NULL);
    CREATE TABLE hermes_chat_runs(state, resolution);
    INSERT INTO hermes_chat_runs VALUES ('interrupted', 'interrupted'), ('interrupted', NULL);
    CREATE TABLE hermes_controls(state);
    INSERT INTO hermes_controls VALUES ('answered'), ('expired');
    INSERT INTO core_jobs(id, kind, subject, state, step, attempts, created_at, updated_at)
      VALUES ('j', 'hermes.ask', '{}', 'done', 'deliver', 0, 1, 1);
    CREATE TABLE providers_applies(state, routed_at, files DEFAULT '[]');
    INSERT INTO providers_applies(state, routed_at) VALUES ('applied', 1), ('restored', NULL), ('failed', NULL), ('rolled_back', 1);
    CREATE TABLE attention_approvals(id, kind, state);
    INSERT INTO attention_approvals VALUES ('p', 'provider-apply', 'approved'), ('r', 'provider-route', 'declined'),
      ('pr', 'workspace-pr', 'open'), ('done', 'run-pr', 'approved');
    CREATE TABLE agents_deliveries(state, message, options);
    INSERT INTO agents_deliveries VALUES
      ('pending', 'The user answered your question (request_human_input, question q).\n\nAnswer: Hermes answered your ask_hermes', NULL),
      ('pending', 'The user approved your request (approval done).', NULL),
      ('pending', 'The user declined your request (approval gone).\n\nRequest: Open the PR of run "example"', NULL),
      ('pending', 'The user approved your request (approval moved).\n\nRequest: Start card "Add provider" in a new workspace', NULL),
      ('pending', 'Hermes answered your ask_hermes a', '{}'),
      ('done', 'Hermes answered your ask_hermes b', NULL);
  `,
  ]);
  await start(hermes, providers);
});

it("stops before setup or recovery on unresolved Hermes work, including a queued result", async () => {
  const { store } = server;
  store.migrate("previous", [
    `
    CREATE TABLE hermes_handoffs(id, direction, state, resolution, resent_as);
    INSERT INTO hermes_handoffs VALUES ('h', 'in', 'pending', NULL, NULL);
    CREATE TABLE hermes_chat_runs(state, resolution);
    CREATE TABLE hermes_controls(state);
    CREATE TABLE agents_deliveries(state, message);
  `,
  ]);
  await start(providers);
  await blocked(hermes, "handoff");
  store.run(
    "UPDATE hermes_handoffs SET direction = 'out', state = 'uncertain', resolution = 'resent'",
  );
  await blocked(hermes, "handoff");
  store.run("UPDATE hermes_handoffs SET resolution = 'dropped'");
  store.run("INSERT INTO hermes_chat_runs VALUES ('unknown', 'interrupted')");
  await blocked(hermes, "chat run");
  store.run("UPDATE hermes_chat_runs SET state = 'interrupted'");
  store.run("INSERT INTO hermes_controls VALUES ('answering')");
  await blocked(hermes, "control");
  store.run("UPDATE hermes_controls SET state = 'expired'");
  store.run(`INSERT INTO core_jobs(id, kind, subject, state, step, attempts, created_at, updated_at)
    VALUES ('j', 'hermes.inbound', '{}', 'waiting', 'watch', 0, 1, 1)`);
  await blocked(hermes, "job");
  store.run("UPDATE core_jobs SET state = 'cancelled'");
  store.run(
    "INSERT INTO agents_deliveries VALUES ('pending', 'Hermes answered your ask_hermes h (uncertain): result')",
  );
  await blocked(hermes, "delivery");
});

it("preserves private read-only history across restart without reactivating Hermes or disabling messaging", async () => {
  const home = server.paths.root;
  const history = "/api/hermes/history";
  const old = await createTestServer([hermes], { home });
  expect(await (await old.request("GET", history)).json()).toEqual({ handoffs: [], sessions: [] });
  old.store.run(`INSERT INTO hermes_handoffs (id, direction, agent_id, workspace_id, project_id, profile,
    kind, text, prompt, hop_count, state, run_key, idempotency_key, result_text, created_at, updated_at)
    VALUES ('h','in','a','w','p','private','task','Review','internal',1,'completed','private','private','Done',1,2)`);
  old.store.run("INSERT INTO hermes_chat_sessions VALUES ('s','Notes',NULL,2)");
  old.store.run(`INSERT INTO hermes_chat_runs (id,session_id,input,run_key,state,tool_started,created_at,updated_at)
    VALUES ('r','s','Draft','private','completed','private',3,4)`);
  old.close();
  const file = join(home, "settings.json");
  const settings = JSON.stringify({
    hermes: { enabled: true, mcp: { enabled: true }, keyFile: "unused" },
  });
  writeFileSync(file, settings);
  vi.stubEnv("HOME", home);
  vi.stubEnv("PI_CODING_AGENT_DIR", join(home, "pi"));
  vi.stubGlobal("fetch", vi.fn());
  let peer: MessagingPeer | undefined;
  const current = await createTestServer(
    [
      ...offlineModules,
      {
        id: "probe",
        requires: ["messaging"],
        core: false,
        setup(host) {
          peer = host.use(MessagingPeerKey);
        },
      },
    ],
    { home },
  );
  try {
    const { request } = current;
    const get = async (path: string) => (await request("GET", path)).json();
    const view = parse(SettingsView, await get("/api/projects/settings"), "settings");
    expect(view.settings.some(({ key }) => key.startsWith("hermes."))).toBe(false);
    expect(
      (await request("PUT", "/api/projects/settings", { key: "hermes.enabled", value: false }))
        .status,
    ).toBe(422);
    expect(readFileSync(file, "utf8")).toBe(settings);
    expect(await get(history)).toEqual({
      handoffs: [{ id: "h", title: "task", state: "completed", createdAt: 1 }],
      sessions: [{ id: "s", title: "Notes", state: "completed", createdAt: 2 }],
    });
    expect(await get(`${history}/handoffs/h`)).toEqual({
      direction: "in",
      request: "Review",
      result: "Done",
      resolution: null,
      sessionId: null,
    });
    expect(await get(`${history}/sessions/s`)).toEqual({
      prompts: [{ input: "Draft", state: "completed", createdAt: 3 }],
    });
    expect((await request("POST", `${history}/sessions/s`)).status).toBe(404);
    for (const route of ["status", "mcp", "handoffs", "chat/sessions"])
      expect((await request("GET", `/api/hermes/${route}`)).status).toBe(404);
    const agent = current.agentTokens.issue({ agentId: "a", workspaceId: "w" });
    const auth = (token: string) => ({ "x-pi-spore-token": "", authorization: `Bearer ${token}` });
    expect((await request("POST", "/api/bridge/hermes/asks", {}, auth(agent))).status).toBe(404);
    expect((await request("GET", history, undefined, auth(agent))).status).toBe(401);
    expect(await get("/api/attention/inbox")).toMatchObject({ items: [] });
    expect(current.store.get("SELECT 1 FROM core_jobs WHERE kind GLOB 'hermes.*'")).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();

    const path = join(home, "sample");
    mkdirSync(path);
    const { project } = (await (await request("POST", "/api/projects", { path })).json()) as {
      project: { id: string };
    };
    const enrolled = await request(
      "POST",
      "/api/messaging/assistants",
      { label: "Helper", projectIds: [project.id] },
      { "idempotency-key": "enroll" },
    );
    const assistant = parse(MessagingAssistant, await enrolled.json(), "assistant");
    const bearer = readFileSync(assistant.credentialFile, "utf8");
    expect((await request("GET", `${history}/sessions/s`, undefined, auth(bearer))).status).toBe(
      401,
    );
    expect(
      await peer?.submit(bearer, "notice", {
        projectId: project.id,
        kind: "notice",
        text: "Ready",
      }),
    ).toMatchObject({ status: "delivered" });
  } finally {
    current.close();
  }
});

it("stops on incomplete provider changes, open approvals and undelivered decisions", async () => {
  const { store } = server;
  store.migrate("previous", [
    `
    CREATE TABLE providers_applies(state, routed_at, files);
    INSERT INTO providers_applies VALUES ('checking', NULL, '[]');
    CREATE TABLE attention_approvals(id, kind, state);
    CREATE TABLE agents_deliveries(state, message, options);
  `,
  ]);
  await start(hermes);
  await blocked(providers, "apply");
  store.run("UPDATE providers_applies SET state = 'applied', routed_at = 1");
  store.run("INSERT INTO attention_approvals VALUES ('a', 'provider-route', 'open')");
  await blocked(providers, "approval");
  store.run("UPDATE attention_approvals SET state = 'declined'");
  store.run(
    "INSERT INTO agents_deliveries VALUES ('pending', 'The user declined your request (approval a).', NULL)",
  );
  await blocked(providers, "approval delivery");
  store.run("DELETE FROM attention_approvals");
  await blocked(providers, "unidentified approval delivery");
  store.run(
    "UPDATE agents_deliveries SET message = message || ?",
    "\n\nRequest: Route spore/auto to lab/one as a local target",
  );
  await blocked(providers, "approval delivery");
});

it("stops before recovery when a rollback restored routing but not the Pi registration", async () => {
  const { store, paths } = server;
  const backupDir = join(paths.root, "providers/applies/a");
  mkdirSync(backupDir, { recursive: true });
  const models = {
    path: join(paths.root, "models.json"),
    existed: true,
    backupDir,
    beforeName: "before.json",
    afterName: "after.json",
  };
  const settings = {
    path: join(paths.root, "settings.json"),
    existed: false,
    backupDir,
    beforeName: "settings-before.absent",
    afterName: "settings-after.json",
  };
  writeFileSync(join(backupDir, models.beforeName), "{}");
  writeFileSync(join(backupDir, models.afterName), "registered");
  writeFileSync(join(backupDir, settings.beforeName), "");
  writeFileSync(join(backupDir, settings.afterName), "{}");
  writeFileSync(models.path, "registered");
  store.migrate("previous", ["CREATE TABLE providers_applies(state, files)"]);
  store.run(
    "INSERT INTO providers_applies VALUES ('applied', ?)",
    JSON.stringify([models, settings]),
  );
  await blocked(providers, "partial rollback");
  expect(readFileSync(models.path, "utf8")).toBe("registered");
  settings.existed = true;
  settings.beforeName = "settings-before.json";
  writeFileSync(join(backupDir, settings.beforeName), "{}\n");
  writeFileSync(settings.path, "{}\n");
  store.run(
    "UPDATE providers_applies SET state = 'failed', files = ?",
    JSON.stringify([models, settings]),
  );
  await blocked(providers, "partial rollback");
  writeFileSync(settings.path, "{}");
  await start(providers);
});

it("keeps installed providers and private records across restart and refreshes only the trusted server", async () => {
  const home = server.paths.root;
  const pi = join(home, "pi");
  vi.stubEnv("HOME", home);
  vi.stubEnv("PI_CODING_AGENT_DIR", pi);
  const discover = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", discover);
  const old = await createTestServer(offlineModules, { home });
  old.store.run(`INSERT INTO providers_probes VALUES
    ('probe','p','providers/manual.json','manual','one',1,2,1,'[]')`);
  old.store.run(`INSERT INTO providers_applies VALUES
    ('apply','a','p','probe','manual','one','applied',3,'[]','Done',4,NULL)`);
  old.store.run(`INSERT INTO attention_approvals VALUES
    ('a','provider-apply','agent','w','Add model','test','{}','approved','Done',2,3)`);
  old.close();

  const key = join(home, "providers/manual.key");
  const endpoint = "https://lab.example/v1";
  const manual = {
    baseUrl: endpoint,
    api: "openai-completions",
    apiKey: `!cat '${key}'`,
    models: [{ id: "one", name: "One" }],
  };
  const target = {
    model: "manual/one",
    thinking: "off",
    contextWindow: 8192,
    budget: 0.5,
    concurrency: 1,
    healthUrl: "https://lab.example/health",
  };
  const files = new Map([
    [key, "synthetic-key\n"],
    [join(pi, "models.json"), JSON.stringify({ providers: { manual } })],
    [join(pi, "settings.json"), '{ "defaultProvider": "manual", "defaultModel": "one" }\n'],
    [
      join(home, "settings.json"),
      JSON.stringify({ router: { localTargets: [target] }, tiers: { "manual/one": "local" } }),
    ],
    [join(home, "providers/applies/apply/before.json"), "{}\n"],
    [join(home, "artifacts/projects/p/providers/manual.json"), '{"manifestVersion":1}'],
  ]);
  for (const [path, bytes] of files) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
  const config = {
    name: "lab",
    endpoint,
    secretRef: "file:~/.pi-spore/providers/manual.key",
    profile: {
      streamingText: true,
      tools: true,
      contextWindow: 8192,
      maxOutput: 1024,
      cost: "free",
    },
  };
  writeFileSync(
    join(home, "model-servers.json"),
    JSON.stringify({ version: 1, generation: 1, servers: [{ config }] }),
  );
  const current = await createTestServer(offlineModules, { home });
  try {
    const { request, store } = current;
    const agent = current.agentTokens.issue({ agentId: "agent", workspaceId: "w" });
    const auth = { authorization: `Bearer ${agent}` };
    expect((await request("POST", "/api/bridge/providers/proposals", {}, auth)).status).toBe(404);
    for (const path of ["probes", "applies/apply/rollback"]) {
      expect((await request("POST", `/api/providers/${path}`, {})).status).toBe(404);
    }
    for (const path of ["probes/probe", "applies", "applies/apply"]) {
      expect((await request("GET", `/api/providers/${path}`)).status).toBe(404);
    }
    expect(await (await request("GET", "/api/attention/inbox")).json()).toMatchObject({
      items: [],
    });
    expect(store.all("SELECT id, state FROM attention_approvals")).toEqual([
      { id: "a", state: "approved" },
    ]);
    expect(store.all("SELECT id, state, routed_at FROM providers_applies")).toEqual([
      { id: "apply", state: "applied", routed_at: 4 },
    ]);
    expect(store.all("SELECT id FROM providers_probes")).toEqual([{ id: "probe" }]);
    expect(discover).not.toHaveBeenCalled();
    discover.mockResolvedValueOnce(Response.json({ object: "list", data: [{ id: "two" }] }));
    const refreshed = await request("POST", "/api/agents/model-servers/lab/refresh", {
      force: true,
    });
    expect(await refreshed.json()).toMatchObject({ config, selectableIds: ["two"] });
    expect(discover).toHaveBeenCalledTimes(1);
    expect(discover).toHaveBeenCalledWith(
      "https://lab.example/v1/models",
      expect.objectContaining({
        method: "GET",
        headers: { authorization: "Bearer synthetic-key" },
      }),
    );
    for (const [path, bytes] of files) expect(readFileSync(path, "utf8")).toBe(bytes);
  } finally {
    current.close();
  }
});
