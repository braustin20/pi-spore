import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentsKey } from "@pi-spore/mod-agents/server";
import type { TestServer } from "@pi-spore/server-core/testing";
import type {
  Approval,
  BridgeMemoryReport,
  KnowledgeResult,
  MemoryList,
  MemoryNote,
  MemoryReceipt,
} from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  DONE,
  IMPLEMENT,
  runUntil,
  said,
  scratch,
  scriptEnv,
  servers,
  setUp,
  start,
  tearDown,
  workspace,
} from "./pipelines-testing.js";
import { asAgent, json, until } from "./testing.js";

beforeEach(setUp);
afterEach(tearDown);

const fields = { title: "Cache", body: "Clear the cache on upgrade.", conditions: "v2 only" };
const project = { action: "save", scope: "project", ...fields };

async function planner(server: TestServer, projectId: string, status = 201) {
  const { workspace } = await json<{ workspace: { id: string } }>(
    await server.request("POST", "/api/workspaces/planner", { projectId }),
  );
  const { agent } = await json<{ agent: { id: string } }>(
    await server.request("POST", "/api/agents", { workspaceId: workspace.id }),
    status,
  );
  const token = server.agentTokens.issue({
    workspaceId: workspace.id,
    agentId: agent.id,
    readOnly: true,
  });
  const headers = { authorization: `Bearer ${token}` };
  const get = (suffix = "") =>
    server.request("GET", `/api/bridge/memory${suffix}`, undefined, headers);
  let counter = 0;
  const post = (request: unknown, tool = `tool-${++counter}`) =>
    server.request("POST", "/api/bridge/memory", request, { ...headers, "idempotency-key": tool });
  const write = async (request: unknown) =>
    json<{ receipt: MemoryReceipt; status: string }>(await post(request));
  const list = async () => (await json<MemoryList>(await get())).notes;
  const messages = () => said(server, agent.id).filter((m) => m.startsWith("user: "));
  async function prompt(message: string) {
    const index = messages().length;
    await json(await server.request("POST", `/api/agents/${agent.id}/prompt`, { message }));
    await until(() => messages().length > index);
    return messages()[index]?.match(/Memory request: .*?"requestId":"([A-Z0-9]+)"/)?.[1];
  }
  const lookup = (path: string, body: unknown) =>
    server.request("POST", `/api/bridge/memory/${path}`, body, headers);
  return {
    agentId: agent.id,
    workspaceId: workspace.id,
    post,
    get,
    write,
    list,
    prompt,
    messages,
    lookup,
  };
}

it("orients a fresh planner from current work, tracked decisions and applicable notes only", async () => {
  const server = await start();
  const { folder, projectId, workspaceId } = await workspace(server, "inventory", { git: true });
  const path = "docs/decision.md";
  const text = "Stable item IDs survive renames.";
  mkdirSync(join(folder, "docs"));
  writeFileSync(join(folder, path), text);
  writeFileSync(join(folder, "docs/index.md"), "Decisions");
  const other = await workspace(server, "other");
  const save = async (id: string, scope: string, body: string) =>
    json(
      await server.request("POST", `/api/memory/projects/${id}`, { ...fields, scope, body }),
      201,
    );
  await save(projectId, "global", "Prefer short answers.");
  await save(projectId, "project", "Show item IDs in examples.");
  await save(other.projectId, "project", "Foreign item IDs.");
  const old = await planner(server, projectId);
  await old.prompt("Obsolete item IDs.");
  await until(() => servers[0]?.agents.manager().view(old.agentId).status === "idle");
  await json(
    await server.request("POST", "/api/agents/chats", {
      workspaceId: old.workspaceId,
      kind: "worker",
    }),
    201,
  );
  const chat = await planner(server, projectId, 200);
  expect(await json(await chat.get("/orientation"))).toMatchObject({ docs: "unavailable" });
  execFileSync("git", ["add", "docs"], { cwd: folder });
  expect(await json(await chat.get("/orientation"))).toMatchObject({
    projectId,
    docs: "docs/index.md",
    workspaces: [{ id: workspaceId, state: "active" }],
  });
  const query = "Why use stable item IDs?";
  const found = await json<KnowledgeResult>(await chat.lookup("search", { query, baseline: true }));
  expect(found.matches).toMatchObject([
    { path, line: 1, text },
    {
      owner: { projectId },
      status: "user-confirmed",
      text: "Show item IDs in examples.",
      conditions: "v2 only",
    },
  ]);
  expect(found.baseline).toMatchObject([
    { owner: { scope: "global" }, status: "user-confirmed", text: "Prefer short answers." },
  ]);
  expect(await json(await chat.lookup("document", { path }))).toMatchObject({
    path,
    line: 1,
    text,
  });
  expect((await old.lookup("search", { query })).status).toBe(403);
});

