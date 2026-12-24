import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BridgeCaller } from "@pi-spore/module-api";
import type { TestServer } from "@pi-spore/server-core/testing";
import type { ChatState, Inbox, ProjectQuestionReceipt } from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { scratch, servers, setUp, start, tearDown, workspace } from "./pipelines-testing.js";
import { createRun, deliveredWith, newWorkerChat, stopped } from "./runs-testing.js";
import { asAgent, chat, json, until } from "./testing.js";

beforeEach(setUp);
afterEach(tearDown);

const ask = { scope: "Add a cache", question: "Which keys should we keep?" };
const choice = {
  kind: "reversible",
  answer: "Keep recent keys",
  reason: "We can evict them later",
};
const escalate = {
  kind: "escalate",
  question: "Should deleting a save require confirmation?",
  reason: "A second click prevents mistakes but slows cleanup.",
  options: ["Ask before deleting", "Delete immediately"],
  recommended: 0,
};
const inbox = (server: TestServer) =>
  server.request("GET", "/api/attention/inbox").then((r) => json<Inbox>(r));

function post(
  server: TestServer,
  { agentId, workspaceId, readOnly }: BridgeCaller,
  body: unknown,
  key: string,
  route = "project-questions",
  proof?: string,
) {
  const token = server.agentTokens.issue({ agentId, workspaceId, readOnly: !!readOnly });
  return server.request("POST", `/api/bridge/${route}`, body, {
    authorization: `Bearer ${token}`,
    "idempotency-key": key,
    ...(proof && { "x-spore-evidence": proof }),
  });
}

async function planner(server: TestServer, projectId: string, status = 200) {
  const { workspace } = await json<{ workspace: { id: string } }>(
    await server.request("POST", "/api/workspaces/planner", { projectId }),
  );
  const { agent } = await json<{ agent: { id: string } }>(
    await server.request("POST", "/api/agents", { workspaceId: workspace.id }),
    status,
  );
  return { agentId: agent.id, workspaceId: workspace.id, readOnly: true };
}

async function busy(server: TestServer, agentId: string) {
  await json(await server.request("POST", `/api/agents/${agentId}/prompt`, { message: "/dialog" }));
  await until(async () =>
    (await inbox(server)).items.some((item) => item.kind === "dialog" && item.agentId === agentId),
  );
  return async (requestId: string) => {
    await until(async () => {
      const [snapshot] = (await server.events.snapshot(`agent:${agentId}`)) as {
        chat: ChatState;
      }[];
      return snapshot?.chat.queue.followUp.some((text) => text.includes(requestId)) ?? false;
    });
    await json(
      await server.request("POST", `/api/agents/${agentId}/dialog`, {
        dialogId: "dlg-1",
        confirmed: true,
      }),
    );
  };
}

it("carries the linked card to a busy planner and cited advice back to the busy origin", async () => {
  const server = await start();
  const origin = await workspace(server, "keys");
  const { projectId, workspaceId } = origin;
  const link = async (title: string) => {
    const { card } = await json<{ card: { id: string } }>(
      await server.request("POST", "/api/kanban/cards", { projectId, title }),
      201,
    );
    await json(
      await server.request("POST", `/api/kanban/cards/${card.id}/start`, { workspaceId }),
      201,
    );
    return card.id;
  };
  const cardId = await link("Cache keys");
  const target = await planner(server, projectId, 201);
  const release = await busy(server, target.agentId);
  const { requestId } = await json<ProjectQuestionReceipt>(
    await post(server, origin, ask, "ask"),
    201,
  );
  await release(requestId);
  expect(await deliveredWith(server, target.agentId, requestId)).toContain(cardId);
  const resume = await busy(server, origin.agentId);
  const answer = { requestId, kind: "sourced", answer: "Keep all keys" };
  await json(await post(server, target, answer, "missing", "project-answers"), 400);
  const source = "docs/cache.md#keys";
  await json(
    await post(server, target, { ...answer, sources: [source] }, "answer", "project-answers"),
  );
  await resume(requestId);
  expect(await deliveredWith(server, origin.agentId, requestId)).toContain(source);
  await link("Cleanup");
  await json(await post(server, origin, ask, "ambiguous"), 400);
  await json(await post(server, origin, { ...ask, cardId: "unlinked" }, "wrong"), 404);
  await json(await post(server, origin, { ...ask, cardId }, "selected"), 201);
});

