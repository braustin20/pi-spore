import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestServer } from "@pi-spore/server-core/testing";
import type { Approval, Card, Inbox, PipelineRun, Run } from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { LIMIT } from "./pipelines-testing.js";
import {
  artifacts,
  createRun,
  deliveredWith,
  getRun,
  laneOf,
  laneWorker,
  newWorkerChat,
  openApprovals,
  passLane,
  project,
  runs,
  setUp,
  start,
  startLane,
  stopped,
  tearDown,
  workspaceOf,
} from "./runs-testing.js";
import { asAgent, chat, json, until } from "./testing.js";

beforeEach(setUp);
afterEach(tearDown);

async function planner(server: TestServer, projectId: string) {
  const { workspace } = await json<{ workspace: { id: string } }>(
    await server.request("POST", "/api/workspaces/planner", { projectId }),
  );
  const { agent } = await json<{ agent: { id: string } }>(
    await server.request("POST", "/api/agents", { workspaceId: workspace.id }),
    201,
  );
  return { agentId: agent.id, workspaceId: workspace.id };
}

async function enrollRun(
  server: TestServer,
  projectId: string,
  title: string,
  adviser?: Awaited<ReturnType<typeof planner>>,
) {
  const { card } = await json<{ card: Card }>(
    await server.request("POST", "/api/kanban/cards", { title, projectId }),
    201,
  );
  adviser ??= await planner(server, projectId);
  const { approval } = await json<{ approval: Approval }>(
    await asAgent(server, adviser.agentId, adviser.workspaceId)("POST", `cards/${card.id}/start`, {
      target: { kind: "run" },
      reason: "Coordinate this work",
    }),
    201,
  );
  await json(
    await server.request("POST", `/api/attention/approvals/${approval.id}/approve`, {
      subject: { cardId: card.id, target: { kind: "run" } },
    }),
  );
  const { runs } = await json<{ runs: Run[] }>(
    await server.request("GET", `/api/runs?projectId=${projectId}`),
  );
  const run = runs[0];
  if (!run) throw new Error("The approved card did not create a run");
  return { adviser, card, run };
}

async function approveExisting(
  server: TestServer,
  adviser: { agentId: string; workspaceId: string },
  projectId: string,
  title: string,
  workspaceId: string,
) {
  const { card } = await json<{ card: Card }>(
    await server.request("POST", "/api/kanban/cards", { title, projectId }),
    201,
  );
  const { approval } = await json<{ approval: Approval }>(
    await asAgent(server, adviser.agentId, adviser.workspaceId)("POST", `cards/${card.id}/start`, {
      target: { kind: "existing", workspaceId },
      reason: "Add to the busy run",
    }),
    201,
  );
  await json(
    await server.request("POST", `/api/attention/approvals/${approval.id}/approve`, {
      subject: { cardId: card.id, target: { kind: "existing", workspaceId } },
    }),
  );
  return card;
}

const notices = async (server: TestServer, agentId: string) =>
  (await chat(server, agentId)).filter((message) =>
    message.startsWith("user: Delegated workspace "),
  );

const inbox = (server: TestServer) =>
  server.request("GET", "/api/attention/inbox").then((response) => json<Inbox>(response));

const queued = async (server: TestServer, agentId: string, text: string) => {
  await until(async () => {
    const [snapshot] = (await server.events.snapshot(`agent:${agentId}`)) as {
      chat: { queue: { followUp: string[] } };
    }[];
    return snapshot?.chat.queue.followUp.some((message) => message.includes(text)) ?? false;
  });
};

const idle = async (server: TestServer, agentId: string) => {
  await until(async () => {
    const { agent } = await json<{ agent: { status: string } }>(
      await server.request("GET", `/api/agents/${agentId}`),
    );
    return agent.status === "idle";
  });
};

