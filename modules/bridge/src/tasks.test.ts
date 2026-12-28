import { rmSync } from "node:fs";
import { join } from "node:path";
import type { TestServer } from "@pi-spore/server-core/testing";
import type { Workspace } from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  createRun,
  laneOf,
  launchOf,
  newWorkerChat,
  openApprovals,
  passLane,
  project,
  scratch,
  servers,
  setUp,
  start,
  startLane,
  tearDown,
  untilDelivered,
} from "./runs-testing.js";
import { json, until } from "./testing.js";

beforeEach(setUp);
afterEach(tearDown);

async function owner(server: TestServer, agentId: string) {
  await json(await server.request("POST", `/api/agents/${agentId}/prompt`, { message: "hello" }));
  await untilDelivered(server, agentId, "assistant: echo: hello");
  const env = launchOf(agentId)?.env;
  return (body?: unknown, receipt?: string) =>
    server.request(body ? "POST" : "GET", "/api/bridge/tasks", body, {
      authorization: `Bearer ${env?.PI_SPORE_TOKEN}`,
      "x-spore-evidence": String(env?.PI_SPORE_EVIDENCE_KEY),
      ...(receipt && { "idempotency-key": receipt }),
    });
}

const first = { title: "Build", status: "active" };
const second = { title: "Review", status: "pending" };

it("keeps replacements per chat across switching, compaction and restart until cleared", async () => {
  const home = join(scratch, "home");
  let server = await start({ home });
  const { projectId } = await project(server, "tasks");
  const { workspace } = await json<{ workspace: Workspace }>(
    await server.request("POST", "/api/workspaces", {
      projectId,
      name: "tasks",
      isolation: "in-place",
    }),
    201,
  );
  const agentId = await newWorkerChat(server, workspace.id);
  const topic = `agent-tasks:${agentId}`;
  const call = await owner(server, agentId);
  expect(await server.events.snapshot(topic)).toEqual([{ agentId, tasks: [] }]);
  const original = { tasks: [first, second] };
  const replacement = {
    activity: "Checking",
    tasks: [second, { title: "Built", status: "completed" }],
  };
  await json(await call(original, "one"));
  await json(await call(replacement, "two"));
  await json(await call(original, "one"));
  for (const body of [
    { ...original, agentId },
    { tasks: [{ ...first, url: "https://example.org" }] },
    { tasks: [first, { ...second, title: " " }] },
    { tasks: Array(33).fill(first) },
    { tasks: [{ ...first, laneId: "foreign" }] },
  ])
    expect((await call(body)).status).toBe(400);
  const current = { agentId, ...replacement };
  expect(server.events.eventsOf(topic)).toEqual([{ agentId, ...original }, current]);
  await json(await server.request("POST", `/api/agents/${agentId}/compact`));
  expect(await json(await call())).toEqual(replacement);
  const next = await newWorkerChat(server, workspace.id);
  expect(await server.events.snapshot(`agent-tasks:${next}`)).toEqual([
    { agentId: next, tasks: [] },
  ]);
  expect(await json(await server.request("GET", `/api/agents/${agentId}/tasks`))).toEqual(current);
  const token = server.agentTokens.issue({ agentId, workspaceId: workspace.id });
  const inactive = await server.request(
    "POST",
    "/api/bridge/tasks",
    { tasks: [] },
    {
      authorization: `Bearer ${token}`,
      "x-spore-evidence": String(launchOf(agentId)?.env.PI_SPORE_EVIDENCE_KEY),
    },
  );
  expect(inactive.status).toBe(403);
  await json(await server.request("POST", `/api/agents/${agentId}/activate`));
  server.services.jobs.stop();
  await servers.pop()?.agents.manager().stopAll();
  server.close();
  rmSync(join(scratch, "record.jsonl"));
  server = await start({ home, firstId: 1000 });
  expect(await server.events.snapshot(topic)).toEqual([current]);
  const resumed = await owner(server, agentId);
  expect(await json(await resumed())).toEqual(replacement);
  await json(await resumed({ tasks: [] }, "clear"));
  expect(server.events.eventsOf(topic)).toEqual([{ agentId, tasks: [] }]);
  expect(await server.events.snapshot(topic)).toEqual([{ agentId, tasks: [] }]);
});

it("refuses planner access and an inherited token without the chat's parent proof", async () => {
  const server = await start();
  const { projectId } = await project(server, "access");
  const { run } = await createRun(server, projectId, "access");
  const call = await owner(server, run.coordinatorAgentId);
  await json(await call({ tasks: [first] }));
  const { workspace } = await json<{ workspace: Workspace }>(
    await server.request("POST", "/api/workspaces/planner", { projectId }),
  );
  const plannerId = await newWorkerChat(server, workspace.id);
  const planner = await owner(server, plannerId);
  expect((await planner({ tasks: [second] })).status).toBe(403);
  const headers = (id: string) => ({
    "x-pi-spore-token": "",
    authorization: `Bearer ${launchOf(id)?.env.PI_SPORE_TOKEN}`,
  });
  const read = await server.request(
    "GET",
    `/api/agents/${run.coordinatorAgentId}/tasks`,
    undefined,
    headers(plannerId),
  );
  expect(read.status).toBe(401);
  const inherited = headers(run.coordinatorAgentId);
  expect((await server.request("GET", "/api/bridge/tasks", undefined, inherited)).status).toBe(403);
  expect((await server.request("POST", "/api/bridge/tasks", { tasks: [] }, inherited)).status).toBe(
    403,
  );
  expect(await json(await call())).toEqual({ tasks: [first] });
});

it("links concurrent tasks only to this run's lanes as their workspaces appear without gating work", async () => {
  const server = await start();
  const { projectId } = await project(server, "parallel");
  const { run, coordinator } = await createRun(server, projectId, "parallel");
  const { agentId } = coordinator;
  const call = await owner(server, agentId);
  expect(launchOf(agentId)?.argv.join(",").split(",")).toContain("update_tasks");
  const a = await startLane(run, coordinator, "one");
  const b = await startLane(run, coordinator, "two", { model: "fake/strong" });
  await until(async () => (await laneOf(server, run.id, a.id)).state === "running");
  const list = { tasks: [a, b].map(({ id, name }) => ({ ...first, title: name, laneId: id })) };
  await json(await call(list));
  const topic = `agent-tasks:${agentId}`;
  const linked = {
    ...list.tasks[0],
    workspaceId: (await laneOf(server, run.id, a.id)).workspaceId,
  };
  expect(await server.events.snapshot(topic)).toEqual([
    { agentId, tasks: [linked, list.tasks[1]] },
  ]);
  const [approval] = await openApprovals(server);
  await json(await server.request("POST", `/api/attention/approvals/${approval?.id}/approve`, {}));
  await passLane(server, run.id, b.id);
  const both = {
    agentId,
    tasks: [
      linked,
      { ...list.tasks[1], workspaceId: (await laneOf(server, run.id, b.id)).workspaceId },
    ],
  };
  expect(server.events.eventsOf(topic).at(-1)).toEqual(both);
  expect(await server.events.snapshot(topic)).toEqual([both]);
  expect(await json(await call())).toEqual(list);
  const other = await createRun(server, projectId, "other");
  const foreign = await owner(server, other.coordinator.agentId);
  expect((await foreign(list)).status).toBe(400);
  expect((await foreign({ tasks: [{ ...first, workspaceId: linked.workspaceId }] })).status).toBe(
    400,
  );
  expect(await json(await foreign())).toEqual({ tasks: [] });
});