it("rejects knowledge reads by non-planners and project or root overrides", async () => {
  const server = await start();
  const worker = await workspace(server, "work");
  const chat = await planner(server, worker.projectId);
  const call = asAgent(server, worker.agentId, worker.workspaceId);
  expect((await call("POST", "memory/search", { query: "ids" })).status).toBe(403);
  expect((await call("GET", "memory/orientation")).status).toBe(403);
  expect((await chat.lookup("search", { query: "ids", projectId: "other" })).status).toBe(400);
  expect((await chat.lookup("document", { path: "docs/a.md", root: "other" })).status).toBe(400);
  expect((await chat.get("/orientation?projectId=other")).status).toBe(400);
});

it("binds one project change per submission and replays its receipt even after forget", async () => {
  const server = await start();
  const { projectId } = await workspace(server, "one");
  const chat = await planner(server, projectId);
  const requestId = await chat.prompt(
    "Remember this for the project: Upgrades to v2 need an empty cache.",
  );
  const save = { ...project, requestId };
  const [first, replay] = await Promise.all([chat.write(save), chat.write(save)]);
  expect(first).toEqual(replay);
  expect(first.status).toBe("user-confirmed");
  expect((await chat.post({ ...save, body: "Another" })).status).toBe(403);
  const { id, version } = first.receipt;
  const correction = await chat.prompt(`Correct project note ${id}: Keep the cache.`);
  const correct = {
    ...project,
    action: "correct",
    id,
    version,
    body: "Keep it.",
    requestId: correction,
  };
  expect((await chat.post({ ...correct, version: "b".repeat(64) })).status).toBe(403);
  const changed = await chat.write(correct);
  expect(await json(await chat.get(`/project/${id}`))).toMatchObject({
    body: correct.body,
    revision: 2,
    source: { reference: `Chat ${chat.agentId}, request ${requestId}` },
    correctedBy: { reference: `Chat ${chat.agentId}, request ${correction}` },
  });
  const forget = await chat.prompt(`Forget project note ${id}`);
  await chat.write({
    action: "forget",
    scope: "project",
    id,
    version: changed.receipt.version,
    requestId: forget,
  });
  expect(await chat.write(save)).toEqual(first);
  expect(await chat.list()).toEqual([]);
});

it("accepts only the planner's own current instruction and exact global text", async () => {
  const text = "Use short summaries.";
  const direct = `Remember for all projects: ${text}`;
  let deliver: ((agentId: string, message: string) => void) | undefined;
  const server = await start({
    extraModules: [
      {
        id: "probe",
        core: false,
        requires: ["agents"],
        setup(host) {
          const agents = host.use(AgentsKey);
          deliver = agents.deliver;
          agents.addPromptHook(() => direct);
        },
      },
    ],
  });
  const worker = await workspace(server, "worker");
  const chat = await planner(server, worker.projectId);
  const other = await planner(server, (await workspace(server, "other")).projectId);
  expect((await asAgent(server, worker.agentId, chat.workspaceId)("GET", "memory")).status).toBe(
    403,
  );
  expect((await asAgent(server, chat.agentId, other.workspaceId)("GET", "memory")).status).toBe(
    403,
  );
  if (!deliver) throw new Error("Missing delivery probe");
  deliver(chat.agentId, direct);
  await until(() => chat.messages().length === 1);
  expect(chat.messages()[0]).toBe(`user: ${direct}`);
  const stale = await chat.prompt(direct);
  expect(await chat.prompt(`Review this:\n> ${direct}`)).toBeUndefined();
  const save = { action: "save", scope: "global", text, requestId: stale };
  expect((await chat.post(save)).status).toBe(403);
  const request = { ...save, requestId: await chat.prompt(direct) };
  expect((await other.post(request)).status).toBe(403);
  expect((await chat.post({ ...request, title: "Other" })).status).toBe(400);
  expect((await chat.post({ ...request, text: "Changed" })).status).toBe(403);
  expect((await chat.post(request, "")).status).toBe(400);
  expect(await chat.list()).toEqual([]);
  const { receipt } = await chat.write(request);
  expect(await json(await other.get(`/global/${receipt.id}`))).toMatchObject({
    title: text,
    body: text,
    conditions: "",
  });

  const index = chat.messages().length;
  const pair = [`Forget global note ${receipt.id}`, "Keep the preference instead."];
  await Promise.all(
    pair.map(async (message) =>
      json(await server.request("POST", `/api/agents/${chat.agentId}/prompt`, { message })),
    ),
  );
  await until(() => chat.messages().length === index + 2);
  expect(chat.messages().slice(index)).toEqual(
    pair.map((message) => `user: ${message}\n\n${direct}`),
  );
});

