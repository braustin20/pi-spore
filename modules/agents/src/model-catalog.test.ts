import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import { DEFAULT_TIERS } from "@pi-spore/router";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import {
  ModelServerList,
  ModelServerSnapshot,
  ModelServerView,
  parse,
  type TrustedModelServer,
} from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type Agents, AgentsKey, createAgentsModule } from "./server.js";

const path = "/api/agents/model-servers";
const config: TrustedModelServer = {
  name: "lab",
  endpoint: "https://lab.example/v1/",
  profile: { streamingText: true, tools: true, contextWindow: 8192, maxOutput: 1024, cost: "free" },
};
const models = (...ids: string[]) =>
  Response.json({
    object: "list",
    data: ids.map((id) => ({ id, object: "model", contextWindow: 999999 })),
  });
const fetchModels = vi.fn<typeof fetch>();
let server: TestServer;
let agents: Agents;
let baseEnv: NodeJS.ProcessEnv;

beforeEach(async () => {
  baseEnv = { PATH: process.env.PATH, FAKE_PI_MODELS: "taken/model" };
  vi.stubGlobal("fetch", fetchModels.mockReset());
  server = await createTestServer([
    projectsModule,
    vcsGitModule,
    vcsFolderModule,
    workspacesModule,
    createAgentsModule({
      pi: {
        command: process.execPath,
        args: [fileURLToPath(new URL("../test-fixtures/fake-pi.mjs", import.meta.url))],
      },
      resourceArgs: async () => ["--no-extensions"],
      baseEnv,
    }),
    {
      id: "catalog-probe",
      core: false,
      requires: ["agents"],
      setup(host) {
        agents = host.use(AgentsKey);
      },
    },
  ]);
});
afterEach(() => {
  vi.unstubAllGlobals();
  server.close();
});

const snapshot = () => readFileSync(join(server.paths.root, "model-servers.json"), "utf8");
const list = async () =>
  parse(ModelServerList, await (await server.request("GET", path)).json(), "servers");
async function add(entry = config) {
  const response = await server.request("POST", path, entry);
  expect(response.status).toBe(201);
  return parse(ModelServerView, await response.json(), "added server");
}
async function refresh(force: boolean) {
  const response = await server.request("POST", `${path}/lab/refresh`, { force });
  return parse(ModelServerView, await response.json(), "refreshed server");
}
function holdRequest() {
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Response>();
  fetchModels.mockImplementationOnce(() => {
    started.resolve();
    return reply.promise;
  });
  return { started: started.promise, answer: reply.resolve };
}

it("shares stale reads and honors forced updates even during an older refresh", async () => {
  fetchModels.mockResolvedValueOnce(models("org/a"));
  expect(await add()).toMatchObject({ config, selectableIds: ["org/a"], stale: false });
  await refresh(false);
  expect(fetchModels).toHaveBeenCalledTimes(1);
  server.advance(60_000);
  expect((await list()).servers[0]?.stale).toBe(true);
  const held = holdRequest();
  const reads = [refresh(false), refresh(false)];
  await held.started;
  fetchModels.mockResolvedValueOnce(models("org/b"));
  const signal = agents.refreshModelServer("lab");
  const another = agents.refreshModelServer("lab");
  held.answer(models("org/a"));
  for (const result of await Promise.all([...reads, signal, another])) {
    expect(result.selectableIds).toEqual(["org/b"]);
  }
  expect(fetchModels).toHaveBeenCalledTimes(3);
  const current = await list();
  expect(parse(ModelServerSnapshot, JSON.parse(snapshot()), "snapshot")).toMatchObject({
    generation: current.generation,
    servers: [{ config, lastSuccess: { ids: ["org/b"] } }],
  });
});

it("discards a delayed answer after removal and re-adding the same name", async () => {
  fetchModels.mockResolvedValueOnce(models("old"));
  await add();
  const held = holdRequest();
  const pending = server.request("POST", `${path}/lab/refresh`, { force: true });
  await held.started;
  expect((await server.request("DELETE", `${path}/lab`)).status).toBe(200);
  fetchModels.mockResolvedValueOnce(models("new"));
  await add();
  held.answer(models("obsolete"));
  expect((await pending).status).toBe(409);
  expect((await list()).servers.map((s) => s.selectableIds)).toEqual([["new"]]);
});