it("recovers a cardless question, follows planner switches and replays both receipts after cache expiry", async () => {
  const home = join(scratch, "home");
  let server = await start({ home });
  const restart = async (n: number) => {
    server.services.jobs.stop();
    await servers.pop()?.agents.manager().stopAll();
    server.close();
    server = await start({
      home,
      firstId: 1000 * n,
      startAt: 1_700_000_000_000 + n * 31 * 86_400_000,
    });
  };
  const origin = await workspace(server, "cache");
  const send = () => post(server, origin, ask, "ask");
  const receipt = await json<ProjectQuestionReceipt>(await send(), 201);
  const old = await planner(server, origin.projectId);
  const { requestId } = receipt;
  expect(await deliveredWith(server, old.agentId, requestId)).toContain(origin.workspaceId);
  await restart(1);
  expect(await json(await send(), 201)).toEqual(receipt);
  await json(await post(server, origin, { ...ask, scope: "changed" }, "ask"), 422);
  await until(() => servers[0]?.agents.manager().view(old.agentId).status === "idle");
  const current = { ...old, agentId: await newWorkerChat(server, old.workspaceId) };
  await deliveredWith(server, current.agentId, requestId);
  const answer = (caller: BridgeCaller, key = "answer") =>
    post(server, caller, { requestId, ...choice }, key, "project-answers");
  await json(await answer(old), 403);
  const other = await newWorkerChat(server, origin.workspaceId);
  const result = await json(await answer(current));
  expect(result).toEqual({ requestId, state: "answered" });
  await restart(2);
  expect(await json(await answer(current))).toEqual(result);
  await json(await answer(current, "another"), 409);
  expect(await chat(server, other)).toEqual([]);
  await json(await server.request("POST", `/api/agents/${origin.agentId}/activate`));
  expect(await deliveredWith(server, origin.agentId, requestId)).toContain(choice.reason);
  expect(
    (await chat(server, origin.agentId)).filter(
      (m) => m.startsWith("user:") && m.includes(requestId),
    ),
  ).toHaveLength(1);
});

it("files only the public choice and queues the human answer only for the original chat", async () => {
  const server = await start();
  const origin = await workspace(server, "saves");
  const { requestId } = await json<ProjectQuestionReceipt>(
    await post(
      server,
      origin,
      {
        question: "Compare internal notes A and B. Resolve conflicting deletion rules for task 42.",
        scope: "Internal save controls handoff",
        disposition: "consequential",
      },
      "ask",
    ),
    201,
  );
  const target = await planner(server, origin.projectId);
  await deliveredWith(server, target.agentId, requestId);
  const answer = (body: unknown, key: string) => post(server, target, body, key, "project-answers");
  await json(await answer({ requestId, ...choice }, "guess"), 409);
  await json(await answer({ requestId, ...escalate, recommended: 2 }, "invalid"), 400);
  const { kind, reason, options } = escalate;
  expect((await answer({ requestId, kind, reason, options }, "legacy")).status).toBe(400);
  const file = (key: string) => answer({ requestId, ...escalate }, key);
  const receipt = await json<{ homeQuestionId: string }>(await file("file"));
  expect(await json(await file("file"))).toEqual(receipt);
  await json(await file("repeat"), 409);
  await json(
    await asAgent(server, origin.agentId, origin.workspaceId)("POST", "questions", {
      question: "Unrelated?",
    }),
    201,
  );
  const other = await newWorkerChat(server, origin.workspaceId);
  await stopped(server, target.agentId);
  await newWorkerChat(server, target.workspaceId);
  const open = (await inbox(server)).items.filter(
    (i) => i.kind === "question" || i.kind === "approval",
  );
  const source = `[Project Agent](#/workspaces/${target.workspaceId}/chats/${target.agentId})`;
  expect(open).toMatchObject([
    {
      agentId: origin.agentId,
      question: {
        id: receipt.homeQuestionId,
        question: `${escalate.question}\n\n${reason}\n\n${source} · Your answer doesn’t approve work or publication.`,
        choices: options,
        steps: [{ type: "select", recommended: 0, allowOther: true }],
      },
    },
  ]);
  const respond = () =>
    server.request("POST", `/api/attention/questions/${receipt.homeQuestionId}/answer`, {
      answers: [{ type: "select", other: "Only for bulk deletion" }],
    });
  await json(await respond());
  await json(await respond(), 409);
  expect(await chat(server, other)).toEqual([]);
  await json(await server.request("POST", `/api/agents/${origin.agentId}/activate`));
  expect(await deliveredWith(server, origin.agentId, receipt.homeQuestionId)).toContain(
    "Answer: Other: Only for bulk deletion",
  );
});