it("separates checked lessons from completed same-project worker reports and survives restart", async () => {
  const home = join(scratch, "home");
  const server = await start({ home, env: scriptEnv({ worker: [DONE] }) });
  const { projectId, workspaceId, run } = await runUntil(server, "work", IMPLEMENT, "passed");
  const chat = await planner(server, projectId);
  const other = await planner(server, (await workspace(server, "other")).projectId);
  const path = `/reports/${run.id}`;
  const { turnId, summary } = await json<BridgeMemoryReport>(await chat.get(path));
  expect(summary).toBe(DONE.summary);
  const source = { kind: "report", runId: run.id, turnId };
  const lesson = { ...project, source };
  expect((await other.get(path)).status).toBe(404);
  expect((await other.post(lesson)).status).toBe(404);
  expect((await chat.post({ ...lesson, source: { ...source, turnId: run.id } })).status).toBe(404);
  expect((await chat.post({ ...lesson, scope: "global" })).status).toBe(400);
  const first = await chat.write(lesson);
  expect(first.status).toBe("reported");
  expect((await other.get(`/project/${first.receipt.id}`)).status).toBe(404);
  const check = {
    kind: "planner",
    citation: "build.ts:20",
    explanation: "The target purges old entries.",
  };
  expect((await chat.post({ ...project, source: { ...check, citation: " " } })).status).toBe(400);
  const verified = await chat.write({ ...project, source: check });
  expect(await json(await chat.get(`/project/${verified.receipt.id}`))).toMatchObject({
    status: "verified",
    source: { evidence: check.explanation },
    conditions: fields.conditions,
  });
  await json(await server.request("POST", `/api/workspaces/${workspaceId}/archive`));
  const entry = servers.pop();
  server.services.jobs.stop();
  await entry?.agents.manager().stopAll();
  server.close();
  const later = await start({ home, firstId: 1000, startAt: 1_700_000_000_000 + 31 * 86_400_000 });
  const restarted = await planner(later, projectId, 200);
  await until(async () => (await restarted.get(path)).status === 404);
  expect(await json(await restarted.post({ source, ...project }, "restart"))).toEqual(first);
  expect(await restarted.list()).toHaveLength(2);
});

it("files one literal Home proposal, rejects substitution and writes only on approval", async () => {
  const server = await start();
  const chat = await planner(server, (await workspace(server, "home")).projectId);
  const proposal = { ...project, body: "```\n![test](image)\n```", scope: "global" };
  const propose = async () => json<{ approvalId: string }>(await chat.post(proposal));
  const [first, duplicate] = await Promise.all([propose(), propose()]);
  expect(first).toEqual(duplicate);
  const path = `/api/attention/approvals/${first.approvalId}`;
  const { approval } = await json<{ approval: Approval }>(await server.request("GET", path));
  expect(approval.reason.split("\n").every((line) => line.startsWith("    "))).toBe(true);
  expect(JSON.parse(approval.reason)).toEqual(proposal);
  await json(
    await server.request("POST", `${path}/approve`, { subject: { ...proposal, body: "changed" } }),
    409,
  );
  expect(await chat.list()).toHaveLength(0);
  await json(await server.request("POST", `${path}/approve`, {}));
  expect(await propose()).toEqual(first);
  const [note] = await chat.list();
  const saved = await json<MemoryNote>(await chat.get(`/global/${note?.id}`));
  expect(saved).toMatchObject({
    body: proposal.body,
    source: { reference: `Home approval ${first.approvalId}` },
  });
  const forget = { action: "forget", scope: "global", id: saved.id, version: saved.version };
  const decline = await json(await chat.post(forget));
  await json(
    await server.request("POST", `/api/attention/approvals/${decline.approvalId}/decline`, {}),
  );
  expect(await json(await chat.post(forget))).toEqual(decline);
  expect(await chat.list()).toEqual([note]);
  expect(await json(await server.request("GET", "/api/attention/approvals?state=open"))).toEqual({
    approvals: [],
  });
});