it("allows a manual Pi provider to reclaim a removed name without reviving catalog rows", async () => {
  fetchModels.mockResolvedValueOnce(models("old"));
  await add();
  expect((await server.request("DELETE", `${path}/lab`)).status).toBe(200);
  expect(() => agents.checkModelSelection("lab/old")).toThrow("not available");
  const { generation } = await list();
  baseEnv.FAKE_PI_MODELS = "lab/manual";
  server.advance(60_000);
  expect(await agents.availableModels()).toMatchObject([
    { provider: "lab", id: "manual", name: "lab/manual" },
  ]);
  expect(() => agents.checkModelSelection("lab/manual")).not.toThrow();
  expect((await list()).generation).toBe(generation);
  expect((await server.request("POST", path, config)).status).toBe(409);
});

it("keeps failed rows for display and replaces only that server on a valid empty list", async () => {
  fetchModels.mockResolvedValueOnce(models("a"));
  const first = await add();
  const held = holdRequest();
  const pending = refresh(true);
  await held.started;
  fetchModels.mockResolvedValueOnce(models("b"));
  await add({ ...config, name: "other", endpoint: "https://other.example/v1" });
  held.answer(Response.json({ object: "list", data: [{ id: "a" }, {}] }));
  expect(await pending).toMatchObject({
    lastSuccess: first.lastSuccess,
    selectableIds: [],
    failure: { reason: "invalid" },
  });
  fetchModels.mockResolvedValueOnce(new Response(" ".repeat(2 * 1024 * 1024 + 1)));
  expect(await refresh(true)).toMatchObject({
    lastSuccess: first.lastSuccess,
    failure: { reason: "oversized" },
  });
  fetchModels.mockResolvedValueOnce(models());
  const empty = await refresh(true);
  expect(empty.lastSuccess?.ids).toEqual([]);
  expect(empty.failure).toBeUndefined();
  expect((await list()).servers.map((s) => s.selectableIds)).toEqual([[], ["b"]]);
  expect(await agents.availableModels()).toMatchObject([
    { provider: "taken" },
    { provider: "other", id: "b" },
  ]);
  expect(() => agents.checkModelSelection("lab/a")).toThrow("not available");
});

it("rejects a typed stale tier without blocking edits that keep a previous choice", async () => {
  fetchModels.mockResolvedValueOnce(models("org/a", "org/b"));
  await add();
  const tiers = { ...DEFAULT_TIERS, "lab/org/a": "local" };
  const save = (value: object) =>
    server.request("PUT", "/api/projects/settings", { key: "tiers", value });
  expect((await save(tiers)).status).toBe(200);
  fetchModels.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await refresh(true);
  expect((await save({ ...tiers, "lab/org/b": "local" })).status).toBe(422);
  expect((await save({ ...tiers, "manual/new": "medium" })).status).toBe(200);
});

it("refuses conflicts and never forwards or exposes a provider key on discovery failures", async () => {
  const key = "synthetic-example-value";
  mkdirSync(join(server.paths.root, "providers"), { recursive: true });
  writeFileSync(join(server.paths.root, "providers/lab.key"), `${key}\n`);
  for (const name of ["taken", "hidden"]) {
    expect((await server.request("POST", path, { ...config, name })).status).toBe(409);
  }
  for (const invalid of [
    { secretRef: key },
    { secretRef: "file:~/.pi-spore/providers/../lab.key" },
    { endpoint: "https://lab.example/sk-synthetic-example-value" },
  ]) {
    expect((await server.request("POST", path, { ...config, ...invalid })).status).toBe(400);
  }
  fetchModels.mockResolvedValueOnce(
    new Response(key, { status: 302, headers: { location: "https://elsewhere.example" } }),
  );
  const added = await add({ ...config, secretRef: "file:~/.pi-spore/providers/lab.key" });
  expect(added.failure?.reason).toBe("http");
  expect(
    (await server.request("POST", path, { ...config, endpoint: "https://elsewhere.example" }))
      .status,
  ).toBe(409);
  expect(fetchModels).toHaveBeenCalledTimes(1);
  expect(fetchModels).toHaveBeenCalledWith(
    "https://lab.example/v1/models",
    expect.objectContaining({
      method: "GET",
      redirect: "manual",
      headers: { authorization: `Bearer ${key}` },
    }),
  );
  fetchModels.mockRejectedValueOnce(new Error(key)).mockResolvedValueOnce(models(key));
  const network = await refresh(true);
  const echo = await refresh(true);
  expect(JSON.stringify([added, network, echo, snapshot()])).not.toContain(key);
});