it("refuses foreign, run and inactive inquiry targets without starting or creating chats", async () => {
  const launches = join(scratch, "launches");
  const server = await start({ env: { FAKE_PI_RECORD: launches } });
  const target = await workspace(server, "target", { git: true });
  const other = await workspace(server, "other");
  const adviser = await planner(server, target.projectId, 201);
  const { coordinator } = await createRun(server, target.projectId, "feature");
  await json(
    await server.request("POST", `/api/agents/${adviser.agentId}/prompt`, {
      message: "Check status",
    }),
  );
  const before = readFileSync(launches, "utf8");
  const proof = before
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).env)
    .find((env) => env.PI_SPORE_AGENT_ID === adviser.agentId).PI_SPORE_EVIDENCE_KEY;
  let call = 0;
  const ask = (workspaceId: string, caller: BridgeCaller = adviser, extra = {}) =>
    post(
      server,
      caller,
      { workspaceId, kind: "status", ...extra },
      `status-${++call}`,
      "workspace-inquiries",
      proof,
    );
  await json(await ask(other.workspaceId), 404);
  await json(await ask(coordinator.workspaceId), 403);
  await json(await ask(target.workspaceId, target), 403);
  await json(await ask(target.workspaceId, adviser, { chatId: target.agentId }), 400);
  await json(await server.request("POST", `/api/workspaces/${target.workspaceId}/park`));
  await json(await ask(target.workspaceId), 403);
  await json(await server.request("POST", `/api/workspaces/${target.workspaceId}/resume`));
  await json(await server.request("POST", `/api/agents/${target.agentId}/close`));
  await json(await ask(target.workspaceId), 409);
  expect(
    await json(await server.request("GET", `/api/agents?workspaceId=${target.workspaceId}`)),
  ).toEqual({ agents: [] });
  expect(readFileSync(launches, "utf8") === before).toBe(true);
});

it("rejects wrong roles, destinations and foreign replies and surfaces a closed asking chat", async () => {
  const server = await start();
  const origin = await workspace(server, "origin", { git: true });
  const other = await workspace(server, "other");
  const foreign = await planner(server, other.projectId, 201);
  const { coordinator } = await createRun(server, origin.projectId, "feature");
  const { agent } = await json<{ agent: { id: string } }>(
    await server.request("POST", "/api/agents/chats", {
      workspaceId: origin.workspaceId,
      kind: "side",
    }),
    201,
  );
  for (const caller of [
    coordinator,
    foreign,
    { ...origin, agentId: agent.id },
    { ...origin, workspaceId: other.workspaceId },
  ])
    await json(await post(server, caller, ask, "denied"), 403);
  const inquiry = { versionId: "version", cardId: "card", kind: "status" };
  await json(await post(server, origin, inquiry, "inquire", "assigned-inquiries"), 403);
  await json(
    await post(
      server,
      foreign,
      { ...inquiry, workspaceId: origin.workspaceId },
      "override",
      "assigned-inquiries",
    ),
    400,
  );
  await json(
    await post(
      server,
      foreign,
      { requestId: "q", answer: "done", source: "report" },
      "reply",
      "assigned-replies",
    ),
    403,
  );
  await json(await post(server, origin, { ...ask, projectId: other.projectId }, "override"), 400);
  await json(await post(server, origin, ask, ""), 400);
  const { requestId } = await json<ProjectQuestionReceipt>(
    await post(server, origin, ask, "ask"),
    201,
  );
  const target = await planner(server, origin.projectId);
  const resolve = (caller: BridgeCaller) =>
    post(server, caller, { requestId, ...choice }, "respond", "project-answers");
  await json(await resolve(foreign), 404);
  await json(await resolve(origin), 403);
  await json(await server.request("POST", `/api/agents/${origin.agentId}/close`));
  await json(await resolve(target), 409);
  expect((await inbox(server)).items).toContainEqual(
    expect.objectContaining({ kind: "notice", id: requestId }),
  );
});