it("sends run IDs and card IDs for a coordinator report and failure", async () => {
  const server = await start();
  const { projectId } = await project(server, "delegated-run");
  const { adviser, card, run } = await enrollRun(server, projectId, "Run notices");
  const prefix = `user: Delegated workspace ${run.workspaceId} · run ${run.id} · cards ${card.id} ·`;

  await deliveredWith(server, adviser.agentId, `${prefix} reported ${run.coordinatorAgentId}`);
  expect(
    (await chat(server, run.coordinatorAgentId)).some((message) =>
      message.includes(`Card: Run notices (card ${card.id})`),
    ),
  ).toBe(true);

  await stopped(server, run.coordinatorAgentId);
  const next = await newWorkerChat(server, run.workspaceId);
  await deliveredWith(server, next, "coordinator of the run");
  await idle(server, next);
  expect((await getRun(server, run.id)).coordinatorAgentId).toBe(next);
  expect(await notices(server, adviser.agentId)).toEqual([
    `${prefix} reported ${run.coordinatorAgentId}`,
  ]);

  await server.request("POST", `/api/agents/${next}/prompt`, { message: "crash" });
  await deliveredWith(server, adviser.agentId, `${prefix} failed ${next}`);
  expect(await notices(server, adviser.agentId)).toEqual([
    `${prefix} reported ${run.coordinatorAgentId}`,
    `${prefix} failed ${next}`,
  ]);
});

it("tracks cards approved while the coordinator drains a busy follow-up", async () => {
  const server = await start();
  const { projectId } = await project(server, "busy-coordinator");
  const adviser = await planner(server, projectId);
  const manual = await createRun(server, projectId, "Busy run");
  const run = manual.run;
  const workspace = await workspaceOf(server, run.workspaceId);
  const hold = join(workspace.path, ".fake-pi-hold-settle");
  const busy = async () => {
    writeFileSync(hold, "");
    await json(
      await server.request("POST", `/api/agents/${run.coordinatorAgentId}/prompt`, {
        message: "turns:1",
      }),
    );
    await until(async () => {
      const { agent } = await json<{ agent: { status: string } }>(
        await server.request("GET", `/api/agents/${run.coordinatorAgentId}`),
      );
      return agent.status === "busy";
    });
  };

  await busy();
  const first = await approveExisting(
    server,
    adviser,
    projectId,
    "First busy card",
    run.workspaceId,
  );
  await queued(server, run.coordinatorAgentId, first.id);
  rmSync(hold);
  const firstPrefix = `user: Delegated workspace ${run.workspaceId} · run ${run.id} · cards ${first.id} ·`;
  await deliveredWith(server, adviser.agentId, `${firstPrefix} reported ${run.coordinatorAgentId}`);
  await idle(server, run.coordinatorAgentId);

  await busy();
  const second = await approveExisting(
    server,
    adviser,
    projectId,
    "Second busy card",
    run.workspaceId,
  );
  await queued(server, run.coordinatorAgentId, second.id);
  rmSync(hold);
  const grouped = `user: Delegated workspace ${run.workspaceId} · run ${run.id} · cards ${first.id}, ${second.id} · reported ${run.coordinatorAgentId}`;
  await deliveredWith(server, adviser.agentId, grouped);
  expect(await notices(server, adviser.agentId)).toEqual([
    `${firstPrefix} reported ${run.coordinatorAgentId}`,
    grouped,
  ]);
});

it("uses the final approved run target, groups cards and reports a pipeline block", async () => {
  const server = await start({ script: { worker: [{ error: LIMIT }] } });
  const { projectId } = await project(server, "grouped-run");
  const { adviser, card, run } = await enrollRun(server, projectId, "First card");
  const firstPrefix = `user: Delegated workspace ${run.workspaceId} · run ${run.id} · cards ${card.id} ·`;
  await deliveredWith(server, adviser.agentId, `${firstPrefix} reported ${run.coordinatorAgentId}`);
  await idle(server, run.coordinatorAgentId);

  const { card: second } = await json<{ card: Card }>(
    await server.request("POST", "/api/kanban/cards", {
      title: "Second card",
      projectId,
    }),
    201,
  );
  const { approval } = await json<{ approval: Approval }>(
    await asAgent(server, adviser.agentId, adviser.workspaceId)(
      "POST",
      `cards/${second.id}/start`,
      { target: { kind: "run" }, reason: "Add to the run" },
    ),
    201,
  );
  await json(
    await server.request("POST", `/api/attention/approvals/${approval.id}/approve`, {
      subject: {
        cardId: second.id,
        target: { kind: "existing", workspaceId: run.workspaceId },
      },
    }),
  );
  const grouped = `user: Delegated workspace ${run.workspaceId} · run ${run.id} · cards ${card.id}, ${second.id} · reported ${run.coordinatorAgentId}`;
  await deliveredWith(server, adviser.agentId, grouped);

  const { run: pipeline } = await json<{ run: PipelineRun }>(
    await server.request("POST", `/api/pipelines/workspaces/${run.workspaceId}/runs`, {
      pipeline: "p",
      brief: "Build it",
    }),
    201,
  );
  await until(async () => {
    const { run: current } = await json<{ run: PipelineRun }>(
      await server.request("GET", `/api/pipelines/runs/${pipeline.id}`),
    );
    return current.blocked !== undefined;
  });
  const blocked = `user: Delegated workspace ${run.workspaceId} · run ${run.id} · cards ${card.id}, ${second.id} · pipeline-blocked ${pipeline.id}`;
  await deliveredWith(server, adviser.agentId, blocked);
  expect(await notices(server, adviser.agentId)).toEqual([
    `${firstPrefix} reported ${run.coordinatorAgentId}`,
    grouped,
    blocked,
  ]);
});

