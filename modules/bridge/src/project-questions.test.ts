import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentsKey } from "@pi-spore/mod-agents/server";
import type { TaskPrClaim } from "@pi-spore/mod-github-pr/server";
import { CardsKey } from "@pi-spore/mod-kanban/server";
import { PipelinesKey, TaskPrReviewsKey } from "@pi-spore/mod-pipelines/server";
import { RunsKey } from "@pi-spore/mod-runs/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import type { BridgeCaller, Exec, ExecOptions, ServerHost } from "@pi-spore/module-api";
import { exec } from "@pi-spore/server-core";
import type { TestServer } from "@pi-spore/server-core/testing";
import type {
  Approval,
  Card,
  ChatState,
  Inbox,
  PipelineRun,
  ProjectQuestionReceipt,
  PrStatus,
  TaskPrPage,
  TaskPrPreview,
  TaskPrProposalStatus,
  TaskPrRecord,
  TaskUpdate,
} from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openWorkbench } from "./mcp.js";
import {
  config,
  DONE,
  getRun,
  IMPLEMENT,
  LIMIT,
  REGRESSION,
  REVISE,
  said,
  scratch,
  scriptEnv,
  servers,
  setUp,
  start,
  startRun,
  TIERS,
  tearDown,
  untilEnded,
  untilState,
  userPipeline,
  withReview,
  workspace,
  writeTiers,
} from "./pipelines-testing.js";
import {
  createRun,
  deliveredWith,
  git,
  laneOf,
  laneWorker,
  newWorkerChat,
  passLane,
  stopped,
} from "./runs-testing.js";
import { asAgent, chat, json, until } from "./testing.js";
import { connect, piTools } from "./workbench-testing.js";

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

const launches = () => join(scratch, "launches");
const recorded = (options: Parameters<typeof start>[0] = {}) =>
  start({ ...options, env: { FAKE_PI_RECORD: launches() } });

function launchEnv(agentId: string): Record<string, string> {
  return (
    readFileSync(launches(), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).env)
      .findLast((env) => env.PI_SPORE_AGENT_ID === agentId) ?? {}
  );
}

function proofFor(agentId: string) {
  return launchEnv(agentId).PI_SPORE_EVIDENCE_KEY;
}

async function wake(server: TestServer, { agentId }: BridgeCaller) {
  await json(await server.request("POST", `/api/agents/${agentId}/prompt`, { message: "tools" }));
  const tools = () => said(server, agentId).find((line) => line.startsWith("assistant: tools:"));
  await until(() => !!tools() && servers[0]?.agents.manager().view(agentId).status === "idle");
  return tools();
}

