import type { BridgeCaller } from "@pi-spore/module-api";
import type { TestServer } from "@pi-spore/server-core/testing";
import type {
  ProposeSupervisionRequest,
  SupervisionDraft,
  SupervisionReview,
} from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { setUp, start, tearDown, workspace } from "./pipelines-testing.js";
import { newWorkerChat } from "./runs-testing.js";
import { json } from "./testing.js";

beforeEach(setUp);
afterEach(tearDown);

function post(
  server: TestServer,
  { agentId, workspaceId, readOnly }: BridgeCaller,
  route: string,
  body: unknown,
  key?: string,
) {
  const token = server.agentTokens.issue({ agentId, workspaceId, readOnly: !!readOnly });
  return server.request("POST", `/api/bridge/${route}`, body, {
    authorization: `Bearer ${token}`,
    ...(key === undefined ? {} : { "idempotency-key": key }),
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

async function addCard(
  server: TestServer,
  projectId: string,
  title: string,
  labels: string[] = [],
) {
  const { card } = await json<{ card: { id: string } }>(
    await server.request("POST", "/api/kanban/cards", { projectId, title, labels }),
    201,
  );
  return card.id;
}

function plan(cardId: string): ProposeSupervisionRequest["plans"][number] {
  return {
    cardId,
    outcome: "A readable implementation plan",
    scope: "Update the report layout",
    slices: [
      { scope: "Layout", pipeline: "default", reason: "The user selected the default pipeline" },
    ],
    checks: ["Check the report layout"],
    openDecisions: ["Confirm the final heading"],
    result: { kind: "pr", base: "main", summary: "One isolated layout pull request" },
    after: [],
  };
}

async function snapshot(server: TestServer, projectId: string) {
  const [cards, approvals, workspaces, runs] = await Promise.all([
    server.request("GET", `/api/kanban/cards?projectId=${projectId}`),
    server.request("GET", "/api/attention/approvals"),
    server.request("GET", `/api/workspaces?projectId=${projectId}`),
    server.request("GET", `/api/runs?projectId=${projectId}`),
  ]);
  return {
    cards: await json(cards),
    approvals: (await json<{ approvals: { id: string }[] }>(approvals)).approvals.map((a) => a.id),
    workspaces: (await json<{ workspaces: { id: string }[] }>(workspaces)).workspaces.map(
      (w) => w.id,
    ),
    runs: (await json<{ runs: { id: string }[] }>(runs)).runs.map((r) => r.id),
  };
}

it("replays a label proposal after drift and lets a fresh active planner review the original", async () => {
  const server = await start();
  const origin = await workspace(server, "drafts");
  const { projectId } = origin;
  const cardId = await addCard(server, projectId, "Original", ["ship"]);
  const original = await planner(server, projectId, 201);
  const proposal: ProposeSupervisionRequest = {
    selection: { label: "ship" },
    plans: [plan(cardId)],
  };
  const before = await snapshot(server, projectId);
  const first = await json<SupervisionDraft>(
    await post(server, original, "supervision/propose", proposal, "proposal-call"),
    201,
  );
  expect(first).toMatchObject({
    selection: { label: "ship" },
    activeLimit: 2,
    members: [{ cardId }],
  });
  expect(await snapshot(server, projectId)).toEqual(before);

  await json(await server.request("PATCH", `/api/kanban/cards/${cardId}`, { labels: [] }));
  await addCard(server, projectId, "Later", ["ship"]);
  const replay = await json<SupervisionDraft>(
    await post(server, original, "supervision/propose", proposal, "proposal-call"),
    201,
  );
  expect(replay).toEqual(first);
  const fresh = { ...original, agentId: await newWorkerChat(server, original.workspaceId) };
  const afterDrift = await snapshot(server, projectId);

  const latest = await json<SupervisionReview>(await post(server, fresh, "supervision/review", {}));
  const exact = await json<SupervisionReview>(
    await post(server, fresh, "supervision/review", { versionId: first.versionId }),
  );
  expect(latest.draft).toEqual(first);
  expect(exact).toEqual(latest);
  expect(latest.draft.members.map((member) => member.cardId)).toEqual([cardId]);
  expect(latest.current).toMatchObject([{ cardId, changes: [] }]);
  expect(await snapshot(server, projectId)).toEqual(afterDrift);
});

it("rejects wrong, inactive, and foreign callers without accepting project or actor overrides", async () => {
  const server = await start();
  const origin = await workspace(server, "origin");
  const other = await workspace(server, "other");
  const cardId = await addCard(server, origin.projectId, "Origin card");
  const target = await planner(server, origin.projectId, 201);
  const foreign = await planner(server, other.projectId, 201);
  const proposal: ProposeSupervisionRequest = {
    selection: { cardIds: [cardId] },
    plans: [plan(cardId)],
  };
  const saved = await json<SupervisionDraft>(
    await post(server, target, "supervision/propose", proposal, "origin-call"),
    201,
  );

  await json(await post(server, origin, "supervision/propose", proposal, "wrong-role"), 403);
  await json(await post(server, origin, "supervision/review", {}), 403);
  const fresh = { ...target, agentId: await newWorkerChat(server, target.workspaceId) };
  await json(await post(server, target, "supervision/propose", proposal, "inactive"), 403);
  await json(await post(server, target, "supervision/review", {}), 403);
  await json(
    await post(server, foreign, "supervision/review", { versionId: saved.versionId }),
    404,
  );
  await json(await post(server, foreign, "supervision/propose", proposal, "foreign-card"), 404);
  await json(
    await post(
      server,
      fresh,
      "supervision/propose",
      {
        ...proposal,
        projectId: other.projectId,
      },
      "project-override",
    ),
    400,
  );
  await json(await post(server, fresh, "supervision/review", { projectId: other.projectId }), 400);
  await json(
    await post(
      server,
      fresh,
      "supervision/propose",
      {
        ...proposal,
        agentId: origin.agentId,
      },
      "actor-override",
    ),
    400,
  );
  await json(await post(server, fresh, "supervision/propose", proposal), 400);

  const route = "supervision/request-approval";
  const exact = { versionId: saved.versionId };
  await json(await post(server, origin, route, exact, "wrong"), 403);
  await json(await post(server, target, route, exact, "inactive-request"), 403);
  await json(await post(server, fresh, route, exact), 400);
  await json(await post(server, fresh, route, {}, "latest"), 400);
  await json(await post(server, fresh, route, { ...exact, activeLimit: 1 }, "edit"), 400);
  expect(await json(await post(server, fresh, route, exact, "disabled"), 422)).toMatchObject({
    error: { code: "not_supported" },
  });
});