it("wakes once for a coordinator Home question and leaves the decision with the user", async () => {
  const server = await start();
  const { projectId } = await project(server, "home-question");
  const { adviser, card, run } = await enrollRun(server, projectId, "Home question");
  const prefix = `user: Delegated workspace ${run.workspaceId} · run ${run.id} · cards ${card.id} ·`;
  await deliveredWith(server, adviser.agentId, `${prefix} reported ${run.coordinatorAgentId}`);

  await json(
    await server.request("POST", `/api/agents/${run.coordinatorAgentId}/prompt`, {
      message: "ask:Private choice?",
    }),
  );
  await until(async () =>
    (await inbox(server)).items.some(
      (item) => item.kind === "question" && item.agentId === run.coordinatorAgentId,
    ),
  );
  const question = (await inbox(server)).items.find(
    (item) => item.kind === "question" && item.agentId === run.coordinatorAgentId,
  );
  if (question?.kind !== "question") throw new Error("Missing Home question");
  await deliveredWith(server, adviser.agentId, `${prefix} question ${question.question.id}`);
  expect(question.question.state).toBe("open");

  const agentToken = server.agentTokens.issue({
    agentId: run.coordinatorAgentId,
    workspaceId: run.workspaceId,
  });
  const refused = await server.request(
    "POST",
    `/api/attention/questions/${question.question.id}/answer`,
    { answer: "Yes" },
    { authorization: `Bearer ${agentToken}`, "x-pi-spore-token": "" },
  );
  expect(refused.status).toBe(401);
  await json(
    await server.request("POST", `/api/attention/questions/${question.question.id}/answer`, {
      answer: "Yes",
    }),
  );
  await until(async () =>
    (await chat(server, run.coordinatorAgentId)).some(
      (message) => message.startsWith("assistant:") && message.includes("Answer: Yes"),
    ),
  );
  await idle(server, run.coordinatorAgentId);
  expect(await notices(server, adviser.agentId)).toEqual([
    `${prefix} reported ${run.coordinatorAgentId}`,
    `${prefix} question ${question.question.id}`,
  ]);
});

it("keeps lane results, waits and lane questions quiet for the planner", async () => {
  const server = await start();
  const { projectId } = await project(server, "lane-quiet");
  const { adviser, card, run } = await enrollRun(server, projectId, "Lane quiet");
  const prefix = `user: Delegated workspace ${run.workspaceId} · run ${run.id} · cards ${card.id} ·`;
  await deliveredWith(server, adviser.agentId, `${prefix} reported ${run.coordinatorAgentId}`);
  const coordinator = { agentId: run.coordinatorAgentId, workspaceId: run.workspaceId };
  await artifacts.write({ scope: "workspace", id: run.workspaceId }, "briefs/lane.md", "Build it");

  const lane = await startLane(run, coordinator, "lane");
  await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
  const current = await laneOf(server, run.id, lane.id);
  const worker = await laneWorker(server, current);
  await passLane(server, run.id, lane.id);
  await deliveredWith(server, run.coordinatorAgentId, "passed its pipeline");
  await idle(server, run.coordinatorAgentId);
  expect(await notices(server, adviser.agentId)).toHaveLength(1);

  const later = await startLane(run, coordinator, "later", {
    wave: 2,
    dependsOn: [lane.id],
  });
  expect(later.state).toBe("waiting");
  const question = runs.askCoordinator(
    { agentId: worker.agentId, workspaceId: current.workspaceId as string },
    { question: "Which keys?" },
  );
  await deliveredWith(server, run.coordinatorAgentId, `question ${question.id}`);
  await idle(server, run.coordinatorAgentId);
  runs.answerLane(coordinator, { questionId: question.id, answer: "Keep them" });
  expect(await notices(server, adviser.agentId)).toEqual([
    `${prefix} reported ${run.coordinatorAgentId}`,
  ]);
});