function post(
  server: TestServer,
  { agentId, workspaceId, readOnly }: BridgeCaller,
  body: unknown,
  key: string,
  route = "project-questions",
  proof = proofFor(agentId),
) {
  const token = server.agentTokens.issue({ agentId, workspaceId, readOnly: !!readOnly });
  return server.request("POST", `/api/bridge/${route}`, body, {
    authorization: `Bearer ${token}`,
    ...(key && { "idempotency-key": key }),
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
  return { agentId: agent.id, workspaceId: workspace.id };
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

async function delegate(
  server: TestServer,
  origin: { projectId: string; workspaceId: string },
  adviser: BridgeCaller,
) {
  const { card } = await json<{ card: Card }>(
    await server.request("POST", "/api/kanban/cards", {
      title: "Private task",
      projectId: origin.projectId,
    }),
    201,
  );
  const { approval } = await json<{ approval: Approval }>(
    await asAgent(server, adviser.agentId, adviser.workspaceId)("POST", `cards/${card.id}/start`, {
      target: { kind: "new", isolation: "in-place" },
      reason: "Private reason",
    }),
    201,
  );
  await json(
    await server.request("POST", `/api/attention/approvals/${approval.id}/approve`, {
      subject: { cardId: card.id, target: { kind: "existing", workspaceId: origin.workspaceId } },
    }),
  );
  return card.id;
}

const notices = async (server: TestServer, id: string) =>
  (await chat(server, id)).filter((m) => m.startsWith("user: Delegated workspace "));

const queued = async (server: TestServer, agentId: string, text: string) => {
  await until(async () => {
    const [snapshot] = (await server.events.snapshot(`agent:${agentId}`)) as {
      chat: { queue: { followUp: string[] } };
    }[];
    return snapshot?.chat.queue.followUp.some((message) => message.includes(text)) ?? false;
  });
};

it("sends one report-only follow-up to a busy planner, excluding the turn already underway", async () => {
  const server = await start();
  const origin = await workspace(server, "reports");
  const adviser = await planner(server, origin.projectId, 201);
  const resume = await busy(server, origin.agentId);
  const release = await busy(server, adviser.agentId);
  const id = await delegate(server, origin, adviser);
  await resume(id);
  await release("reported");
  await deliveredWith(server, adviser.agentId, "reported");
  expect(await notices(server, adviser.agentId)).toEqual([
    `user: Delegated workspace ${origin.workspaceId} · cards ${id} · reported ${origin.agentId}`,
  ]);
});

it("tracks a second card approved during a busy ordinary follow-up", async () => {
  const server = await start();
  const origin = await workspace(server, "busy-follow-up");
  const adviser = await planner(server, origin.projectId, 201);
  const first = await delegate(server, origin, adviser);
  await deliveredWith(server, adviser.agentId, "reported");

  const resume = await busy(server, origin.agentId);
  const second = await delegate(server, origin, adviser);
  await resume(second);
  const grouped = `user: Delegated workspace ${origin.workspaceId} · cards ${first}, ${second} · reported ${origin.agentId}`;
  await deliveredWith(server, adviser.agentId, grouped);
  expect(await notices(server, adviser.agentId)).toEqual([
    `user: Delegated workspace ${origin.workspaceId} · cards ${first} · reported ${origin.agentId}`,
    grouped,
  ]);
});

it("preserves a card report before a queued Home continuation", async () => {
  const server = await start();
  const origin = await workspace(server, "mixed-follow-up");
  const adviser = await planner(server, origin.projectId, 201);
  const { question } = await json<{ question: { id: string } }>(
    await asAgent(server, origin.agentId, origin.workspaceId)("POST", "questions", {
      question: "Continue?",
    }),
    201,
  );
  const resume = await busy(server, origin.agentId);
  const card = await delegate(server, origin, adviser);
  await queued(server, origin.agentId, card);
  await json(
    await server.request("POST", `/api/attention/questions/${question.id}/answer`, {
      answer: "Yes",
    }),
  );
  await queued(server, origin.agentId, "Answer: Yes");
  await resume(card);

  const expected = `user: Delegated workspace ${origin.workspaceId} · cards ${card} · reported ${origin.agentId}`;
  await deliveredWith(server, adviser.agentId, expected);
  await until(() => servers[0]?.agents.manager().view(origin.agentId).status === "idle");
  expect(await notices(server, adviser.agentId)).toEqual([expected]);
  const events = (await server.events.eventsOf(`agent:${origin.agentId}`)) as {
    type: string;
    event?: { type: string };
  }[];
  expect(
    events.filter((event) => event.type === "pi" && event.event?.type === "agent_start"),
  ).toHaveLength(1);
  expect(
    events.filter((event) => event.type === "pi" && event.event?.type === "agent_settled"),
  ).toHaveLength(1);
});

it("groups delegated cards for one user-owned question and retires a Done link even after reopening", async () => {
  const server = await start();
  const origin = await workspace(server, "decisions");
  const adviser = await planner(server, origin.projectId, 201);
  const { card } = await json<{ card: Card }>(
    await asAgent(server, adviser.agentId, adviser.workspaceId)("POST", "cards", {
      title: "Manual",
    }),
    201,
  );
  await json(
    await server.request("POST", `/api/kanban/cards/${card.id}/start`, {
      workspaceId: origin.workspaceId,
    }),
    201,
  );
  await deliveredWith(server, origin.agentId, `card ${card.id}`);
  const first = await delegate(server, origin, adviser);
  await deliveredWith(server, adviser.agentId, "reported");
  const second = await delegate(server, origin, adviser);
  await until(async () => (await notices(server, adviser.agentId)).length === 2);
  await json(
    await server.request("POST", `/api/agents/${origin.agentId}/prompt`, {
      message: "ask:Private choice?",
    }),
  );
  await deliveredWith(server, adviser.agentId, "· question ");
  const decision = (await inbox(server)).items.find((item) => item.kind === "question");
  if (!decision) throw new Error("Missing Home question");
  expect(decision.question.state).toBe("open");
  const path = `/api/attention/questions/${decision.question.id}/answer`;
  expect(
    (
      await server.request(
        "POST",
        path,
        { answer: "Yes" },
        { authorization: `Bearer ${server.agentTokens.issue(adviser)}`, "x-pi-spore-token": "" },
      )
    ).status,
  ).toBe(401);
  for (const column of ["done", "ready"])
    await json(await server.request("POST", `/api/kanban/cards/${first}/move`, { column }));
  const idle = () => servers[0]?.agents.manager().view(origin.agentId).status === "idle";
  await until(idle);
  await json(
    await server.request("POST", `/api/agents/${origin.agentId}/prompt`, {
      message: "Report other findings",
    }),
  );
  await deliveredWith(server, adviser.agentId, `cards ${second} · reported`);
  await json(await server.request("POST", path, { answer: "Yes" }));
  await deliveredWith(
    server,
    origin.agentId,
    `request_human_input, question ${decision.question.id}`,
  );
  await until(idle);
  const third = await delegate(server, origin, adviser);
  await deliveredWith(server, adviser.agentId, `cards ${second}, ${third} · reported`);
  const messages = await notices(server, adviser.agentId);
  expect(messages.slice(2)).toEqual([
    `user: Delegated workspace ${origin.workspaceId} · cards ${first}, ${second} · question ${decision.question.id}`,
    `user: Delegated workspace ${origin.workspaceId} · cards ${second} · reported ${origin.agentId}`,
    `user: Delegated workspace ${origin.workspaceId} · cards ${second}, ${third} · reported ${origin.agentId}`,
  ]);
});

it("skips a missing planner, keeps advice quiet and reports a crash after a Home question", async () => {
  const server = await recorded();
  const origin = await workspace(server, "replacement");
  const old = await planner(server, origin.projectId, 201);
  const card = await delegate(server, origin, old);
  await deliveredWith(server, old.agentId, "reported");
  await stopped(server, old.agentId);
  await json(await server.request("POST", `/api/agents/${old.agentId}/close`));
  const crash = async () => {
    await server.request("POST", `/api/agents/${origin.agentId}/prompt`, { message: "crash" });
    await until(() => servers[0]?.agents.manager().view(origin.agentId).status === "failed");
  };
  await crash();
  const current = await planner(server, origin.projectId, 201);
  const resume = await busy(server, origin.agentId);
  const { requestId } = await json<ProjectQuestionReceipt>(
    await post(server, origin, ask, "ask"),
    201,
  );
  await deliveredWith(server, current.agentId, requestId);
  await json(await post(server, current, { requestId, ...choice }, "answer", "project-answers"));
  await resume(requestId);
  await deliveredWith(server, origin.agentId, `assistant: echo: [Project Agent]`);
  await until(() => servers[0]?.agents.manager().view(origin.agentId).status === "idle");
  await busy(server, origin.agentId);
  const { question } = await json<{ question: { id: string } }>(
    await asAgent(server, origin.agentId, origin.workspaceId)("POST", "questions", {
      question: "Continue?",
    }),
    201,
  );
  await deliveredWith(server, current.agentId, `· question ${question.id}`);
  await crash();
  await deliveredWith(server, current.agentId, "· failed");
  const prefix = `user: Delegated workspace ${origin.workspaceId} · cards ${card} ·`;
  expect(await notices(server, current.agentId)).toEqual([
    `${prefix} question ${question.id}`,
    `${prefix} failed ${origin.agentId}`,
  ]);
});

it("delivers review findings to the orchestrator without waking the Project Agent", async () => {
  const server = await start({ env: scriptEnv({ worker: [DONE], reviewer: [REVISE] }) });
  const origin = await workspace(server, "revision");
  const adviser = await planner(server, origin.projectId, 201);
  const card = await delegate(server, origin, adviser);
  await deliveredWith(server, adviser.agentId, "reported");
  userPipeline(server.paths.root, "p", withReview());
  const { run } = await json<{ run: PipelineRun }>(await startRun(server, origin.workspaceId), 201);
  await untilState(server, run.id, "changes_requested");
  await deliveredWith(server, origin.agentId, "Missing null check (a.txt:2)");
  await until(() => servers[0]?.agents.manager().view(origin.agentId).status === "idle");
  const next = await delegate(server, origin, adviser);
  await deliveredWith(server, adviser.agentId, `cards ${card}, ${next} · reported`);
  expect(await notices(server, adviser.agentId)).toHaveLength(2);
});

it("deduplicates a pipeline block across restart and re-arms after recovery", async () => {
  const home = join(scratch, "home");
  const env = scriptEnv({ worker: [{ error: LIMIT }, { error: LIMIT }, DONE] });
  let server = await start({ home, env });
  const origin = await workspace(server, "blocks");
  const adviser = await planner(server, origin.projectId, 201);
  const card = await delegate(server, origin, adviser);
  await deliveredWith(server, adviser.agentId, "reported");
  userPipeline(home, "p", IMPLEMENT);
  const hold = join(origin.folder, ".fake-pi-hold-turn");
  writeFileSync(hold, "");
  const { run } = await json<{ run: PipelineRun }>(await startRun(server, origin.workspaceId), 201);
  const late = await delegate(server, origin, adviser);
  rmSync(hold);
  const blocked = `user: Delegated workspace ${origin.workspaceId} · cards ${card} · pipeline-blocked ${run.id}`;
  await deliveredWith(server, adviser.agentId, `pipeline-blocked ${run.id}`);
  await deliveredWith(server, origin.agentId, "is blocked");
  server.services.jobs.stop();
  await servers.pop()?.agents.manager().stopAll();
  server.close();
  server = await start({ home, env, firstId: 1000 });
  const retry = () =>
    server.request("POST", `/api/pipelines/runs/${run.id}/retry`).then((r) => json(r));
  await retry();
  await until(async () => {
    const again = await getRun(server, run.id);
    return again.turns[0]?.attempts === 2 && !!again.blocked;
  });
  await retry();
  await untilState(server, run.id, "passed");
  await deliveredWith(server, origin.agentId, "ended passed");
  await until(() => servers[0]?.agents.manager().view(origin.agentId).status === "idle");
  const next = await delegate(server, origin, adviser);
  const report = `user: Delegated workspace ${origin.workspaceId} · cards ${card}, ${late}, ${next} · reported ${origin.agentId}`;
  await deliveredWith(server, adviser.agentId, report);
  const messages = await notices(server, adviser.agentId);
  expect(messages.slice(1)).toEqual([blocked, blocked, report]);
});

const plan = {
  summary: "**Outcome**\n\n- Cache the keys. Run default with independent review and all gates.",
  action: "implement the cache slice",
  artifacts: [{ scope: "workspace", path: "cache.md", label: "Plan" }],
};

const writePlan = (server: TestServer, origin: BridgeCaller, content = plan.summary) =>
  asAgent(server, origin.agentId, origin.workspaceId)("POST", "artifacts", {
    scope: "workspace",
    path: "cache.md",
    content,
  }).then((r) => json(r));

const polls = new Set<() => Promise<void>>();
const timer = (run: () => Promise<void>, ms: number) => {
  if (ms < 300_000 - 1000) polls.add(run);
  return () => {
    polls.delete(run);
  };
};

function fakePublication(manual = false) {
  polls.clear();
  const remote = join(scratch, "bare");
  const repository = "example/game";
  const url = `https://github.com/${repository}`;
  const writes: string[] = [];
  let pr: Record<string, unknown> | undefined;
  const gh = {
    remote,
    writes,
    mismatch: false,
    conditional: false,
    changed: {} as Record<string, unknown>,
    reopened: false,
    calculating: false,
    unresolved: false,
    checks: "SUCCESS",
    requested: false,
    merge: async () => {},
    discoveries: 0,
    views: 0,
    beforePush: () => {},
    lookup: async () => {},
    afterPush: async () => {},
    seed(line: string, title: string, body: string, base: string): string {
      const prUrl = `${url}/pull/7`;
      pr = {
        number: 7,
        url: prUrl,
        title,
        body,
        state: "OPEN",
        isDraft: false,
        isCrossRepository: false,
        headRefName: line,
        baseRefName: base,
        headRefOid: git(remote, "rev-parse", line),
        baseRefOid: git(remote, "rev-parse", base),
        reviewDecision: "",
        mergeable: "MERGEABLE",
        statusCheckRollup: [],
      };
      return prUrl;
    },
    exec: (async (command: string, args: string[], options: ExecOptions) => {
      const ok = (value: unknown) => ({ code: 0, stderr: "", stdout: JSON.stringify(value) });
      if (command === "git") {
        if (args.includes("ls-remote")) await gh.lookup();
        if (args.includes("push")) gh.beforePush();
        const result = await exec(
          command,
          args.map((arg) => (arg === url ? remote : arg)),
          options,
        );
        if (args.includes("get-url") && result.stdout === `${remote}\n`)
          return { ...result, stdout: `${url}\n` };
        if (args.includes("push")) {
          writes.push(`push ${args.at(-1)}`);
          if (pr) pr.headRefOid = git(remote, "rev-parse", String(pr.headRefName));
          await gh.afterPush();
        }
        return result;
      }
      if (!args[0]?.endsWith("fake-gh.mjs")) return exec(command, args, options);
      const flag = (name: string) =>
        args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
      if (args[2] === "repo" && args[4] === `github.com/${repository}`)
        return ok({ nameWithOwner: repository, url });
      if (args[3] === "view" && !flag("repo")) {
        if (pr && (args[4] === pr.headRefName || (manual && args[4] === String(pr.number)))) {
          gh.discoveries++;
          return ok(pr);
        }
        return { code: 1, stdout: "", stderr: "no pull requests found" };
      }
      if (args[3] === "graphql" && pr) {
        return ok({
          data: {
            repository: {
              pullRequest: {
                ...pr,
                autoMergeRequest: null,
                mergeStateStatus: gh.calculating
                  ? "UNKNOWN"
                  : gh.requested
                    ? "BLOCKED"
                    : gh.checks === "PENDING"
                      ? "UNSTABLE"
                      : "CLEAN",
                timelineItems: { totalCount: gh.reopened ? 2 : 0 },
                reviewThreads: {
                  nodes: [{ isResolved: !gh.unresolved }],
                  pageInfo: { hasNextPage: false },
                },
                commits: {
                  nodes: [
                    {
                      commit: {
                        oid: pr.headRefOid,
                        statusCheckRollup: { contexts: { totalCount: 1 } },
                      },
                    },
                  ],
                },
              },
            },
          },
        });
      }
      if (
        !(manual && args[3] === "create" && !flag("repo")) &&
        flag("repo") !== `github.com/${repository}`
      )
        throw new Error("Expected pinned repository");
      if (args[3] === "list") return ok(pr ? [pr] : []);
      if (args[3] === "create") {
        writes.push(`create ${flag("title")} ${flag("body")}`);
        const created: string = gh.seed(
          flag("head") as string,
          flag("title") as string,
          flag("body") as string,
          flag("base") as string,
        );
        return { ...ok(null), stdout: `${created}\n` };
      }
      if (args[3] === "view") {
        gh.views++;
        return ok(
          gh.mismatch
            ? { ...pr, baseRefOid: "a".repeat(40) }
            : {
                ...pr,
                ...gh.changed,
                reviewDecision: gh.requested ? "REVIEW_REQUIRED" : "",
                statusCheckRollup: [
                  { __typename: "StatusContext", context: "CI", state: gh.checks },
                ],
              },
        );
      }
      if (args[3] === "merge" && pr) {
        writes.push(args.slice(2).join(" "));
        await gh.merge();
        pr.state = "MERGED";
        return ok(null);
      }
      throw new Error("Unexpected gh call");
    }) as Exec,
  };
  return gh;
}

it("keeps Ask first after a forged or stale task choice and never starts companions by suggestion", async () => {
  const gh = fakePublication();
  const server = await recorded({ exec: gh.exec });
  const { projectId, folder } = await workspace(server, "manual", { git: true });
  git(folder, "init", "--bare", "-q", gh.remote);
  git(folder, "remote", "add", "origin", gh.remote);
  git(folder, "push", "-q", "origin", "main");
  const agent = await planner(server, projectId, 201);
  await wake(server, agent);
  const add = async (title: string) =>
    (
      await json<{ card: Card }>(
        await server.request("POST", "/api/kanban/cards", { projectId, title }),
        201,
      )
    ).card;
  const main = await add("Main");
  const other = await add("Other");
  const route = `cards/${main.id}/start`;
  const target = { kind: "run" };
  const input = {
    target,
    reason: "Next",
    suggestion: "open-and-merge",
    description: "Both cards",
    companionIds: [other.id],
  };
  await json(await post(server, agent, input, "helper", route, "wrong"), 403);
  await json(
    await post(server, agent, { ...input, prChoice: { level: "open" } }, "forged", route),
    400,
  );
  const { approval } = await json<{ approval: Approval }>(
    await post(server, agent, input, "main", route),
    201,
  );
  const path = `/api/attention/approvals/${approval.id}/approve`;
  await json(
    await server.request("POST", `/api/kanban/starts/${approval.id}/task-pr`, target),
    409,
  );
  git(folder, "push", "-q", "origin", "feature");
  const { version } = await json<TaskPrPreview>(
    await server.request("POST", `/api/kanban/starts/${approval.id}/task-pr`, target),
  );
  const elevate = (next: object, stamp = version) =>
    server.request("POST", path, {
      subject: {
        ...(approval.subject as object),
        target: next,
        prChoice: { level: "open", version: stamp },
      },
    });
  await json(await elevate(target, "0".repeat(64)), 409);
  await json(await elevate({ ...target, base: "main" }), 409);
  await json(await server.request("PATCH", `/api/kanban/cards/${other.id}`, { body: "Changed" }));
  await json(await elevate(target), 409);
  await json(await server.request("POST", path, {}));
  const get = async (id: string) =>
    (await json<{ card: Card }>(await server.request("GET", `/api/kanban/cards/${id}`))).card
      .workspaceId;
  const id = await get(main.id);
  expect(id).toBeTruthy();
  expect(await get(other.id)).toBeUndefined();
  expect(
    await json(await server.request("POST", `/api/kanban/workspaces/${id}/task-pr/status`, {})),
  ).toMatchObject({ status: null });
  expect(gh.writes).toEqual([]);
});

async function taskReviewFixture(
  mode: "ordinary" | "integration" | "light" = "ordinary",
  receiver: boolean | ReturnType<typeof fakePublication> = true,
  options: {
    home?: boolean;
    direct?: boolean;
    initialAnswer?: "yes" | "no" | "feedback";
    reviewFinding?: "minor" | "blocking";
    native?: "worker" | "reviewer" | "codex";
    brief?: string;
  } = {},
) {
  const integrated = mode === "integration";
  const gh = typeof receiver === "boolean" ? fakePublication() : receiver;
  const claims: TaskPrClaim[] = [];
  const home = join(scratch, "task-home");
  let host!: ServerHost;
  let postedHead: string | undefined;
  let baseOid: string;
  const approval = { summary: "Inspected", verdict: "approve" };
  const reviews = Array(4).fill(approval);
  if (options.reviewFinding)
    reviews[1] = {
      ...approval,
      findings: [{ severity: options.reviewFinding, title: "Check cache expiry" }],
    };
  const server = await start({
    home,
    exec: gh.exec,
    ...(options.native === "codex" && {
      codexCommand: {
        command: process.execPath,
        args: [
          fileURLToPath(new URL("../../agents/test-fixtures/fake-codex.mjs", import.meta.url)),
          "task",
          scratch,
        ],
      },
    }),
    ...(options.native &&
      options.native !== "codex" && {
        reviewCommand: {
          command: process.execPath,
          args: [
            fileURLToPath(new URL("../test-fixtures/fake-agy.mjs", import.meta.url)),
            `task-${options.native}`,
            scratch,
          ],
        },
      }),
    ...(typeof receiver !== "boolean"
      ? { timer }
      : receiver
        ? {
            receiveTaskPr: (claim: TaskPrClaim) => {
              claims.push(claim);
              return true as const;
            },
          }
        : { receiveTaskPr: false as const }),
    env: {
      ...scriptEnv({
        worker: integrated ? ["hang", "hang"] : [mode === "light" ? REGRESSION : DONE],
        reviewer: reviews,
        "adversarial-reviewer": Array(4).fill(approval),
      }),
      FAKE_PI_RECORD: launches(),
    },
    extraModules: [
      {
        id: "task-probe",
        core: false,
        requires: ["agents", "kanban", "pipelines", "workspaces", "runs"],
        setup(value) {
          host = value;
        },
      },
    ],
    roleDefaults: async (role) =>
      role.endsWith("reviewer") ? { provider: "fake", modelId: "strong" } : {},
    ...(typeof receiver === "boolean" && {
      taskPrRemote: async ({ line, snapshot }, baseAncestor) => ({
        ...snapshot.destination,
        line,
        baseAncestor,
        baseOid,
        ...(postedHead
          ? { kind: "update" as const, postedHead, number: 7 }
          : { kind: "open" as const }),
      }),
    }),
  });
  writeTiers(server.paths.root, { ...TIERS, "fake/fake-1": "medium" });
  const { projectId, folder } = await workspace(server, "task", {
    git: true,
    config: config({ check: "pass", test: "pass" }),
  });
  baseOid = git(folder, "rev-parse", "main");
  git(folder, "init", "--bare", "-q", gh.remote);
  git(folder, "remote", "add", "origin", gh.remote);
  git(folder, "push", "-q", "origin", "main");
  const adviser = await planner(server, projectId, 201);
  const { card } = await json<{ card: Card }>(
    await server.request("POST", "/api/kanban/cards", { projectId, title: "Cache" }),
    201,
  );
  const cards = host.use(CardsKey);
  const companion = integrated
    ? (
        await json<{ card: Card }>(
          await server.request("POST", "/api/kanban/cards", {
            projectId,
            title: "Lookup",
            body: "Handle misses",
          }),
          201,
        )
      ).card
    : undefined;
  await wake(server, adviser);
  const target = integrated
    ? ({ kind: "run", base: "main" } as const)
    : ({ kind: "new", isolation: "new", base: "main" } as const);
  const { approval: ask } = await json<{ approval: Approval }>(
    await post(
      server,
      adviser,
      {
        target,
        reason: "Next",
        description: "Add caching",
        ...(companion && { companionIds: [companion.id], suggestion: "open" }),
      },
      "start",
      `cards/${card.id}/start`,
    ),
    201,
  );
  const { snapshot, version } = await json<TaskPrPreview>(
    await server.request("POST", `/api/kanban/starts/${ask.id}/task-pr`, target),
  );
  expect(snapshot).toMatchObject({
    destination: { initialOid: baseOid, repository: "example/game" },
    companions: companion ? [{ id: companion.id, body: companion.body }] : [],
  });
  const level = integrated || gh.conditional ? "open-and-merge" : "open";
  await json(
    await server.request("POST", `/api/attention/approvals/${ask.id}/approve`, {
      subject: { ...(ask.subject as object), prChoice: { version, level } },
    }),
  );
  if (companion) expect(cards.get(companion.id).workspaceId).toBeUndefined();
  const workspaceId = cards.get(card.id).workspaceId as string;
  // Simulate a pre-upgrade grant row without directStart so existing plan-confirmation tests exercise legacy compatibility.
  const grantRow = server.store.get<{ binding: string }>(
    "SELECT binding FROM kanban_pr_grants WHERE workspace_id = ?",
    workspaceId,
  );
  if (grantRow && !options.direct) {
    const { directStart: _drop, ...legacy } = JSON.parse(grantRow.binding) as Record<
      string,
      unknown
    >;
    server.store.run(
      "UPDATE kanban_pr_grants SET binding = ? WHERE workspace_id = ?",
      JSON.stringify(legacy),
      workspaceId,
    );
  }
  const { path } = host.use(WorkspacesKey).get(workspaceId);
  const origin = { workspaceId, agentId: (await host.use(AgentsKey).activeWorker(workspaceId)).id };
  await deliveredWith(server, origin.agentId, card.id);
  await until(() => servers[0]?.agents.manager().view(origin.agentId).status === "idle");
  await writePlan(server, origin);
  const call = asAgent(server, origin.agentId, workspaceId);
  await json(
    await call("POST", "artifacts", {
      scope: "workspace",
      path: "brief.md",
      content: options.brief ?? "Review cache",
    }),
  );
  const run = host.use(RunsKey).runOf(workspaceId);
  const work = { name: "Cache", pipeline: mode === "light" ? "light" : "default" };
  const final = { name: "Final", pipeline: "default" };
  const taskRuns = [
    {
      ...work,
      kind: run ? "lane" : "work",
      brief: "brief.md",
      ...(companion && { cardId: companion.id }),
    },
    { ...final, kind: "review", brief: "brief.md" },
  ];
  const input = {
    cardId: card.id,
    plan: {
      ...plan,
      taskRuns,
      artifacts: [...plan.artifacts, { scope: "workspace", path: "brief.md" }],
    },
  };
  const submitHome = async (body: object, key: string) =>
    json<{ requestId: string; homeQuestionId: string }>(
      await post(server, origin, { ...body, homeOnly: true }, key),
      201,
    );
  const answerHome = (homeQuestionId: string, answer: unknown) =>
    server
      .request("POST", `/api/attention/questions/${homeQuestionId}/answer`, answer)
      .then((response) => json(response));
  const writeArtifact = (path: string, content: string) =>
    call("POST", "artifacts", { scope: "workspace", path, content }).then((response) =>
      json(response),
    );
  const replacement = async (path: string, brief: string, pipeline: string) => {
    await writeArtifact(path, `Replacement plan ${path}`);
    await writeArtifact(brief, `Replacement brief ${brief}`);
    return {
      cardId: input.cardId,
      plan: {
        ...plan,
        summary: `Replacement plan ${path}`,
        action: "implement the replacement",
        artifacts: [
          { scope: "workspace", path },
          { scope: "workspace", path: brief },
        ],
        taskRuns: input.plan.taskRuns.map((run) => ({ ...run, pipeline, brief })),
      },
    };
  };
  let endPlanner!: (requestId: string) => Promise<void>;
  if (options.direct) {
    endPlanner = await busy(server, adviser.agentId);
  } else if (run || options.home) {
    const initial = await submitHome(input, "home");
    const answer =
      options.initialAnswer === "feedback"
        ? { answer: "No" }
        : { answers: [{ type: "confirm", yes: options.initialAnswer !== "no" }] };
    await answerHome(initial.homeQuestionId, answer);
  } else {
    await until(() => servers[0]?.agents.manager().view(adviser.agentId).status === "idle");
    endPlanner = await busy(server, adviser.agentId);
    const { requestId } = await json<ProjectQuestionReceipt>(
      await post(server, origin, input, "plan"),
      201,
    );
    await queued(server, adviser.agentId, requestId);
    await json(
      await post(server, adviser, { requestId, kind: "confirm-plan" }, "yes", "project-answers"),
    );
  }
  const launch = async (review: boolean, status = 201, brief = "brief.md", pipeline?: string) => {
    const workRun = pipeline ? { ...work, pipeline } : work;
    const finalRun = pipeline ? { ...final, pipeline } : final;
    const body = {
      brief,
      ...(review
        ? { ...finalRun, taskReview: { tests: [] } }
        : { ...workRun, bugFix: mode === "light" }),
    };
    const result = await json<{ run: PipelineRun }>(
      await post(server, origin, body, host.newId(), "pipelines"),
      status,
    );
    if (status === 201) {
      const finished = await untilEnded(server, result.run.id);
      expect(finished, finished.message).toMatchObject({ state: "passed" });
      return finished;
    }
  };
  const edit = (dir: string, text: string) => {
    writeFileSync(join(dir, "a.txt"), text);
    git(dir, "commit", "-qam", text);
    return git(dir, "rev-parse", "HEAD");
  };
  const integrate = async (
    name: string,
    brief = "brief.md",
    pipeline = work.pipeline,
    fix?: string,
  ) => {
    if (!run) throw new Error("Expected run");
    const runs = host.use(RunsKey);
    const lane = await runs.startLane(origin, {
      name,
      pipeline,
      brief,
      wave: 1,
      ...(companion && name === work.name && { cardId: companion.id }),
    });
    await launch(true, 409, brief, pipeline);
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const started = await laneOf(server, run.id, lane.id);
    const worker = await laneWorker(server, started);
    await until(() => said(server, worker.agentId).some((m) => m.startsWith("assistant:")));
    edit(host.use(WorkspacesKey).get(started.workspaceId as string).path, name);
    await passLane(server, run.id, lane.id);
    if (fix) {
      await runs.reviseLane(origin, { laneId: lane.id, brief: fix });
      await passLane(server, run.id, lane.id);
    }
    await runs.mergeLane(origin, { laneId: lane.id });
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "merged");
  };
  const propose = async (body = "Full proposal") => {
    if (run) {
      await until(() => servers[0]?.agents.manager().view(adviser.agentId).status === "idle");
      endPlanner = await busy(server, adviser.agentId);
    }
    const { approval } = await json<{ approval: Approval }>(
      await call("POST", run ? "coordinator/pr" : "workspace/pr", { title: "Cache keys", body }),
      201,
    );
    if (!approval.taskPr) throw new Error("Expected a task PR status");
    const { approvalId, version, state } = approval.taskPr;
    if (state === "pending")
      await queued(server, adviser.agentId, `Task PR proposal ${approvalId}`);
    const ref = { approvalId, version };
    const read = (offset: number) => post(server, adviser, { ...ref, offset }, "", "task-pr/read");
    return {
      ref,
      subject: approval.subject,
      state,
      read,
      end: () => endPlanner(approvalId),
      async inspect() {
        let offset: number | undefined = 0;
        let text = "";
        while (offset !== undefined) {
          const page: TaskPrPage = await json(await read(offset));
          text += page.text;
          offset = page.nextOffset;
        }
        return text;
      },
      decide: (decision = "open", key = "answer") =>
        post(
          server,
          adviser,
          { ...ref, decision, reason: "Matches plan", callId: key },
          "",
          "task-pr/decide",
        ),
    };
  };
  return {
    server,
    adviser,
    integrate,
    claims,
    propose,
    home,
    origin,
    run,
    work,
    input,
    submitHome,
    answerHome,
    writeArtifact,
    replacement,
    host,
    path,
    launch,
    edit,
    evidence: (digest?: string) => host.use(TaskPrReviewsKey).taskPrEvidence(workspaceId, digest),
    postHead: async (oid: string) => {
      postedHead = oid;
      await launch(true, 409);
      const amendment = {
        ...input,
        homeOnly: true,
        plan: {
          ...input.plan,
          action: "Review an update",
          taskRuns: [
            ...(run ? [{ ...work, name: "Later", kind: "lane", brief: "brief.md" }] : []),
            { ...final, kind: "update", brief: "brief.md" },
          ],
        },
      };
      const receipt = await json<{ homeQuestionId: string }>(
        await post(server, origin, amendment, "amend"),
        201,
      );
      await json(
        await server.request("POST", `/api/attention/questions/${receipt.homeQuestionId}/answer`, {
          answers: [{ type: "confirm", yes: true }],
        }),
      );
    },
    advanceClean: () => {
      writeFileSync(join(folder, "other.txt"), `${baseOid}\n`);
      git(folder, "add", "other.txt");
      git(folder, "commit", "-qm", "Merge unrelated work");
      baseOid = git(folder, "rev-parse", "HEAD");
      git(folder, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
      return baseOid;
    },
    advance: () => {
      baseOid = edit(folder, "upstream");
      if (typeof receiver !== "boolean")
        git(folder, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
    },
  };
}

it.each(["worker", "reviewer", "codex"] as const)(
  "certifies distinct native Task PR sessions from the %s stage",
  { timeout: 30000 },
  async (native) => {
    const { server, origin, path, home, evidence, propose } = await taskReviewFixture(
      "ordinary",
      true,
      { direct: true, native, brief: "Build the thing" },
    );
    git(path, "config", "user.name", "t");
    git(path, "config", "user.email", "t@t");
    writeFileSync(join(path, "AGENTS.md"), "Review the boundary\nRequired reading: none");
    writeFileSync(join(path, "a.txt"), "bad change\n");
    git(path, "add", ".");
    git(path, "commit", "-qm", "scope");
    const settings =
      native === "codex"
        ? 'runtime = "codex"\nmodel = "codex/gpt-5.4"\neffort = "high"'
        : 'runtime = "antigravity"\nmodel = "antigravity/gemini-helium"\neffort = "low"';
    const stages =
      withReview(settings) +
      '\n[[stage]]\nname = "gates"\ngates = ["check", "test"]\nwith_previous = true\n';
    userPipeline(
      home,
      "p",
      native === "worker"
        ? stages.replace('tier = "route"', `${settings}\nfile = "a.txt"`)
        : stages,
    );
    const { run } = await json<{ run: PipelineRun }>(
      await post(
        server,
        origin,
        { name: "Cache", pipeline: "p", brief: "brief.md" },
        "native-work",
        "pipelines",
      ),
      201,
    );
    await until(async () => {
      const pass = await getRun(server, run.id);
      return !!pass.blocked || pass.state !== "running";
    }, 20000);
    const pass = await getRun(server, run.id);
    const context = JSON.stringify({
      blocked: pass.blocked,
      reports: pass.turns.map((t) => t.report?.summary),
    });
    expect(pass.state, context).toBe("passed");
    const material = await evidence();
    expect(material?.headId, context).toBe(git(path, "rev-parse", "HEAD"));
    expect(material?.sessions).toHaveLength(3);
    expect(new Set(material?.sessions.map((s) => s.session)).size).toBe(3);
    const actual = material?.sessions.filter((s) =>
      s.models.includes(native === "codex" ? "codex/gpt-5.4" : "antigravity/gemini-helium"),
    );
    expect(actual).toHaveLength(native === "worker" ? 2 : 1);
    expect(actual?.every((s) => s.effort === (native === "codex" ? "high" : "low"))).toBe(true);
    writeFileSync(join(path, "more.txt"), "more work\n");
    git(path, "add", "more.txt");
    git(path, "commit", "-qm", "additional work");
    const { run: cumulative } = await json<{ run: PipelineRun }>(
      await post(
        server,
        origin,
        { name: "Final", pipeline: "p", brief: "brief.md", taskReview: { tests: [] } },
        "native-review",
        "pipelines",
      ),
      201,
    );
    expect((await untilEnded(server, cumulative.id)).state).toBe("passed");
    const final = await evidence();
    expect(final?.headId).toBe(git(path, "rev-parse", "HEAD"));
    expect(final?.pipeline.workerAgentId).toBeUndefined();
    expect(final?.sessions.at(-1)?.session).not.toBe(actual?.at(-1)?.session);
    expect(await evidence(final?.digest)).toBeDefined();
    expect((await propose()).state).toBe("pending");
    server.store.run(
      "UPDATE agents_agents SET resume_ref = 'antigravity:gemini-helium:low' WHERE id = ?",
      final?.pipeline.turns[0]?.agentId ?? "",
    );
    expect(await evidence(final?.digest)).toBeUndefined();
  },
);

it("reuses only the exact delegated cumulative review and compares updates to the posted tip", {
  timeout: 20000,
}, async () => {
  const { origin, path, server, launch, edit, evidence, postHead, advance } =
    await taskReviewFixture();
  const first = edit(path, "cache");
  const normal = await launch(false);
  const result = await evidence();
  expect(result).toMatchObject({
    headId: first,
    pipeline: { id: normal?.id },
    plans: [{ decision: { plannerId: expect.any(String) } }],
  });
  expect(result?.sessions).toHaveLength(4);
  expect((await launch(true))?.id).toBe(normal?.id);
  await launch(true, 409, "cache.md");
  advance();
  expect(await evidence()).toBeUndefined();
  expect((await launch(true))?.workerAgentId).toBeUndefined();
  expect(await evidence(result?.digest)).toBeUndefined();
  expect(await evidence()).toMatchObject({ headId: first });
  await postHead(first);
  const second = edit(path, "cache more");
  expect(await evidence()).toBeUndefined();
  await launch(true);
  const update = await evidence();
  expect(update).toMatchObject({ headId: second, remote: { kind: "update", postedHead: first } });
  expect(update?.plans).toHaveLength(2);
  expect(update?.comparison).toContain("-cache");
  await writePlan(server, origin, "different plan");
  expect(await evidence()).toBeUndefined();
  await launch(true, 409);
});

it("notifies the planner once when a coordinator sends a task plan directly to Home", async () => {
  const fixture = await taskReviewFixture("integration");
  const { server, host, origin, adviser, input, run, submitHome } = fixture;
  const deliver = vi.spyOn(host.use(AgentsKey), "deliver");
  const send = () => submitHome(input, "direct-plan");
  const receipt = await send();
  expect(await send()).toEqual(receipt);
  const id = receipt.homeQuestionId;
  expect(deliver.mock.calls.filter(([agent]) => agent === adviser.agentId)).toEqual([
    [
      adviser.agentId,
      `Delegated workspace ${origin.workspaceId} · run ${run?.id} · cards ${input.cardId} · question ${id}`,
    ],
  ]);
  await deliveredWith(server, adviser.agentId, id);
  expect(await json(await server.request("GET", `/api/attention/questions/${id}`))).toMatchObject({
    question: { state: "open" },
  });
});

it("keeps an approved cumulative review's minor findings in the task proposal", {
  timeout: 20000,
}, async () => {
  const { edit, path, launch, propose } = await taskReviewFixture("ordinary", true, {
    reviewFinding: "minor",
  });
  edit(path, "cache");
  await launch(false);
  edit(path, "cache expiry");
  await launch(true);
  const proposal = await propose();
  expect(await proposal.inspect()).toContain("Check cache expiry");
});

it("refuses cumulative approval with a blocking finding", { timeout: 20000 }, async () => {
  const fixture = await taskReviewFixture("ordinary", true, { reviewFinding: "blocking" });
  const { server, origin, edit, path, launch, evidence } = fixture;
  edit(path, "cache");
  await launch(false);
  edit(path, "cache expiry");
  const review = {
    name: "Final",
    pipeline: "default",
    brief: "brief.md",
    taskReview: { tests: [] },
  };
  const { run } = await json<{ run: PipelineRun }>(
    await post(server, origin, review, "review", "pipelines"),
    201,
  );
  expect((await untilEnded(server, run.id)).state).toBe("changes_requested");
  expect(await evidence()).toBeUndefined();
});

it("counts unchanged work once across amendments but rejects a different brief path", {
  timeout: 30000,
}, async () => {
  const { input, writeArtifact, submitHome, answerHome, edit, path, launch, evidence } =
    await taskReviewFixture();
  const amend = async (file: string, brief: string) => {
    await writeArtifact(file, "Amend the review plan");
    const receipt = await submitHome(
      {
        ...input,
        plan: {
          ...input.plan,
          artifacts: [file, brief].map((path) => ({ scope: "workspace", path })),
          taskRuns: [{ ...input.plan.taskRuns[0], brief }],
        },
      },
      file,
    );
    await answerHome(receipt.homeQuestionId, { answers: [{ type: "confirm", yes: true }] });
  };
  await amend("amendment.md", "brief.md");
  edit(path, "cache");
  await launch(false);
  await launch(true);
  const reviewed = await evidence();
  expect(reviewed?.plans).toHaveLength(2);
  expect(reviewed?.manifests[0]?.planId).toBe(reviewed?.plans[0]?.id);

  await writeArtifact("other.md", "Review cache");
  await amend("conflict.md", "other.md");
  await launch(true, 409);
});

it("binds only the approved replacement after a linked decline prefix", {
  timeout: 30000,
}, async () => {
  const fixture = await taskReviewFixture("ordinary", true, {
    home: true,
    initialAnswer: "no",
  });
  const { replacement, submitHome, answerHome } = fixture;
  const second = await replacement("second.md", "second-brief.md", "default");
  const secondReceipt = await submitHome(second, "second-decline");
  await answerHome(secondReceipt.homeQuestionId, {
    answers: [{ type: "confirm", yes: false }],
  });
  const nonTask = await json<{ homeQuestionId: string }>(
    await post(fixture.server, fixture.origin, { plan }, "non-task"),
    201,
  );
  await answerHome(nonTask.homeQuestionId, { answers: [{ type: "confirm", yes: true }] });
  const approved = await replacement("replacement.md", "replacement-brief.md", "light");
  const approvedReceipt = await submitHome(approved, "replacement-yes");
  await answerHome(approvedReceipt.homeQuestionId, {
    answers: [{ type: "confirm", yes: true }],
  });
  fixture.edit(fixture.path, "replacement");
  await fixture.launch(false, 201, "replacement-brief.md", "light");
  await fixture.launch(true, 201, "replacement-brief.md", "light");
  const evidence = await fixture.evidence();
  expect(evidence?.plans.map((plan) => plan.id)).toEqual([approvedReceipt.requestId]);
  expect(evidence?.plans[0]).not.toHaveProperty("previousRequestId");
  expect(evidence?.headId).toBe(git(fixture.path, "rev-parse", "HEAD"));
  await fixture.writeArtifact("replacement-brief.md", "changed replacement brief");
  expect(await fixture.evidence()).toBeUndefined();
  await fixture.launch(true, 409, "replacement-brief.md", "light");
});

it("binds a replacement lane through the same exact review path", {
  timeout: 30000,
}, async () => {
  const fixture = await taskReviewFixture("integration", true, { initialAnswer: "no" });
  const approved = await fixture.replacement("replacement.md", "replacement-brief.md", "light");
  const approvedReceipt = await fixture.submitHome(approved, "replacement-yes");
  await fixture.answerHome(approvedReceipt.homeQuestionId, {
    answers: [{ type: "confirm", yes: true }],
  });
  await fixture.integrate(fixture.work.name, "replacement-brief.md", "light");
  await fixture.launch(true, 201, "replacement-brief.md", "light");
  const evidence = await fixture.evidence();
  expect(evidence?.plans.map((plan) => plan.id)).toEqual([approvedReceipt.requestId]);
  expect(evidence?.headId).toBe(git(fixture.path, "rev-parse", "HEAD"));
});

it("does not treat free-text No as a marked decline", {
  timeout: 30000,
}, async () => {
  const fixture = await taskReviewFixture("ordinary", true, {
    home: true,
    initialAnswer: "feedback",
  });
  const approved = await fixture.replacement("replacement.md", "replacement-brief.md", "light");
  const receipt = await fixture.submitHome(approved, "replacement-yes");
  await fixture.answerHome(receipt.homeQuestionId, {
    answers: [{ type: "confirm", yes: true }],
  });
  await fixture.launch(false, 201, "replacement-brief.md", "light");
  expect(await fixture.evidence()).toBeUndefined();
  await fixture.launch(true, 409, "replacement-brief.md", "light");
});

it("never retroactively binds work started before a replacement Yes", {
  timeout: 30000,
}, async () => {
  const fixture = await taskReviewFixture("ordinary", true, {
    home: true,
    initialAnswer: "no",
  });
  const approved = await fixture.replacement("replacement.md", "replacement-brief.md", "light");
  fixture.edit(fixture.path, "replacement");
  await fixture.launch(false, 201, "replacement-brief.md", "light");
  expect(await fixture.evidence()).toBeUndefined();
  await fixture.launch(true, 409, "replacement-brief.md", "light");
  const receipt = await fixture.submitHome(approved, "replacement-yes");
  await fixture.answerHome(receipt.homeQuestionId, {
    answers: [{ type: "confirm", yes: true }],
  });
  expect(await fixture.evidence()).toBeUndefined();
  await fixture.launch(true, 409, "replacement-brief.md", "light");
});

it("keeps a later decline blocking approved work", {
  timeout: 30000,
}, async () => {
  const fixture = await ordinaryProposal();
  expect(await fixture.evidence()).toBeDefined();
  const receipt = await fixture.submitHome(fixture.input, "later-decline");
  await fixture.answerHome(receipt.homeQuestionId, {
    answers: [{ type: "confirm", yes: false }],
  });
  expect(await fixture.evidence()).toBeUndefined();
  await fixture.launch(true, 409);
});

it("does not certify a substituted work brief under an approved run name", {
  timeout: 20000,
}, async () => {
  const { path, edit, launch, evidence, propose } = await taskReviewFixture();
  edit(path, "cache");
  await launch(false, 201, "cache.md");
  expect(await evidence()).toBeUndefined();
  await launch(true, 409);
  expect((await propose()).state).toBe("manual");
});

it("keeps the plan binding after review invalidation when grant context changes", async () => {
  const { server, host, origin, path, launch, edit, work, writeArtifact } =
    await taskReviewFixture("light");
  edit(path, "cache");
  await writeArtifact("proofs/adds.md", "fails before, passes after");
  const partial = await launch(false);
  if (!partial) throw new Error("Expected a planned pass");
  host.use(PipelinesKey).invalidateReview(origin.workspaceId);
  const correct = (key: string) =>
    post(
      server,
      origin,
      { ...work, brief: "brief.md", previousRunId: partial.id },
      key,
      "pipelines",
    );
  server.store.run(
    "UPDATE kanban_pr_grants SET binding = json_set(binding, '$.level', 'open-and-merge') WHERE workspace_id = ?",
    origin.workspaceId,
  );
  await json(await correct("changed"), 409);
  server.store.run(
    "UPDATE kanban_pr_grants SET binding = json_set(binding, '$.directStart', json('true')) WHERE workspace_id = ?",
    origin.workspaceId,
  );
  await json(await correct("direct"), 409);
  server.store.run("DELETE FROM kanban_pr_grants WHERE workspace_id = ?", origin.workspaceId);
  await json(await correct("absent"), 409);
}, 20000);

it("refuses a passed subset of review stages and invalidates a fresh review on proof drift", {
  timeout: 20000,
}, async () => {
  const { server, origin, path, launch, edit, evidence, work, writeArtifact } =
    await taskReviewFixture("light");
  const write = (content: string) =>
    asAgent(server, origin.agentId, origin.workspaceId)("POST", "artifacts", {
      scope: "workspace",
      path: "proofs/adds.md",
      content,
    }).then((r) => json(r));
  edit(path, "cache");
  await write("fails before, passes after");
  const partial = await launch(false);
  expect(await evidence()).toBeUndefined();
  if (!partial) throw new Error("Expected a planned work pass");
  await writeArtifact("copy.md", partial.brief);
  await json(
    await post(
      server,
      origin,
      { ...work, brief: "copy.md", previousRunId: partial.id },
      "substitute",
      "pipelines",
    ),
    409,
  );
  await launch(true);
  const result = await evidence();
  expect(result?.proofs).toMatchObject([{ path: "proofs/adds.md" }]);
  await write("replaced");
  expect(await evidence()).toBeUndefined();
});

it("verifies a revised lane against its approved launch and includes both manifests", {
  timeout: 20000,
}, async () => {
  const fixture = await taskReviewFixture("integration");
  await fixture.writeArtifact("fix.md", "Correct the cache key");
  await fixture.integrate(fixture.work.name, "brief.md", "default", "fix.md");
  await fixture.launch(true);
  expect((await fixture.evidence())?.manifests.map((m) => m.pipelineId)).toEqual([
    "default",
    "default",
    "default",
  ]);
});

async function integratedTask(gh?: ReturnType<typeof fakePublication>) {
  const fixture = await taskReviewFixture("integration", gh);
  await fixture.integrate(fixture.work.name);
  expect(await fixture.evidence()).toBeUndefined();
  expect((await fixture.launch(true))?.workerAgentId).toBeUndefined();
  return fixture;
}

it("requires direct Home lane coverage and fresh review of the integrated commit", {
  timeout: 20000,
}, async () => {
  const { evidence, path, integrate, launch } = await integratedTask();
  expect(await evidence()).toMatchObject({
    headId: git(path, "rev-parse", "HEAD"),
    plans: [{ decision: { homeId: expect.any(String) } }],
  });
  await integrate("Unnamed");
  expect(await evidence()).toBeUndefined();
  await launch(true, 409);
});

async function onlyProposal(server: TestServer) {
  const items = (await inbox(server)).items.filter(
    (i) => i.kind === "approval" || i.kind === "question",
  );
  expect(items).toHaveLength(1);
  const item = items[0];
  if (item?.kind !== "approval" || !item.approval.taskPr) throw new Error("Expected task PR");
  return item.approval.taskPr;
}

it("delivers complete evidence with token declarations only to the authorized planner", async () => {
  const fx = await taskReviewFixture("ordinary", true, { direct: true });
  const source = "interface Client { token: string }";
  fx.edit(fx.path, source);
  await fx.launch(false);
  const { server, adviser, claims } = fx;
  const { ref, inspect, decide } = await fx.propose(`${"scope ".repeat(1500)}token: synthetic`);
  const attempt = (version: string, proof?: string) =>
    post(server, adviser, { ...ref, version, offset: 0 }, "", "task-pr/read", proof);
  expect(await json(await attempt(ref.version, "wrong"), 403)).toMatchObject({
    error: { code: "wrong_chat" },
  });
  expect(await json(await attempt("0".repeat(64)), 409)).toMatchObject({
    error: { code: "task_pr_stale" },
  });
  expect(claims).toHaveLength(0);
  const packet = await inspect();
  for (const part of ["token: synthetic", source, "Add caching", "Inspected", "succeeded"])
    expect(packet).toContain(part);
  await json(await decide());
  expect(claims).toHaveLength(1);
});

it("rejects a stale inspection if takeover wins during the first read", async () => {
  const { server, host, propose } = await ordinaryProposal();
  const { ref, read } = await propose();
  const reviews = host.use(TaskPrReviewsKey);
  const verify = reviews.taskPrEvidence;
  vi.spyOn(reviews, "taskPrEvidence").mockImplementationOnce(async (...args) => {
    const evidence = await verify(...args);
    await json(
      await server.request("POST", `/api/github-pr/proposals/${ref.approvalId}/takeover`, {
        version: ref.version,
      }),
    );
    return evidence;
  });
  expect(await json(await read(0), 409)).toMatchObject({ error: { code: "task_pr_stale" } });
  expect(await onlyProposal(server)).toMatchObject({
    ...ref,
    state: "manual",
    reason: "User took over.",
  });
});

it.each([false, true])(
  "accepts the original Home approval after takeover (merge: %s)",
  async (mergeWhenReady) => {
    const gh = fakePublication(true);
    const fx = await taskReviewFixture("ordinary", gh, { direct: true });
    fx.edit(fx.path, "cache");
    await fx.launch(false);
    const { ref, subject } = await fx.propose();
    await json(
      await fx.server.request("POST", `/api/github-pr/proposals/${ref.approvalId}/takeover`, {
        version: ref.version,
      }),
    );
    const approve = () =>
      fx.server.request("POST", `/api/attention/approvals/${ref.approvalId}/approve`, {
        subject: { ...(subject as object), mergeWhenReady },
      });
    const head = git(fx.path, "rev-parse", "HEAD");
    fx.edit(fx.path, "different");
    await json(await approve(), 409);
    expect(gh.writes).toEqual([]);
    git(fx.path, "reset", "--hard", head);
    await json(await approve());
    expect(gh.writes).toEqual([
      `push ${head}:refs/heads/${git(fx.path, "branch", "--show-current")}`,
      "create Cache keys Full proposal",
    ]);
  },
  20000,
);

async function ordinaryProposal(receiver: boolean | ReturnType<typeof fakePublication> = true) {
  const fixture = await taskReviewFixture("ordinary", receiver);
  fixture.edit(fixture.path, "cache");
  await fixture.launch(false);
  return fixture;
}

function plannerConnection(host: ServerHost, { agentId, workspaceId }: BridgeCaller) {
  const session = new AbortController();
  const wire = openWorkbench(host)(
    host.use(AgentsKey).get(agentId),
    host.use(WorkspacesKey).get(workspaceId),
    { env: launchEnv(agentId) },
    session.signal,
    () => !session.signal.aborted,
  );
  return { session, wire };
}

it.each(["remote failure", "base recovery"])(
  "leaves the pending task PR and queue intact on MCP revocation during %s",
  { timeout: 20000 },
  async (race) => {
    const gh = fakePublication();
    const { server, origin, host, adviser, advanceClean, propose } = await ordinaryProposal(gh);
    const proposal = await propose();
    await proposal.inspect();
    const before = await onlyProposal(server);
    const { session, wire } = plannerConnection(host, adviser);
    const client = await connect(wire);
    if (race === "remote failure") {
      gh.lookup = async () => {
        session.abort();
        throw new Error("Remote unavailable");
      };
    } else {
      advanceClean();
      const reviews = host.use(TaskPrReviewsKey);
      const verify = reviews.taskPrEvidence;
      vi.spyOn(reviews, "taskPrEvidence").mockImplementationOnce(async (...args) => {
        const result = await verify(...args);
        session.abort();
        return result;
      });
    }
    const result =
      race === "remote failure"
        ? client.call("read_task_pr", { ...proposal.ref, offset: 0 })
        : client.call("decide_task_pr", { ...proposal.ref, decision: "open", reason: "Inspected" });
    await expect(result).rejects.toThrow();
    expect(session.signal.aborted).toBe(true);
    expect(await onlyProposal(server)).toEqual(before);
    expect(await recoveryStatus(server, origin)).toBeUndefined();
    expect(host.use(PipelinesKey).runsOf(origin.workspaceId)).toHaveLength(1);
    expect(gh.writes).toEqual([]);
  },
);

it.each(["Pi", "MCP"])(
  "keeps a real delegated proposal with its assigned planner and within its open-only ceiling via %s",
  { timeout: 20000 },
  async (path) => {
    const { server, host, adviser, propose, claims } = await ordinaryProposal();
    const { ref } = await propose();
    const other = await workspace(server, "foreign");
    const outsider = await planner(server, other.projectId, 201);
    await wake(server, outsider);
    const tools = async (caller: BridgeCaller) =>
      path === "Pi"
        ? piTools(launchEnv(caller.agentId))
        : connect(plannerConnection(host, caller).wire);
    const wrong = await tools(outsider);
    const decision = { ...ref, decision: "open-and-merge", reason: "Reviewed" };
    for (const attempt of [
      () => wrong.call("read_task_pr", { ...ref, offset: 0 }),
      () => wrong.call("decide_task_pr", decision),
    ]) {
      if (path === "Pi") await expect(attempt()).rejects.toThrow(/wrong_chat/);
      else
        expect(await attempt()).toMatchObject({ isError: true, content: [{ text: "wrong_chat" }] });
    }
    expect(await onlyProposal(server)).toMatchObject({ ...ref, state: "pending" });
    const owner = await tools(adviser);
    let offset = 0;
    for (;;) {
      const page = await owner.call("read_task_pr", { ...ref, offset });
      const first = page.content[0];
      if (first?.type !== "text") throw new Error("Expected a task PR page");
      if (first.text.startsWith("Final page")) break;
      const next = Number(/^nextOffset: (\d+)/.exec(first.text)?.[1]);
      expect(next).toBeGreaterThan(offset);
      offset = next;
    }
    expect(JSON.stringify((await owner.call("decide_task_pr", decision)).content)).toContain(
      "manual",
    );
    expect(await onlyProposal(server)).toMatchObject({
      ...ref,
      state: "manual",
      reason: "Decision exceeds the user's choice.",
    });
    expect(claims).toEqual([]);
    await json(
      await server.request("POST", `/api/attention/approvals/${ref.approvalId}/decline`, {}),
    );
  },
);

async function publication(server: TestServer, id: string, state: string) {
  let receipt: Approval | undefined;
  await until(async () => {
    const { approval } = await json<{ approval: Approval }>(
      await server.request("GET", `/api/attention/approvals/${id}`),
    );
    receipt = approval;
    return receipt.taskPr?.state === state;
  }, 12000);
  return receipt;
}

it.each([false, true])(
  "publishes one pinned task revision and adopts only the verified PR (run: %s)",
  { timeout: 30000 },
  async (integrated) => {
    const gh = fakePublication();
    const { server, origin, path, propose, host, run } = integrated
      ? await integratedTask(gh)
      : await ordinaryProposal(gh);
    const { ref, inspect, decide } = await propose("--exact");
    const task = `/api/kanban/workspaces/${origin.workspaceId}/task-pr/status`;
    expect(await json(await server.request("POST", task, {}))).toMatchObject({
      reserved: true,
      activity: [{ event: "pending", reference: ref.version }],
    });
    await inspect();
    const head = git(path, "rev-parse", "HEAD");
    const line = git(path, "branch", "--show-current");
    const choice = integrated ? "open-and-merge" : "open";
    const api = `/api/github-pr/workspaces/${origin.workspaceId}`;
    const pushed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    gh.afterPush = async () => {
      pushed.resolve();
      await release.promise;
    };
    expect(await json(await decide(choice))).toMatchObject({ state: "claimed" });
    await pushed.promise;
    try {
      await json(await decide(choice));
      await json(
        await server.request("POST", `${api}/publish`, {
          title: "Different",
          body: "",
          base: "main",
          confirm: true,
        }),
        409,
      );
      await json(await server.request("POST", `${api}/push`, { confirm: true }), 409);
      await json(
        await server.request("POST", `/api/attention/approvals/${ref.approvalId}/approve`, {}),
        409,
      );
    } finally {
      release.resolve();
    }
    expect(await publication(server, ref.approvalId, "opened")).toMatchObject({
      state: "approved",
      taskPr: { decision: choice },
    });
    expect(await json(await server.request("GET", api))).toMatchObject({
      pr: { number: 7, headId: head, line },
      mergeWhenReady: false,
      task: { armed: integrated },
    });
    expect(await json(await server.request("POST", task, {}))).toMatchObject({
      status: { grant: { level: choice } },
      activity: expect.arrayContaining([
        expect.objectContaining({ event: "opened", actor: "server" }),
      ]),
    });
    if (run) expect(host.use(RunsKey).runOf(origin.workspaceId)?.state).toBe("finished");
    expect(gh.writes).toEqual([`push ${head}:refs/heads/${line}`, "create Cache keys --exact"]);
    if (integrated) {
      gh.checks = "PENDING";
      expect(await pollTask(server, origin)).toMatchObject({
        task: { armed: true },
        pr: { checks: [{ state: "pending" }] },
      });
      expect(gh.writes).toHaveLength(2);
      gh.checks = "SUCCESS";
      gh.requested = true;
      expect(await pollTask(server, origin)).toMatchObject({
        task: { armed: true },
        pr: { review: "review_required" },
      });
      gh.requested = false;
      const entered = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      gh.merge = async () => {
        entered.resolve();
        await finish.promise;
      };
      const polling = pollTask(server, origin);
      await Promise.race([
        entered.promise,
        polling.then((s) => {
          throw new Error(JSON.stringify(s.task));
        }),
      ]);
      try {
        await json(
          await server.request("POST", `${api}/merge`, { confirm: true, headId: head }),
          409,
        );
      } finally {
        finish.resolve();
      }
      expect(await polling).toMatchObject({ task: { armed: false }, pr: { state: "merged" } });
      expect(gh.writes.slice(2)).toEqual([
        `pr merge 7 --merge --match-head-commit ${head} --repo=github.com/example/game`,
      ]);
    } else {
      await pollTask(server, origin);
      expect(gh.writes).toHaveLength(2);
    }
  },
);

async function pollTask(server: TestServer, { workspaceId }: BridgeCaller) {
  await until(() => polls.size === 1);
  const [poll] = polls;
  if (!poll) throw new Error("Missing PR watch");
  polls.delete(poll);
  await poll();
  return json<PrStatus>(await server.request("GET", `/api/github-pr/workspaces/${workspaceId}`));
}

async function openedFixture(integrated = false, calculating = false) {
  const gh = fakePublication();
  if (calculating) gh.changed = { mergeable: "UNKNOWN" };
  gh.conditional = true;
  const fixture = integrated
    ? await integratedTask(gh)
    : { ...(await ordinaryProposal(gh)), integrate: undefined };
  const { server, origin, propose } = fixture;
  const { ref, inspect, decide } = await propose();
  await inspect();
  await json(await decide("open-and-merge"));
  await publication(server, ref.approvalId, "opened");
  const api = `/api/github-pr/workspaces/${origin.workspaceId}`;
  return {
    ...fixture,
    gh,
    api,
    ref,
    revoke: () =>
      server
        .request("POST", `/api/kanban/workspaces/${origin.workspaceId}/task-pr/revoke`, {})
        .then((r) => json(r)),
  };
}

it("waits for both GitHub readiness calculations before sending one conditional merge", {
  timeout: 20_000,
}, async () => {
  const { gh, server, origin } = await openedFixture(false, true);
  gh.checks = "SUCCESS";
  expect(await pollTask(server, origin)).toMatchObject({ task: { armed: true } });
  gh.changed = {};
  gh.calculating = true;
  expect(await pollTask(server, origin)).toMatchObject({ task: { armed: true } });
  expect(gh.writes).toHaveLength(2);
  gh.calculating = false;
  await pollTask(server, origin);
  expect(gh.writes).toHaveLength(3);
});

it("clears the task notice on Home after a manual GitHub merge", { timeout: 20_000 }, async () => {
  const { gh, server, origin, ref } = await openedFixture();
  const hasNotice = async () =>
    (await inbox(server)).items.some(
      (item) => item.kind === "notice" && item.source === "task-pr" && item.id === ref.approvalId,
    );
  expect(await hasNotice()).toBe(true);
  gh.changed = { state: "MERGED" };
  expect(await pollTask(server, origin)).toMatchObject({ pr: { state: "merged" } });
  expect(await hasNotice()).toBe(false);
});

it.each([
  "failure",
  "reopened",
  "conflict",
  "threads",
  "base",
  "head",
  "identity",
  "revocation",
  "stopped watch",
])("permanently disarms conditional merge after %s", { timeout: 30000 }, async (reason) => {
  const { gh, server, origin, api, advance, revoke, path } = await openedFixture();
  if (reason === "failure") gh.checks = "FAILURE";
  if (reason === "reopened") gh.reopened = true;
  if (reason === "conflict") gh.changed = { mergeable: "CONFLICTING" };
  if (reason === "threads") gh.unresolved = gh.calculating = true;
  if (reason === "base") advance();
  if (reason === "head") gh.changed = { headRefOid: "f".repeat(40) };
  if (reason === "identity") gh.changed = { url: "https://github.com/example/other/pull/7" };
  if (reason === "revocation") await revoke();
  if (reason === "stopped watch") {
    await json(await server.request("POST", `${api}/watch`, { on: false }));
    await json(await server.request("POST", `${api}/watch`, { on: true }));
  }
  expect(await pollTask(server, origin)).toMatchObject({ task: { armed: false }, tries: [] });
  gh.checks = "SUCCESS";
  gh.changed = {};
  gh.reopened = gh.unresolved = false;
  await pollTask(server, origin);
  expect(gh.writes).toHaveLength(2);
  if (reason === "revocation") {
    await json(
      await server.request("POST", `${api}/merge`, {
        headId: git(path, "rev-parse", "HEAD"),
        confirm: true,
      }),
    );
    expect(gh.writes).toHaveLength(3);
  }
});

it("keeps a finished run local and cancels the pending merge", { timeout: 30000 }, async () => {
  const fixture = await openedFixture(true);
  const { server, run, gh, origin } = fixture;
  if (!fixture.integrate || !run) throw new Error("Expected run");
  const postedHead = git(fixture.path, "rev-parse", "HEAD");
  await fixture.postHead(postedHead);
  await fixture.integrate("Later");
  await fixture.launch(true);
  const { target } = await json<TaskUpdate>(
    await server.request("POST", `${fixture.api}/update-preview`, {}),
  );
  expect(target).toMatchObject({ postedHead, headId: git(fixture.path, "rev-parse", "HEAD") });
  await json(await server.request("POST", `/api/runs/${run.id}/cancel`, {}));
  await json(
    await server.request("POST", `${fixture.api}/update`, { ...target, confirm: true }),
    409,
  );
  expect(await pollTask(server, origin)).toMatchObject({ task: { armed: false } });
  expect(gh.writes).toHaveLength(2);
});

it("requires a fresh posted-tip review and one exact user confirmation even after revocation", {
  timeout: 30000,
}, async () => {
  const { gh, api, server, path, edit, postHead, launch, revoke, origin } = await openedFixture();
  const first = git(path, "rev-parse", "HEAD");
  const second = edit(path, "cache more");
  await revoke();
  const preview = async () =>
    json<TaskUpdate>(await server.request("POST", `${api}/update-preview`, {}));
  expect(await preview()).toMatchObject({
    diff: expect.stringContaining("+cache more"),
    blocked: expect.any(String),
  });
  await json(
    await asAgent(server, origin.agentId, origin.workspaceId)("POST", "workspace/push", {}),
    409,
  );
  await postHead(first);
  await launch(true);
  const { target } = await preview();
  expect(target).toMatchObject({ postedHead: first, headId: second });
  const update = (headId: string) =>
    server.request("POST", `${api}/update`, { ...target, headId, confirm: true });
  await json(await update(first), 409);
  const sent = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  gh.afterPush = async () => {
    sent.resolve();
    await release.promise;
  };
  const publishing = update(second);
  await sent.promise;
  try {
    await json(await update(second), 409);
    await json(
      await server.request("POST", `${api}/merge`, { headId: second, confirm: true }),
      409,
    );
  } finally {
    release.resolve();
  }
  expect(await json(await publishing)).toMatchObject({
    pr: { headId: second },
    task: { armed: false, revoked: true },
  });
  await json(await update(second), 409);
  await pollTask(server, origin);
  expect(gh.writes.slice(2)).toEqual([`push ${second}:refs/heads/${target?.line}`]);
});

it("blocks another push after an uncertain first push even if the PR module is disabled", {
  timeout: 30000,
}, async () => {
  const gh = fakePublication();
  const { server, origin, home, path, propose, edit } = await ordinaryProposal(gh);
  const { ref, inspect, decide } = await propose();
  await inspect();
  gh.afterPush = async () => {
    throw new Error("interrupted");
  };
  await json(await decide());
  await publication(server, ref.approvalId, "blocked");
  await servers.pop()?.agents.manager().stopAll();
  server.close();
  edit(path, "unreviewed change");
  const offline = await recorded({ home, firstId: 1000, exec: gh.exec, withoutPr: true });
  await json(
    await asAgent(offline, origin.agentId, origin.workspaceId)("POST", "workspace/push", {}),
    409,
  );
  expect(gh.writes).toHaveLength(1);
});

it("locks an ambiguous merge across restart without retrying", { timeout: 30000 }, async () => {
  const { server, gh, api, origin, home, path } = await openedFixture();
  const headId = git(path, "rev-parse", "HEAD");
  gh.merge = async () => {
    throw new Error("interrupted");
  };
  expect(await pollTask(server, origin)).toMatchObject({ task: { armed: false, locked: true } });
  await servers.pop()?.agents.manager().stopAll();
  server.close();
  const offline = await recorded({ home, firstId: 1000, exec: gh.exec, withoutPr: true });
  await json(
    await asAgent(offline, origin.agentId, origin.workspaceId)("POST", "workspace/push", {}),
    409,
  );
  await servers.pop()?.agents.manager().stopAll();
  offline.close();
  const restarted = await recorded({ home, firstId: 2000, exec: gh.exec, timer });
  await json(await restarted.request("POST", `${api}/merge`, { headId, confirm: true }), 409);
  await pollTask(restarted, origin);
  expect(gh.writes).toHaveLength(3);
});

it.each(["review", "page", "decision"])(
  "recovers a clean base advance during %s with one independent review and a fresh decision",
  { timeout: 30000 },
  async (window) => {
    const gh = fakePublication();
    const fx =
      window === "page"
        ? await integratedTask(gh)
        : await taskReviewFixture("ordinary", gh, { direct: true });
    const { server, origin, adviser, host, path } = fx;
    const pipelines = host.use(PipelinesKey);
    const history = () => pipelines.runsOf(origin.workspaceId);
    const head = fx.run ? git(path, "rev-parse", "HEAD") : fx.edit(path, "cache");
    if (!fx.run) await fx.launch(false);
    let base = "";
    const body = "Review these keys. ".repeat(500);
    let old: Awaited<ReturnType<typeof fx.propose>> | undefined;
    if (window === "review") {
      gh.lookup = async () => {
        const run = history()[0];
        if (!base && run?.state === "running" && run.turns.some((t) => t.kind === "review"))
          base = fx.advanceClean();
      };
      await fx.writeArtifact("scope.md", "Review cache and integrated behavior");
      await fx.launch(true, 201, "scope.md");
      expect(base).not.toBe("");
    } else {
      old = await fx.propose(body);
      if (window === "page") await json(await old.read(0));
      else await old.inspect();
      base = fx.advanceClean();
      const { read, decide } = old;
      const trigger = window === "page" ? () => read(8192) : () => decide();
      const responses = await Promise.all([trigger(), trigger()]);
      for (const response of responses) await json(response, 409);
      expect(
        (
          await json<{ approval: Approval }>(
            await server.request("GET", `/api/attention/approvals/${old.ref.approvalId}`),
          )
        ).approval.state,
      ).toBe("superseded");
    }
    const count = window === "review" ? 3 : 2;
    await until(() => history().length === count);
    const [replacement] = history();
    if (!replacement) throw new Error("Missing fresh review");
    const fresh = await untilEnded(server, replacement.id);
    expect(fresh.state, fresh.message).toBe("passed");
    expect(fresh.workerAgentId).toBeUndefined();
    expect(fresh.turns.map((t) => t.kind)).toEqual(["review", "review"]);
    expect(fresh.gateRuns).toMatchObject([{ state: "passed" }]);
    expect(fresh.stages.flatMap((s) => s.gates ?? [])).toEqual(["check", "test"]);
    if (!old) {
      await until(
        async () => (await recoveryStatus(server, origin))?.event === "recovery · complete",
      );
      expect(await fx.evidence()).toMatchObject({
        headId: head,
        remote: { baseOid: base },
        pipeline: { id: fresh.id },
      });
      await fx.propose(body);
    }
    await until(async () =>
      (await inbox(server)).items.some(
        (i) => i.kind === "approval" && i.approval.taskPr?.state === "pending",
      ),
    );
    const { approvalId, version } = await onlyProposal(server);
    expect(version).not.toBe(old?.ref.version);
    await queued(server, adviser.agentId, `Task PR proposal ${approvalId}`);
    if (old) await json(await old.decide(), 409);
    const read = (offset: number) =>
      post(server, adviser, { approvalId, version, offset }, "", "task-pr/read");
    await json(await read(8192), 400);
    expect(gh.writes).toEqual([]);
    let offset: number | undefined = 0;
    let packet = "";
    while (offset !== undefined) {
      const page: TaskPrPage = await json(await read(offset));
      packet += page.text;
      offset = page.nextOffset;
    }
    for (const expected of [body, base, fresh.id, head]) expect(packet).toContain(expected);
    const decide = () =>
      post(
        server,
        adviser,
        { approvalId, version, decision: "open", reason: "Inspected again", callId: "fresh" },
        "",
        "task-pr/decide",
      );
    await json(await decide());
    await json(await decide());
    await publication(server, approvalId, "opened");
    expect(gh.writes).toHaveLength(2);
    expect(history()).toHaveLength(count);
  },
);

async function recoveryStatus(server: TestServer, { workspaceId }: BridgeCaller) {
  const { activity } = await json<TaskPrRecord>(
    await server.request("POST", `/api/kanban/workspaces/${workspaceId}/task-pr/status`, {}),
  );
  return activity.find((a) => a.event.startsWith("recovery"));
}

it("resumes a reserved review once after restart and stops on another base move", {
  timeout: 30000,
}, async () => {
  const gh = fakePublication();
  const { server, home, origin, propose, advanceClean, adviser } = await ordinaryProposal(gh);
  const old = await propose();
  await old.inspect();
  advanceClean();
  server.services.jobs.stop();
  await json(await old.decide(), 409);
  expect(await recoveryStatus(server, origin)).toMatchObject({ event: "recovery · queued" });
  await json(
    await server.request("POST", `/api/github-pr/workspaces/${origin.workspaceId}/push`, {
      confirm: true,
    }),
    409,
  );
  await servers.pop()?.agents.manager().stopAll();
  server.close();
  const approve = { summary: "Fresh review", verdict: "approve" };
  const restarted = await start({
    home,
    firstId: 1000,
    exec: gh.exec,
    timer,
    env: {
      ...scriptEnv({ reviewer: [approve, approve], "adversarial-reviewer": [approve, approve] }),
      FAKE_PI_RECORD: launches(),
    },
    roleDefaults: async (role) =>
      role.endsWith("reviewer") ? { provider: "fake", modelId: "strong" } : {},
  });
  await busy(restarted, adviser.agentId);
  await until(
    async () => (await recoveryStatus(restarted, origin))?.event === "recovery · complete",
    12000,
  );
  const { approvalId, version } = await onlyProposal(restarted);
  expect(approvalId).not.toBe(old.ref.approvalId);
  await queued(restarted, adviser.agentId, `Task PR proposal ${approvalId}`);
  advanceClean();
  await json(
    await post(restarted, adviser, { approvalId, version, offset: 0 }, "", "task-pr/read"),
    409,
  );
  expect(await onlyProposal(restarted)).toMatchObject({
    state: "manual",
    reason: expect.stringContaining("again"),
  });
  const { runs } = await json<{ runs: PipelineRun[] }>(
    await restarted.request("GET", `/api/pipelines/workspaces/${origin.workspaceId}/runs`),
  );
  expect(runs).toHaveLength(2);
  expect(gh.writes).toEqual([]);
});

it("honors revocation during the replacement review scheduled at filing", {
  timeout: 20000,
}, async () => {
  const gh = fakePublication();
  const { server, origin, host, advanceClean, propose } = await ordinaryProposal(gh);
  const runs = () => host.use(PipelinesKey).runsOf(origin.workspaceId);
  advanceClean();
  gh.lookup = async () => {
    if (runs().length !== 2) return;
    gh.lookup = async () => {};
    await json(
      await server.request(
        "POST",
        `/api/kanban/workspaces/${origin.workspaceId}/task-pr/revoke`,
        {},
      ),
    );
  };
  const original = await propose();
  expect(original.state).toBe("withdrawn");
  await until(async () => (await recoveryStatus(server, origin))?.event === "recovery · stopped");
  expect(runs()).toMatchObject([{ state: "stopped" }, { state: "passed" }]);
  expect((await inbox(server)).items.filter((item) => item.kind === "approval")).toEqual([]);
  await json(await original.decide(), 409);
  expect(gh.writes).toEqual([]);
});

it.each(["lookup", "dirty", "takeover", "revocation"])(
  "keeps manual control when base recovery encounters %s",
  { timeout: 20000 },
  async (failure) => {
    const gh = fakePublication();
    const { server, origin, propose, advanceClean, host, path } = await ordinaryProposal(gh);
    const stale = await propose();
    await stale.inspect();
    advanceClean();
    gh.lookup = async () => {
      gh.lookup = async () => {};
      if (failure === "lookup") throw new Error("untrusted upstream response");
      if (failure === "dirty") writeFileSync(join(path, "a.txt"), "different");
      if (failure === "takeover")
        await json(
          await server.request(
            "POST",
            `/api/github-pr/proposals/${stale.ref.approvalId}/takeover`,
            { version: stale.ref.version },
          ),
        );
      if (failure === "revocation")
        await json(
          await server.request(
            "POST",
            `/api/kanban/workspaces/${origin.workspaceId}/task-pr/revoke`,
            {},
          ),
        );
    };
    await json(await stale.decide(), 409);
    const proposal = await onlyProposal(server);
    expect(proposal).toMatchObject({ ...stale.ref, state: "manual" });
    expect(proposal.reason).not.toContain("untrusted upstream response");
    if (failure === "lookup") expect(proposal.reason).toContain("remote");
    if (failure === "dirty") expect(proposal.reason).toContain("dirty");
    expect(await recoveryStatus(server, origin)).toBeUndefined();
    expect(host.use(PipelinesKey).runsOf(origin.workspaceId)).toHaveLength(1);
    expect(gh.writes).toEqual([]);
  },
);

it("retires an unsent stale approval for fresh review and a new decision, never a decline", {
  timeout: 30000,
}, async () => {
  const gh = fakePublication();
  const { server, propose, launch, advance } = await ordinaryProposal(gh);
  const first = await propose();
  await first.inspect();
  advance();
  await json(await first.decide(), 409);
  expect(await onlyProposal(server)).toMatchObject({
    state: "manual",
    reason: expect.stringContaining("conflicts"),
  });
  const withdraw = ({ approvalId, version }: typeof first.ref) =>
    server.request("POST", `/api/github-pr/proposals/${approvalId}/withdraw`, { version });
  await json(await withdraw(first.ref));
  await launch(true);
  const fresh = await propose();
  expect(fresh.state).toBe("pending");
  await json(await first.decide(), 409);
  expect(gh.writes).toEqual([]);
  await json(
    await server.request("POST", `/api/attention/approvals/${fresh.ref.approvalId}/decline`, {}),
  );
  await json(await withdraw(fresh.ref), 409);
  await launch(true, 409);
});

it("refuses discovery of a blocked task PR from another workspace on the same target", {
  timeout: 30000,
}, async () => {
  const gh = fakePublication();
  const { server, path, propose } = await ordinaryProposal(gh);
  const { ref, inspect, decide } = await propose();
  await inspect();
  gh.mismatch = true;
  await json(await decide());
  await publication(server, ref.approvalId, "blocked");
  const line = git(path, "branch", "--show-current");
  const other = await workspace(server, "second", { git: true });
  git(other.folder, "remote", "add", "origin", gh.remote);
  git(other.folder, "fetch", "-q", "origin", `refs/heads/${line}:refs/heads/${line}`);
  const { workspace: copy } = await json<{ workspace: { id: string } }>(
    await server.request("POST", "/api/workspaces", {
      projectId: other.projectId,
      name: "Other",
      isolation: "existing",
      line,
    }),
    201,
  );
  const status = await json(
    await server.request("GET", `/api/github-pr/workspaces/${copy.id}?refresh=1`),
  );
  expect(gh.discoveries).toBe(1);
  expect(status).not.toHaveProperty("pr");
  expect(gh.writes).toHaveLength(2);
});

it("stops before PR creation when a racing branch is fast-forwarded instead of created", {
  timeout: 30000,
}, async () => {
  const gh = fakePublication();
  const { server, path, propose } = await ordinaryProposal(gh);
  const { ref, inspect, decide } = await propose();
  await inspect();
  const branch = `refs/heads/${git(path, "branch", "--show-current")}`;
  const head = git(path, "rev-parse", "HEAD");
  gh.beforePush = () => {
    git(gh.remote, "update-ref", branch, "refs/heads/main");
  };
  await json(await decide());
  await publication(server, ref.approvalId, "blocked");
  expect(git(gh.remote, "rev-parse", branch)).toBe(head);
  expect(gh.writes).toEqual([`push ${head}:${branch}`]);
});

it.each(["revoke", "cancel", "head", "base", "redirect", "mismatch"])(
  "stops after the pinned push on %s without resending or discovering an unverified PR",
  { timeout: 30000 },
  async (failure) => {
    const gh = fakePublication();
    const { server, origin, path, propose, edit, advance } = await ordinaryProposal(gh);
    const { ref, inspect, decide } = await propose();
    await inspect();
    gh.afterPush = async () => {
      if (failure === "revoke")
        await json(
          await server.request(
            "POST",
            `/api/kanban/workspaces/${origin.workspaceId}/task-pr/revoke`,
            {},
          ),
        );
      if (failure === "cancel") {
        const [job] = server.services.jobs.list({ kind: "github-pr.task-send" });
        await json(await server.request("POST", `/api/jobs/${job?.id}/cancel`, {}));
      }
      if (failure === "head") edit(path, "new head");
      if (failure === "base") advance();
      if (failure === "redirect")
        git(path, "remote", "set-url", "--push", "origin", join(scratch, "other"));
      gh.mismatch = failure === "mismatch";
    };
    await json(await decide());
    expect(await publication(server, ref.approvalId, "blocked")).toMatchObject({
      state: "superseded",
    });
    const api = `/api/github-pr/workspaces/${origin.workspaceId}`;
    expect(await json(await server.request("GET", `${api}?refresh=1`))).not.toHaveProperty("pr");
    await json(await server.request("POST", `${api}/push`, { confirm: true }), 409);
    expect(gh.writes).toHaveLength(gh.mismatch ? 2 : 1);
  },
);

it.each(["queued", "pushing", "pushed", "creating", "created", "created mismatch", "revoked"])(
  "resumes only proven unsent task operations after restart from %s",
  { timeout: 30000 },
  async (phase) => {
    const gh = fakePublication();
    const { server, home, propose, path, origin } = await ordinaryProposal(gh);
    const { ref, inspect, decide } = await propose();
    await inspect();
    server.services.jobs.stop();
    await json(await decide());
    const created = phase === "created" || phase === "created mismatch";
    if (phase === "revoked") {
      await json(
        await server.request(
          "POST",
          `/api/kanban/workspaces/${origin.workspaceId}/task-pr/revoke`,
          {},
        ),
      );
    } else if (phase !== "queued") {
      const line = git(path, "branch", "--show-current");
      git(path, "push", "-q", "origin", line);
      if (created) {
        gh.seed(line, "Cache keys", "Full proposal", "main");
        gh.mismatch = phase === "created mismatch";
      }
      server.store.run(
        `UPDATE github_pr_task_sends SET phase = ?, push_at = 1, pushed_at = ?, create_at = ?,
          created_at = ?, number = ? WHERE approval_id = ?`,
        created ? "created" : phase,
        phase === "pushing" ? null : 2,
        phase === "creating" || created ? 3 : null,
        created ? 4 : null,
        created ? 7 : null,
        ref.approvalId,
      );
    }
    await servers.pop()?.agents.manager().stopAll();
    server.close();
    const restarted = await recorded({
      home,
      firstId: 1000,
      exec: gh.exec,
      roleDefaults: async (role) =>
        role.endsWith("reviewer") ? { provider: "fake", modelId: "strong" } : {},
    });
    const expected = phase === "queued" ? 2 : phase === "pushed" ? 1 : 0;
    await publication(
      restarted,
      ref.approvalId,
      expected || phase === "created" ? "opened" : phase === "revoked" ? "manual" : "blocked",
    );
    if (created) {
      expect(gh.views).toBe(1);
      const status = await json(
        await restarted.request("GET", `/api/github-pr/workspaces/${origin.workspaceId}`),
      );
      if (gh.mismatch) expect(status).not.toHaveProperty("pr");
      else
        expect(status).toMatchObject({
          pr: { number: 7, headId: git(path, "rev-parse", "HEAD") },
          mergeWhenReady: false,
        });
    }
    expect(gh.writes).toHaveLength(expected);
  },
);

it.each([false, true])(
  "binds complete task PR reads and one decision to the exact approval (run: %s)",
  { timeout: 30000 },
  async (integrated) => {
    const { server, origin, adviser, propose, claims, evidence, launch, path, host } = integrated
      ? await integratedTask()
      : await ordinaryProposal();
    const certified = await evidence();
    const body = "Detailed scope ".repeat(700);
    const { ref, read, inspect, decide } = await propose(body);
    const [snapshot] = (await server.events.snapshot(`agent:${adviser.agentId}`)) as {
      chat: { queue: { followUp: string[] } };
    }[];
    expect(snapshot?.chat.queue.followUp.filter((text) => text.includes(ref.approvalId))).toEqual([
      expect.stringContaining("Task PR proposal"),
    ]);
    expect(await onlyProposal(server)).toMatchObject({ ...ref, state: "pending" });
    await launch(true, 409);
    await json(
      await post(server, adviser, { ...ref, offset: 0 }, "helper", "task-pr/read", "wrong"),
      403,
    );
    await json(
      await post(
        server,
        adviser,
        { ...ref, version: "0".repeat(64), offset: 0 },
        "",
        "task-pr/read",
      ),
      409,
    );
    const verify = vi.spyOn(host.use(TaskPrReviewsKey), "taskPrEvidence");
    await json(await read(8192), 400);
    const text = await inspect();
    expect(verify).toHaveBeenCalledTimes(1);
    for (const part of [
      body,
      "Add caching",
      "Review cache",
      "Inspected",
      "example/game",
      "succeeded",
      integrated ? "+Cache" : "+cache",
      integrated ? "mergeId" : "plannerId",
    ])
      expect(text).toContain(part);
    expect(text).not.toContain(path);
    const choice = integrated ? "open-and-merge" : "open";
    const receipt = await json<TaskPrProposalStatus>(await decide(choice));
    expect(verify).toHaveBeenCalledTimes(2);
    expect(receipt).toMatchObject({ ...ref, state: "claimed", decision: choice });
    expect(await json(await decide(choice))).toEqual(receipt);
    await json(await decide(choice, "late"), 409);
    await json(await read(0), 409);
    await json(
      await server.request("POST", `/api/attention/approvals/${ref.approvalId}/decline`, {}),
      409,
    );
    expect(claims).toMatchObject([
      {
        ...ref,
        decision: choice,
        requesterId: origin.agentId,
        body,
        digest: certified?.digest,
        headId: certified?.headId,
        baseOid: certified?.remote.baseOid,
      },
    ]);
  },
);

it.each([
  "incomplete",
  "ceiling",
  "base",
  "revoked",
  "takeover",
  "requester change",
  "referral",
  "no answer",
  "restart",
  "no receiver",
])("leaves one editable task PR on Home after %s", { timeout: 30000 }, async (failure) => {
  const { server, origin, claims, propose, advance, home, host } = await ordinaryProposal(
    failure !== "no receiver",
  );
  const { ref, decide, inspect, end } = await propose();
  if (failure !== "incomplete") await inspect();
  let current = server;
  if (failure === "restart") {
    server.services.jobs.stop();
    await servers.pop()?.agents.manager().stopAll();
    server.close();
    current = await recorded({ home, firstId: 1000 });
  } else if (failure === "no answer") {
    await end();
    await until(async () => (await onlyProposal(server)).state === "manual");
  } else if (failure === "base") {
    advance();
    await json(await decide(), 409);
  } else if (failure === "revoked") {
    const revoked = await json(
      await server.request(
        "POST",
        `/api/kanban/workspaces/${origin.workspaceId}/task-pr/revoke`,
        {},
      ),
    );
    expect(revoked).toMatchObject({
      status: { blocked: "Revoked", history: [{ event: "bound" }, { event: "revoked" }] },
      activity: [{ event: "manual" }],
    });
  } else if (failure === "takeover") {
    const reviews = host.use(TaskPrReviewsKey);
    const verify = reviews.taskPrEvidence;
    vi.spyOn(reviews, "taskPrEvidence").mockImplementationOnce(async (...args) => {
      const evidence = await verify(...args);
      await json(
        await server.request("POST", `/api/github-pr/proposals/${ref.approvalId}/takeover`, {
          version: ref.version,
        }),
      );
      return evidence;
    });
    await json(await decide(), 409);
  } else if (failure === "requester change") {
    await stopped(server, origin.agentId);
    await newWorkerChat(server, origin.workspaceId);
  } else if (failure === "referral") {
    expect(await json(await decide("refer"))).toMatchObject({
      decision: "refer",
      reason: "Matches plan",
    });
  } else {
    const receipt = await json<TaskPrProposalStatus>(
      await decide(failure === "ceiling" ? "open-and-merge" : "open"),
    );
    expect(receipt.state).toBe("manual");
    expect(receipt.decision).toBe(failure === "no receiver" ? "open" : undefined);
  }
  expect(await onlyProposal(current)).toMatchObject({ ...ref, state: "manual" });
  if (current === server) await json(await decide("open", "late"), 409);
  await json(
    await current.request("POST", `/api/attention/approvals/${ref.approvalId}/decline`, {}),
  );
  expect(claims).toHaveLength(0);
});

async function delegatedPlan(server: TestServer, run = false) {
  const workspaceChat = await workspace(server, "cache", { git: run });
  const { projectId } = workspaceChat;
  const origin = run
    ? (await createRun(server, projectId, "cache-run")).coordinator
    : workspaceChat;
  const target = await planner(server, projectId, 201);
  const cardId = await delegate(server, { ...origin, projectId }, target);
  await deliveredWith(server, target.agentId, "reported");
  await until(() => servers[0]?.agents.manager().view(target.agentId).status === "idle");
  await writePlan(server, origin);
  return { origin, target, cardId };
}

it.each([false, true])(
  "accepts only the explicit named plan Yes once without Home (coordinator: %s)",
  async (run) => {
    const server = await recorded();
    const { origin, target, cardId } = await delegatedPlan(server, run);
    await busy(server, target.agentId);
    const action = run ? "write the spec" : plan.action;
    const input = { cardId, plan: { ...plan, action } };
    await json(await post(server, origin, { ...input, homeOnly: true }, "skip-planner"), 400);
    const { requestId } = await json<ProjectQuestionReceipt>(
      await post(server, origin, input, "ask"),
      201,
    );
    await queued(server, target.agentId, requestId);
    const reply = (body: unknown, key: string) =>
      post(server, target, body, key, "project-answers");
    await json(await reply({ requestId, ...choice, answer: "Yes" }, "advice"), 409);
    const yes = { requestId, kind: "confirm-plan" };
    await json(await reply(yes, "confirm"));
    await json(await reply(yes, "confirm"));
    await json(await reply(yes, "late"), 409);
    expect(await json(await post(server, origin, input, "ask"), 201)).toEqual({
      requestId,
      state: "answered",
    });
    const result = await deliveredWith(server, origin.agentId, requestId);
    expect(result).toContain("[Project Agent]");
    expect(result).toContain(`**Yes: ${action}**`);
    expect(result).toContain("cache.md (sha256");
    expect((await inbox(server)).items.some((item) => item.kind === "question")).toBe(false);
  },
);

it("binds delegated decisions and Home fallback to the selected card and original artifacts", async () => {
  const server = await recorded();
  const { origin, target, cardId } = await delegatedPlan(server);
  await busy(server, target.agentId);
  const send = (key: string) =>
    post(server, origin, { cardId, plan }, key).then((r) => json<ProjectQuestionReceipt>(r, 201));
  const { requestId } = await send("first");
  await queued(server, target.agentId, requestId);
  await writePlan(server, origin, "New scope");
  const confirm = (id: string) =>
    post(server, target, { requestId: id, kind: "confirm-plan" }, id, "project-answers");
  await json(await confirm(requestId), 409);
  await deliveredWith(server, origin.agentId, "Nothing authorized");
  const next = await send("second");
  await queued(server, target.agentId, next.requestId);
  await json(await server.request("POST", `/api/kanban/cards/${cardId}/move`, { column: "done" }));
  await json(await confirm(next.requestId), 409);
  const [open] = (await inbox(server)).items.filter((item) => item.kind === "question");
  if (!open) throw new Error("No Home confirmation");
  await writePlan(server, origin, "Different scope");
  await json(
    await server.request("POST", `/api/attention/questions/${open.question.id}/answer`, {
      answers: [{ type: "confirm", yes: true }],
    }),
    409,
  );
  const home = await send("not-delegated");
  expect(home.state).toBe("escalated");
  await json(await confirm(home.requestId), 409);
  expect((await chat(server, origin.agentId)).join(" ")).not.toContain("confirmed Yes");
});

it("rejects a Home Yes when the plan disappears between reading and deciding", async () => {
  const server = await recorded();
  const origin = await workspace(server, "cache");
  await wake(server, origin);
  await writePlan(server, origin);
  server.services.jobs.stop();
  const { homeQuestionId } = await json<{ homeQuestionId: string }>(
    await post(server, origin, { plan }, "ask"),
    201,
  );
  const transaction = server.store.transaction.bind(server.store);
  vi.spyOn(server.store, "transaction").mockImplementationOnce((decide) => {
    rmSync(join(server.paths.artifacts, "workspaces", origin.workspaceId, "cache.md"));
    return transaction(decide);
  });
  const path = `/api/attention/questions/${homeQuestionId}`;
  const response = await server.request("POST", `${path}/answer`, {
    answers: [{ type: "confirm", yes: true }],
  });
  expect(await json(response, 409)).toMatchObject({ error: { code: "plan_changed" } });
  expect(await json(await server.request("GET", path))).toMatchObject({
    question: { state: "closed" },
  });
});

it("keeps one public plan confirmation across referral, restart and late answers", async () => {
  const home = join(scratch, "home");
  let server = await recorded({ home });
  const { origin, target, cardId } = await delegatedPlan(server);
  await busy(server, target.agentId);
  const send = () => post(server, origin, { cardId, plan }, "ask");
  const { requestId } = await json<ProjectQuestionReceipt>(await send(), 201);
  await queued(server, target.agentId, requestId);
  const refer = () =>
    post(server, target, { requestId, kind: "refer-plan" }, "refer", "project-answers");
  const receipt = await json<{ homeQuestionId: string }>(await refer());
  expect(await notices(server, target.agentId)).toHaveLength(1);
  server.services.jobs.stop();
  await servers.pop()?.agents.manager().stopAll();
  server.close();
  server = await recorded({ home, firstId: 1000 });
  await wake(server, target);
  await wake(server, origin);
  expect(await json(await send(), 201)).toEqual(receipt);
  expect(await json(await refer())).toEqual(receipt);
  await json(
    await post(server, target, { requestId, kind: "confirm-plan" }, "late", "project-answers"),
    409,
  );
  const prompt = `**Is this the shared understanding?**\n\n${plan.summary}\n\n**Yes: ${plan.action}**`;
  expect((await inbox(server)).items.filter((item) => item.kind === "question")).toMatchObject([
    {
      question: {
        id: receipt.homeQuestionId,
        steps: [{ type: "confirm", prompt }],
        artifacts: [{ ...plan.artifacts[0], ownerId: origin.workspaceId }],
      },
    },
  ]);
  const answer = (yes: boolean) =>
    server.request("POST", `/api/attention/questions/${receipt.homeQuestionId}/answer`, {
      answers: [{ type: "confirm", yes }],
    });
  await json(await answer(false));
  await json(await answer(true), 409);
  expect(await deliveredWith(server, origin.agentId, requestId)).toContain("NOT approved");
});

it("redelivers an accepted but undecided plan to the planner after graceful restart", async () => {
  const home = join(scratch, "home");
  let server = await recorded({ home });
  const { origin, target, cardId } = await delegatedPlan(server);
  await busy(server, target.agentId);
  const { requestId } = await json<ProjectQuestionReceipt>(
    await post(server, origin, { cardId, plan }, "ask"),
    201,
  );
  await queued(server, target.agentId, requestId);
  server.services.jobs.stop();
  await servers.pop()?.agents.manager().stopAll();
  expect((await inbox(server)).items.some((item) => item.kind === "question")).toBe(false);
  server.close();
  server = await recorded({ home, firstId: 1000 });
  await until(() =>
    said(server, target.agentId).some((message) =>
      message.startsWith(`user: Plan confirmation ${requestId}`),
    ),
  );
});

it("files one Home confirmation when a stopped planner loses an accepted plan", async () => {
  const server = await recorded();
  const { origin, target, cardId } = await delegatedPlan(server);
  await busy(server, target.agentId);
  const send = () => post(server, origin, { cardId, plan }, "ask");
  const { requestId } = await json<ProjectQuestionReceipt>(await send(), 201);
  await queued(server, target.agentId, requestId);
  await stopped(server, target.agentId);
  const receipt = await json<ProjectQuestionReceipt>(await send(), 201);
  expect(receipt).toMatchObject({ requestId, state: "escalated" });
  await json(
    await post(server, target, { requestId, kind: "confirm-plan" }, "late", "project-answers"),
    409,
  );
  expect((await inbox(server)).items.filter((item) => item.kind === "question")).toMatchObject([
    { agentId: origin.agentId, question: { steps: [{ type: "confirm" }] } },
  ]);
});

it("falls back once when the planner finishes without a decision or is unavailable", async () => {
  const server = await recorded();
  const { origin, target, cardId } = await delegatedPlan(server);
  const send = (key: string) =>
    post(server, origin, { cardId, plan }, key).then((r) => json<ProjectQuestionReceipt>(r, 201));
  const { requestId } = await send("silent");
  await deliveredWith(server, target.agentId, requestId);
  const questions = async () =>
    (await inbox(server)).items.filter((item) => item.kind === "question");
  await until(async () => (await questions()).length === 1);
  const respond = async (body: unknown) => {
    const [item] = await questions();
    expect(item?.question.steps[0]?.type).toBe("confirm");
    await json(
      await server.request("POST", `/api/attention/questions/${item?.question.id}/answer`, body),
    );
  };
  await respond({ answer: "Yes" });
  expect(await deliveredWith(server, origin.agentId, requestId)).toContain("NOT approved");
  await busy(server, target.agentId);
  const failed = await send("crash");
  await queued(server, target.agentId, failed.requestId);
  await server.request("POST", `/api/agents/${target.agentId}/prompt`, { message: "crash" });
  await until(async () => (await questions()).length === 1);
  await respond({ answers: [{ type: "confirm", yes: false }] });
  expect(await deliveredWith(server, origin.agentId, failed.requestId)).toContain("NOT approved");
  await stopped(server, target.agentId);
  await json(await server.request("POST", `/api/agents/${target.agentId}/close`));
  const fallback = await send("missing");
  expect(await send("missing")).toEqual(fallback);
  expect(await questions()).toHaveLength(1);
  await respond({ answers: [{ type: "confirm", yes: true }] });
  expect(await deliveredWith(server, origin.agentId, fallback.requestId)).toContain(
    "The user on Home",
  );
});

it("carries the linked card to a busy planner and cited advice back to the busy origin", async () => {
  const server = await recorded();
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
  await deliveredWith(server, origin.agentId, cardId);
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
  expect((await inbox(server)).items.some((item) => item.kind === "question")).toBe(false);
  await link("Cleanup");
  await json(await post(server, origin, ask, "ambiguous"), 400);
  await json(await post(server, origin, { ...ask, cardId: "unlinked" }, "wrong"), 404);
  await json(await post(server, origin, { ...ask, cardId }, "selected"), 201);
  const other = await workspace(server, "other");
  await json(
    await server.request("PATCH", `/api/kanban/cards/${cardId}`, { projectId: other.projectId }),
  );
  await json(await post(server, origin, { ...ask, cardId }, "moved"), 404);
});

it("recovers a cardless question, follows planner switches and replays both receipts after cache expiry", async () => {
  const home = join(scratch, "home");
  let server = await recorded({ home });
  const restart = async (n: number) => {
    server.services.jobs.stop();
    await servers.pop()?.agents.manager().stopAll();
    server.close();
    server = await recorded({
      home,
      firstId: 1000 * n,
      startAt: 1_700_000_000_000 + n * 31 * 86_400_000,
    });
  };
  const origin = await workspace(server, "cache");
  await wake(server, origin);
  const send = () => post(server, origin, ask, "ask");
  const receipt = await json<ProjectQuestionReceipt>(await send(), 201);
  const old = await planner(server, origin.projectId);
  const { requestId } = receipt;
  expect(await deliveredWith(server, old.agentId, requestId)).toContain(origin.workspaceId);
  await restart(1);
  await wake(server, origin);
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
  await wake(server, current);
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
  const server = await recorded();
  const origin = await workspace(server, "saves");
  const target = await planner(server, origin.projectId, 201);
  await delegate(server, origin, target);
  await deliveredWith(server, target.agentId, "reported");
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
  await deliveredWith(server, target.agentId, requestId);
  const answer = (body: unknown, key: string) => post(server, target, body, key, "project-answers");
  await json(await answer({ requestId, kind: "confirm-plan" }, "approve"), 409);
  await json(await answer({ requestId, ...choice }, "guess"), 409);
  await json(await answer({ requestId, ...escalate, recommended: 2 }, "invalid"), 400);
  const { kind, reason, options } = escalate;
  expect((await answer({ requestId, kind, reason, options }, "legacy")).status).toBe(400);
  const file = (key: string) => answer({ requestId, ...escalate }, key);
  const receipt = await json<{ homeQuestionId: string }>(await file("file"));
  expect(await json(await file("file"))).toEqual(receipt);
  await json(await file("repeat"), 409);
  const { question } = await json<{ question: { id: string } }>(
    await asAgent(server, origin.agentId, origin.workspaceId)("POST", "questions", {
      question: "Unrelated?",
    }),
    201,
  );
  await deliveredWith(server, target.agentId, `· question ${question.id}`);
  expect(await notices(server, target.agentId)).toHaveLength(2);
  const other = await newWorkerChat(server, origin.workspaceId);
  await stopped(server, target.agentId);
  await newWorkerChat(server, target.workspaceId);
  await json(await file("file"), 403);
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

it("keeps queued repair advice with the asking coordinator across handover and restart", async () => {
  const home = join(scratch, "home");
  let server = await recorded({ home });
  const { projectId } = await workspace(server, "repair", { git: true });
  const { coordinator } = await createRun(server, projectId, "cache");
  expect(await wake(server, coordinator)).toContain("ask_project_agent");
  const send = () => post(server, coordinator, ask, "ask");
  const { requestId } = await json<ProjectQuestionReceipt>(await send(), 201);
  const target = await planner(server, projectId);
  await deliveredWith(server, target.agentId, requestId);
  server.services.jobs.stop();
  const repair = {
    requestId,
    kind: "reversible",
    answer:
      "Only update the cache test fixture. Keep assertions, independent review and all gates.",
    reason: "The obsolete fixture blocks the approved cache change.",
  };
  await json(await post(server, target, repair, "repair", "project-answers"));
  const replacement = await newWorkerChat(server, coordinator.workspaceId);
  await json(await send(), 403);
  await servers.pop()?.agents.manager().stopAll();
  server.close();
  server = await recorded({ home, firstId: 1000 });
  await deliveredWith(server, replacement, "run");
  await stopped(server, replacement);
  await json(await server.request("POST", `/api/agents/${coordinator.agentId}/activate`));
  expect(await deliveredWith(server, coordinator.agentId, requestId)).toContain(repair.reason);
  expect((await chat(server, replacement)).join(" ")).not.toContain(requestId);
  expect((await inbox(server)).items.some((item) => item.kind === "question")).toBe(false);
});

it("fails visibly on planner closure and cancels unsent coordinator answers without rerouting", async () => {
  const server = await recorded();
  const { projectId } = await workspace(server, "cancel", { git: true });
  const { run, coordinator } = await createRun(server, projectId, "cache");
  await wake(server, coordinator);
  const send = (key: string) => post(server, coordinator, ask, key);
  const first = await json<ProjectQuestionReceipt>(await send("first"), 201);
  const old = await planner(server, projectId);
  await deliveredWith(server, old.agentId, first.requestId);
  await stopped(server, old.agentId);
  await json(await server.request("POST", `/api/agents/${old.agentId}/close`));
  await json(await send("first"), 409);
  const { requestId } = await json<ProjectQuestionReceipt>(await send("next"), 201);
  const target = await planner(server, projectId);
  await deliveredWith(server, target.agentId, requestId);
  server.services.jobs.stop();
  const reply = () => post(server, target, { requestId, ...choice }, "reply", "project-answers");
  await json(await reply());
  await json(await server.request("POST", `/api/runs/${run.id}/cancel`));
  expect(await json(await reply(), 409)).toMatchObject({
    error: { code: "question_closed", message: "The asking run was cancelled." },
  });
  await json(await send("next"), 403);
  await json(await send("again"), 403);
  const { items } = await inbox(server);
  for (const id of [first.requestId, requestId])
    expect(items).toContainEqual(expect.objectContaining({ id, kind: "notice" }));
  expect(JSON.stringify(items)).not.toContain(ask.question);
});

it("refuses foreign, run and inactive inquiry targets without starting or creating chats", async () => {
  const server = await recorded();
  const target = await workspace(server, "target", { git: true });
  const other = await workspace(server, "other");
  const adviser = await planner(server, target.projectId, 201);
  const { coordinator } = await createRun(server, target.projectId, "feature");
  await json(
    await server.request("POST", `/api/agents/${adviser.agentId}/prompt`, {
      message: "Check status",
    }),
  );
  const before = readFileSync(launches(), "utf8");
  const proof = proofFor(adviser.agentId);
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
  expect(readFileSync(launches(), "utf8") === before).toBe(true);
});

it("rejects wrong roles, destinations and foreign replies and surfaces a closed asking chat", async () => {
  const server = await recorded();
  const origin = await workspace(server, "origin");
  const other = await workspace(server, "other");
  const foreign = await planner(server, other.projectId, 201);
  await wake(server, origin);
  await wake(server, foreign);
  const { agent } = await json<{ agent: { id: string } }>(
    await server.request("POST", "/api/agents/chats", {
      workspaceId: origin.workspaceId,
      kind: "side",
    }),
    201,
  );
  for (const caller of [
    { ...origin, readOnly: true },
    foreign,
    { ...origin, agentId: agent.id },
    { ...origin, workspaceId: other.workspaceId },
  ])
    await json(await post(server, caller, ask, "denied"), 403);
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
  await deliveredWith(server, target.agentId, requestId);
  await json(await post(server, origin, ask, "ask", "project-questions", ""), 403);
  await json(
    await post(server, target, { requestId, ...choice }, "helper", "project-answers", ""),
    403,
  );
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