it("sends one notice for a lane-model approval without a second turn-end report", async () => {
  const server = await start();
  const { projectId } = await project(server, "lane-model-notice");
  const { adviser, card, run } = await enrollRun(server, projectId, "Lane model");
  const prefix = `user: Delegated workspace ${run.workspaceId} · run ${run.id} · cards ${card.id} ·`;
  await deliveredWith(server, adviser.agentId, `${prefix} reported ${run.coordinatorAgentId}`);
  const coordinator = { agentId: run.coordinatorAgentId, workspaceId: run.workspaceId };
  await artifacts.write({ scope: "workspace", id: run.workspaceId }, "briefs/lane.md", "Build it");
  const workspace = await workspaceOf(server, run.workspaceId);
  const hold = join(workspace.path, ".fake-pi-hold-settle");
  writeFileSync(hold, "");
  await json(
    await server.request("POST", `/api/agents/${run.coordinatorAgentId}/prompt`, {
      message: "turns:1",
    }),
  );
  await until(async () => {
    const { agent } = await json<{ agent: { status: string } }>(
      await server.request("GET", `/api/agents/${run.coordinatorAgentId}`),
    );
    return agent.status === "busy";
  });

  const { lane } = await json<{ lane: { state: string } }>(
    await asAgent(server, coordinator.agentId, coordinator.workspaceId)("POST", "lanes", {
      name: "expensive",
      brief: "briefs/lane.md",
      wave: 1,
      model: "fake/strong",
    }),
    201,
  );
  expect(lane.state).toBe("approval");
  const approval = (await openApprovals(server)).find((item) => item.kind === "lane-model");
  if (!approval) throw new Error("Missing lane-model approval");
  await deliveredWith(server, adviser.agentId, `${prefix} approval ${approval.id}`);
  rmSync(hold);
  await idle(server, run.coordinatorAgentId);
  expect(await notices(server, adviser.agentId)).toEqual([
    `${prefix} reported ${run.coordinatorAgentId}`,
    `${prefix} approval ${approval.id}`,
  ]);
});

it("ignores manual runs and stops notices on cancellation", async () => {
  const server = await start();
  const { projectId } = await project(server, "manual-and-cancelled");
  const adviser = await planner(server, projectId);
  const manual = await createRun(server, projectId, "Manual");
  await json(
    await server.request("POST", `/api/agents/${manual.run.coordinatorAgentId}/prompt`, {
      message: "Routine coordination",
    }),
  );
  await idle(server, manual.run.coordinatorAgentId);
  expect(await notices(server, adviser.agentId)).toEqual([]);

  const { card, run } = await enrollRun(server, projectId, "Cancelled", adviser);
  const prefix = `user: Delegated workspace ${run.workspaceId} · run ${run.id} · cards ${card.id} ·`;
  await deliveredWith(server, adviser.agentId, `${prefix} reported ${run.coordinatorAgentId}`);
  await json(await server.request("POST", `/api/runs/${run.id}/cancel`));
  await until(async () => (await getRun(server, run.id)).state === "cancelled");
  await json(
    await server.request("POST", `/api/agents/${run.coordinatorAgentId}/prompt`, {
      message: "After cancellation",
    }),
  );
  await idle(server, run.coordinatorAgentId);
  expect(await notices(server, adviser.agentId)).toEqual([
    `${prefix} reported ${run.coordinatorAgentId}`,
  ]);
});
