import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { actionsModule } from "@pi-spore/mod-actions/server";
import {
  type Agents,
  AgentsKey,
  createAgentsModule,
  DeliveryAdmissionKey,
} from "@pi-spore/mod-agents/server";
import { type Artifacts, ArtifactsKey, artifactsModule } from "@pi-spore/mod-artifacts/server";
import {
  type Approvals,
  ApprovalsKey,
  attentionModule,
  type ProjectQuestions,
  ProjectQuestionsKey,
  type Questions,
  QuestionsKey,
} from "@pi-spore/mod-attention/server";
import { bridgeModule } from "@pi-spore/mod-bridge/server";
import {
  createGithubPrModule,
  type PullRequests,
  PullRequestsKey,
} from "@pi-spore/mod-github-pr/server";
import { type Cards, CardsKey, kanbanModule } from "@pi-spore/mod-kanban/server";
import { memoryModule } from "@pi-spore/mod-memory/server";
import { type Pipelines, PipelinesKey, pipelinesModule } from "@pi-spore/mod-pipelines/server";
import {
  type Projects,
  ProjectsKey,
  type PublishOps,
  projectsModule,
} from "@pi-spore/mod-projects/server";
import { runsModule } from "@pi-spore/mod-runs/server";
import {
  type Supervision,
  SupervisionKey,
  supervisionModule,
} from "@pi-spore/mod-supervision/server";
import {
  type SupervisionEvidence,
  SupervisionEvidenceKey,
  supervisionEvidenceModule,
} from "@pi-spore/mod-supervision-evidence/server";
import { vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { type Workspaces, WorkspacesKey, workspacesModule } from "@pi-spore/mod-workspaces/server";
import { ApiError, type Exec, type ReviewedPushOps } from "@pi-spore/module-api";
import { exec as realExec } from "@pi-spore/server-core";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import {
  Approval,
  Card,
  Inbox,
  type PipelineRun,
  PlanCoverage,
  Project,
  ProjectQuestionReceipt,
  type ProposeSupervisionRequest,
  parse,
  Question,
  ResultReceipt,
  StartCardResponse,
  SupervisionApprovalReceipt,
  SupervisionDraft,
  SupervisionPlans,
  SupervisionSubject,
} from "@pi-spore/shared";
import Type from "typebox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FAKE_PNG } from "../../agents/test-fixtures/png.mjs";
import {
  type SupervisionDispatch,
  SupervisionDispatchKey,
  supervisionDispatchModule,
} from "./server.js";
import { MIGRATIONS } from "./slots.js";

let server: TestServer;
let scratch: string;
let agents: ReturnType<typeof createAgentsModule>;
let chats: Agents;
let approvals: Approvals;
let pipelines: Pipelines;
let prs: PullRequests;
const resources = vi.fn(async () => ["--no-extensions", "--provider", "spore", "--model", "auto"]);
let workspaces: Workspaces;
let cards: Cards;
let artifacts: Artifacts;
let projects: Projects;
let evidence: SupervisionEvidence;
let drafts: Supervision;
let starts: SupervisionDispatch;
let exchanges: ProjectQuestions;
let questions: Questions;
let cardId: string;
let versionId: string;
const dispatch = () => starts.dispatch("fixture");
const manual = () =>
  server.request("POST", `/api/kanban/cards/${cardId}/start`, { isolation: "new" });
const activate = (active: boolean, reference = "fixture") =>
  server.store.run(
    "UPDATE supervision_dispatch_grants SET active = ? WHERE reference = ?",
    Number(active),
    reference,
  );

// Lease and gate tests drive the individual steps themselves.
const manualDispatch: typeof supervisionDispatchModule = {
  ...supervisionDispatchModule,
  setup(host) {
    return supervisionDispatchModule.setup({
      ...host,
      jobs: { ...host.jobs, start: () => "not-scheduled" },
    });
  },
};

async function boot(
  firstId = 0,
  script?: string,
  home = join(scratch, "home"),
  holdUnbound = false,
  scheduling = false,
  exec?: Exec,
) {
  const fake = fileURLToPath(new URL("../../agents/test-fixtures/fake-pi.mjs", import.meta.url));
  agents = createAgentsModule({
    pi: { command: process.execPath, args: [fake] },
    resourceArgs: resources,
    roleDefaults: async () => ({}),
    baseEnv: { PATH: process.env.PATH, FAKE_PI_SCRIPT: script },
  });
  server = await createTestServer(
    [
      projectsModule,
      vcsGitModule,
      workspacesModule,
      agents,
      actionsModule,
      attentionModule,
      artifactsModule,
      pipelinesModule,
      runsModule,
      memoryModule,
      kanbanModule,
      supervisionModule,
      bridgeModule,
      createGithubPrModule({ maxTries: 1 }),
      supervisionEvidenceModule,
      ...(holdUnbound ? [] : [scheduling ? supervisionDispatchModule : manualDispatch]),
      {
        id: "probe",
        core: false,
        requires: [
          "agents",
          "artifacts",
          "attention",
          "github-pr",
          "kanban",
          "pipelines",
          "projects",
          "workspaces",
          "supervision",
          ...(holdUnbound ? [] : ["supervision-dispatch"]),
          "supervision-evidence",
        ],
        setup(host) {
          chats = host.use(AgentsKey);
          approvals = host.use(ApprovalsKey);
          exchanges = host.use(ProjectQuestionsKey);
          questions = host.use(QuestionsKey);
          pipelines = host.use(PipelinesKey);
          prs = host.use(PullRequestsKey);
          artifacts = host.use(ArtifactsKey);
          projects = host.use(ProjectsKey);
          evidence = host.use(SupervisionEvidenceKey);
          cards = host.use(CardsKey);
          workspaces = host.use(WorkspacesKey);
          drafts = host.use(SupervisionKey);
          if (holdUnbound) {
            // Leave the old queue pending without writing any delivery-to-run bindings.
            host.use(DeliveryAdmissionKey)({
              durable: () => true,
              queued() {},
              prepare: async () => false as const,
            });
          } else starts = host.use(SupervisionDispatchKey);
        },
      },
    ],
    {
      home,
      firstId,
      startAt: 1_700_000_000_000 + firstId,
      listen: !!script,
      ...(exec && { exec }),
    },
  );
}

async function stop() {
  await agents.manager().stopAll();
  server.close();
}

const post = async (url: string, body: unknown) => (await server.request("POST", url, body)).json();
const addCard = async (projectId: string, title: string) =>
  parse(Type.Object({ card: Card }), await post("/api/kanban/cards", { title, projectId }), "card")
    .card.id;
const plan = (cardId: string): ProposeSupervisionRequest["plans"][number] => ({
  cardId,
  outcome: "Accessible screen",
  scope: "Home",
  checks: ["Contrast test"],
  slices: [{ scope: "Colors", pipeline: "default", reason: "Review" }],
  after: [],
  openDecisions: [],
  result: { kind: "pr", base: "main", summary: "Fix contrast" },
});

beforeEach(async () => {
  scratch = mkdtempSync(join(tmpdir(), "dispatch-"));
  const path = join(scratch, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", path]);
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "initial",
    ],
    { cwd: path },
  );
  await boot();
  const { project } = parse(
    Type.Object({ project: Project }),
    await post("/api/projects", { path }),
    "project",
  );
  const projectId = project.id;
  cardId = parse(
    Type.Object({ card: Card }),
    await post("/api/kanban/cards", { title: "Improve contrast", projectId, column: "ready" }),
    "card",
  ).card.id;
  versionId = drafts.propose(
    project,
    { key: "plan", hash: "plan" },
    {
      selection: { cardIds: [cardId] },
      activeLimit: 1,
      plans: [plan(cardId)],
    },
  ).versionId;
  authorize(versionId, [{ cardId }]);
});

const terms = {
  permission: "start-and-plan",
  base: "main",
  isolation: "new",
  model: "spore/auto",
};

function authorize(
  versionId: string,
  members: {
    cardId: string;
    reference?: string;
    bindings?: unknown[];
  }[],
  activeLimit = 1,
) {
  const projectId = cards.get(cardId).projectId as string;
  server.store.run(
    "INSERT INTO supervision_dispatch_plans (versionId, projectId, activeLimit) VALUES (?, ?, ?)",
    versionId,
    projectId,
    activeLimit,
  );
  members.forEach(({ cardId, reference = "fixture", bindings = [] }, position) => {
    const grant = JSON.stringify({
      projectId,
      cardId,
      versionId,
      ...terms,
      activeLimit,
      bindings,
    });
    server.store.run(
      "INSERT OR REPLACE INTO supervision_dispatch_grants VALUES (?, 1, ?)",
      reference,
      grant,
    );
    server.store.run(
      "INSERT OR REPLACE INTO supervision_dispatch_members VALUES (?, ?, ?, ?, ?)",
      reference,
      versionId,
      cardId,
      createHash("sha256").update(grant).digest("hex"),
      position,
    );
  });
}

afterEach(async () => {
  await stop();
  rmSync(scratch, { recursive: true, force: true });
});

function bridge(workspaceId: string, agentId: string) {
  const token = server.agentTokens.issue({ workspaceId, agentId });
  const headers = { authorization: `Bearer ${token}` };
  return {
    coverage: (query = "") =>
      server.request("GET", `/api/bridge/supervision/coverage${query}`, undefined, headers),
    start: (fields = {}) =>
      server.request("POST", "/api/bridge/pipelines", { brief: "work.md", ...fields }, headers),
    cut: (id: string) =>
      server.request("POST", `/api/bridge/pipelines/${id}/cut`, { cuts: ["Trim"] }, headers),
  };
}

async function delivered(reference = "fixture") {
  const sent = delivery();
  const result = await starts.dispatch(reference);
  if (result.status !== "started") throw new Error(result.reason);
  await sent;
  await artifacts.write(
    { scope: "workspace", id: result.workspaceId },
    "work.md",
    "Check contrast",
  );
  return result;
}

function onlyCopy() {
  const copies = workspaces.list();
  expect(copies).toHaveLength(1);
  const [copy] = copies;
  if (!copy) throw new Error("Missing workspace");
  return copy;
}

function delivery() {
  return new Promise<void>((resolve, reject) => {
    server.services.jobs.onChange((job) => {
      if (job.kind !== "agents.delivery") return;
      if (job.state === "done") resolve();
      if (job.state === "waiting") reject(new Error("Delivery stalled"));
    });
  });
}

function release(reference: string) {
  const slot = starts.slot(reference);
  if (!slot) throw new Error("Missing slot");
  return starts.release(reference, slot.ticket);
}

const control = (action: string, generation: number, headers = {}) =>
  server.request(
    "POST",
    "/api/supervision-dispatch/plans/control",
    { versionId, action, generation },
    headers,
  );

it("reuses capacity in return order without reviving old authority or repeating a start", async () => {
  const project = await projects.get(cards.get(cardId).projectId as string);
  const ids = [cardId, await addCard(project.id, "Focus"), await addCard(project.id, "Labels")];
  versionId = drafts.propose(
    project,
    { key: "group", hash: "group" },
    {
      selection: { cardIds: ids },
      plans: ids.map(plan),
    },
  ).versionId;
  authorize(
    versionId,
    ids.map((cardId, i) => ({ cardId, reference: i ? `other${i}` : "fixture" })),
    1,
  );
  const first = await delivered();
  const caller = bridge(first.workspaceId, first.chatId);
  const held = { status: "held" };
  const old = await starts.authority(first.workspaceId, first.chatId);
  if (!old) throw new Error("Missing authority");
  expect(await starts.dispatch("other1")).toMatchObject(held);
  expect(starts.release("fixture", old.ticket)).toBe(true);
  expect(await dispatch()).toEqual(first);
  expect((await caller.coverage()).status).toBe(403);
  expect((await caller.start()).status).toBe(403);
  const second = await delivered("other1");
  starts.queueReturn("fixture", true);
  expect(await starts.reacquire("fixture")).toMatchObject(held);
  expect(release("other1")).toBe(true);
  starts.queueReturn("other1", true);
  starts.queueReturn("fixture", true);
  expect(await starts.dispatch("other2")).toMatchObject(held);
  expect(await starts.reacquire("other1")).toMatchObject(held);
  expect(await starts.reacquire("fixture")).toEqual(first);
  expect(starts.release("fixture", old.ticket)).toBe(false);
  expect(old.recheck).toThrow();
  expect((await caller.coverage()).status).toBe(200);
  expect(await starts.dispatch("other1")).toEqual(second);
  expect(workspaces.list()).toHaveLength(2);
});

function nextJob(key: string, state: string, kind = "agents.delivery") {
  return new Promise<string>((resolve) =>
    server.services.jobs.onChange((job) => {
      if (job.kind === kind && job.key === key && job.state === state) resolve(job.id);
    }),
  );
}

it("keeps answers and prompt options in order through duplicate wakes and restart without a slot", async () => {
  const { workspaceId, chatId } = await delivered();
  const token = server.agentTokens.issue({ workspaceId, agentId: chatId });
  const request = await server.request(
    "POST",
    "/api/bridge/questions",
    { question: "Which color?" },
    { authorization: `Bearer ${token}` },
  );
  const { question } = parse(Type.Object({ question: Question }), await request.json(), "question");
  expect(release("fixture")).toBe(true);
  const waiting = nextJob(chatId, "waiting");
  await post(`/api/attention/questions/${question.id}/answer`, { answer: "Blue" });
  const job = await waiting;
  const ticket = starts.slot("fixture");
  expect(ticket?.state).toBe("queued");
  const retry = nextJob(chatId, "waiting");
  server.services.jobs.retry(job);
  starts.wake("fixture");
  starts.wake("fixture");
  await retry;
  expect(starts.work("fixture")?.pending).toBe(true);
  await stop();
  await boot(1000);
  const send = vi.spyOn(agents.manager(), "prompt");
  const blocked = nextJob(chatId, "waiting");
  const images = [{ mimeType: "image/png", data: FAKE_PNG }];
  expect(
    await post(`/api/agents/${chatId}/prompt`, { message: "Example", whileBusy: "steer", images }),
  ).toEqual({ disposition: "queued" });
  await blocked;
  expect(send).not.toHaveBeenCalled();
  expect(starts.slot("fixture")).toEqual(ticket);
  expect(await starts.reacquire("fixture")).toMatchObject({ status: "started" });
  const first = nextJob(chatId, "done");
  starts.wake("fixture");
  starts.wake("fixture");
  await first;
  await nextJob(chatId, "done");
  expect(send.mock.calls.map((c) => c.slice(1, 4))).toEqual([
    [expect.stringContaining("Answer: Blue"), "followUp", undefined],
    ["Example", "steer", [{ ...images[0], type: "image" }]],
  ]);
});

it("rechecks startup and releases only the user's snapshot after End without restoring coverage", async () => {
  resources.mockImplementationOnce(async () => {
    await control("pause", 1);
    return [];
  });
  const result = await dispatch();
  if (result.status !== "started") throw new Error(result.reason);
  const { chatId, workspaceId, deliveryId } = result;
  await nextJob(chatId, "waiting");
  expect(chats.deliveryPending(deliveryId)).toBe(true);
  const path = "/api/supervision-dispatch/plans/continue";
  expect((await server.request("POST", path, { workspaceId })).status).toBe(409);
  expect((await control("end", 2)).status).toBe(200);
  const token = server.agentTokens.issue({ workspaceId, agentId: chatId });
  expect(
    (
      await server.request(
        "POST",
        path,
        { workspaceId },
        { "x-pi-spore-token": "", authorization: `Bearer ${token}` },
      )
    ).status,
  ).toBe(401);
  const stillHeld = nextJob(chatId, "waiting");
  starts.wake("fixture");
  await stillHeld;
  const sent = nextJob(chatId, "done");
  expect((await server.request("POST", path, { workspaceId })).status).toBe(200);
  await sent;
  expect(chats.deliveryPending(deliveryId)).toBe(false);
  expect(await (await bridge(workspaceId, chatId).coverage()).json()).toBeNull();
  await expect(starts.authority(workspaceId, chatId)).rejects.toMatchObject({
    code: "supervision_denied",
  });
  const later = nextJob(chatId, "waiting");
  expect(await post(`/api/agents/${chatId}/prompt`, { message: "Another prompt" })).toEqual({
    disposition: "queued",
  });
  await later;
  expect(starts.work("fixture")?.pending).toBe(true);
});

function exchange(agentId: string, route: string, body: unknown, key: string, proof?: string) {
  const { workspaceId, role } = chats.get(agentId);
  const token = server.agentTokens.issue({ workspaceId, agentId, readOnly: role === "planner" });
  return server.request("POST", `/api/bridge/${route}`, body, {
    authorization: `Bearer ${token}`,
    "idempotency-key": key,
    ...(proof && { "x-spore-evidence": proof }),
  });
}

async function replace(agentId: string) {
  const { workspaceId } = chats.get(agentId);
  await chats.stop(agentId);
  expect(
    (
      await server.request("POST", "/api/agents/chats", {
        workspaceId,
        kind: "worker",
        model: "spore/auto",
      })
    ).status,
  ).toBe(201);
  return (await chats.activeWorker(workspaceId)).id;
}

const launch = (id: string) => join(scratch, `${id}.launch`);
const proof = (id: string): string =>
  JSON.parse(readFileSync(launch(id), "utf8")).env.PI_SPORE_EVIDENCE_KEY;

async function inquiringPlanner() {
  chats.addLaunchContext(({ id }) => ({ env: { FAKE_PI_RECORD: launch(id) } }));
  const projectId = cards.get(cardId).projectId as string;
  const planner = await chats.activeWorker((await workspaces.planner(projectId)).id);
  await post(`/api/agents/${planner.id}/prompt`, { message: "Check status" });
  return {
    planner,
    projectId,
    inquire: (body: unknown, key = "ask") =>
      exchange(planner.id, "workspace-inquiries", body, key, proof(planner.id)),
  };
}

async function ordinaryChats() {
  const { planner, projectId, inquire } = await inquiringPlanner();
  const { workspace } = await workspaces.create({
    projectId,
    name: "Contrast",
    isolation: "in-place",
  });
  return { planner, workspace, worker: await chats.activeWorker(workspace.id), inquire };
}

it("deduplicates an ordinary clarification and recovers its sourced reply only for the original planner", async () => {
  const { planner, workspace, worker, inquire } = await ordinaryChats();
  const body = { workspaceId: workspace.id, kind: "clarification", question: "Which check ran?" };
  expect((await exchange(planner.id, "workspace-inquiries", body, "helper")).status).toBe(403);
  const sent = nextJob(worker.id, "done");
  const send = vi.spyOn(agents.manager(), "prompt");
  const receipt = parse(ProjectQuestionReceipt, await (await inquire(body)).json(), "inquiry");
  await sent;
  expect(await (await inquire(body, "duplicate")).json()).toEqual(receipt);
  expect((await inquire({ workspaceId: workspace.id, kind: "status" }, "another")).status).toBe(
    409,
  );
  expect(send.mock.calls.map((call) => call.slice(0, 2))).toEqual([
    [worker.id, expect.stringContaining(body.question)],
  ]);
  const reply = {
    requestId: receipt.requestId,
    answer: "Contrast passed",
    source: "Contrast test report",
  };
  const respond = (key: string, credential?: string) =>
    exchange(worker.id, "assigned-replies", reply, key, credential);
  expect((await respond("helper")).status).toBe(403);
  expect((await respond("wrong", proof(planner.id))).status).toBe(403);
  server.services.jobs.stop();
  const answer = await (await respond("reply", proof(worker.id))).json();
  expect(answer).toEqual({ requestId: receipt.requestId, state: "answered" });
  expect(await (await respond("reply", proof(worker.id))).json()).toEqual(answer);
  expect(await (await inquire(body, "duplicate")).json()).toEqual(receipt);
  await stop();
  await boot(1000);
  await vi.waitFor(async () => {
    const echo = (await chats.handoff(planner.id)).lastText;
    expect(echo).toContain(receipt.requestId);
    expect(echo).toContain(reply.source);
  });
});

it("rechecks parent proof and both chats before replaying ordinary inquiry and reply receipts", async () => {
  const { planner, workspace, worker, inquire } = await ordinaryChats();
  const body = { workspaceId: workspace.id, kind: "status" };
  const sent = nextJob(worker.id, "done");
  const receipt = parse(ProjectQuestionReceipt, await (await inquire(body)).json(), "inquiry");
  await sent;
  expect((await exchange(planner.id, "workspace-inquiries", body, "ask")).status).toBe(403);
  expect((await inquire({ ...body, workspaceId: planner.workspaceId })).status).toBe(422);
  expect(await (await inquire(body, "duplicate")).json()).toEqual(receipt);
  const reply = (credential?: string, answer = "Ready") =>
    exchange(
      worker.id,
      "assigned-replies",
      { requestId: receipt.requestId, answer, source: "Checks" },
      "reply",
      credential,
    );
  const delivered = nextJob(planner.id, "done");
  const key = proof(worker.id);
  expect((await reply(key)).status).toBe(200);
  await delivered;
  expect((await reply()).status).toBe(403);
  expect((await reply(proof(planner.id))).status).toBe(403);
  expect((await reply(key, "Changed")).status).toBe(422);
  expect((await reply(key)).status).toBe(200);
  await replace(planner.id);
  expect((await reply(key)).status).toBe(409);
  expect((await inquire(body)).status).toBe(403);
});

it("fails ordinary inquiries visibly instead of redirecting either end after a switch or close", async () => {
  const { planner, workspace, worker, inquire } = await ordinaryChats();
  const status = { workspaceId: workspace.id, kind: "status" };
  const first = nextJob(worker.id, "done");
  const receipt = parse(ProjectQuestionReceipt, await (await inquire(status)).json(), "inquiry");
  await first;
  await chats.stop(worker.id);
  expect((await server.request("POST", `/api/agents/${worker.id}/close`)).status).toBe(200);
  const replacement = (await chats.activeWorker(workspace.id)).id;
  expect((await inquire(status)).status).toBe(409);
  const second = nextJob(replacement, "done");
  const next = parse(
    ProjectQuestionReceipt,
    await (await inquire(status, "second")).json(),
    "inquiry",
  );
  await second;
  const reply = (requestId: string) =>
    exchange(
      replacement,
      "assigned-replies",
      { requestId, answer: "Ready", source: "Checks" },
      requestId,
      proof(replacement),
    );
  expect((await reply(receipt.requestId)).status).toBe(409);
  const send = vi.spyOn(agents.manager(), "prompt");
  await replace(planner.id);
  expect((await reply(next.requestId)).status).toBe(409);
  expect(
    (await homeItems()).filter((item) => item.kind === "notice").map((item) => item.id),
  ).toEqual(expect.arrayContaining([receipt.requestId, next.requestId]));
  expect(send).not.toHaveBeenCalled();
});

it("refuses ordinary inquiries on a reserved workspace through a hold and pause", async () => {
  const { workspaceId, chatId } = await delivered();
  const { inquire } = await inquiringPlanner();
  const status = { workspaceId, kind: "status" };
  expect((await inquire(status)).status).toBe(409);
  const existingId = await ask(workspaceId, chatId);
  await exchanges.ensureDecision(
    { projectId: workspaces.get(workspaceId).projectId, cardId, versionId, issueId: existingId },
    { existingId },
  );
  expect((await inquire(status, "held")).status).toBe(409);
  expect((await control("pause", 1)).status).toBe(200);
  expect((await inquire(status, "paused")).status).toBe(409);
  expect(starts.work("fixture")?.pending).toBe(false);
});

it("reacquires a slot for one assigned clarification through handover and restart without transferring authority", async () => {
  const { workspaceId, chatId } = await delivered();
  const planner = await workspaces.planner(workspaces.get(workspaceId).projectId);
  const first = (await chats.activeWorker(planner.id)).id;
  const inquiry = {
    versionId,
    cardId,
    kind: "clarification",
    question: "Which contrast check ran?",
  };
  const inquire = (key: string) => exchange(first, "assigned-inquiries", inquiry, key);
  expect(release("fixture")).toBe(true);
  const held = nextJob(chatId, "waiting");
  const receipt = parse(ProjectQuestionReceipt, await (await inquire("ask")).json(), "inquiry");
  await held;
  expect(await (await inquire("duplicate")).json()).toEqual(receipt);
  const replacement = await replace(chatId);
  await nextJob(replacement, "waiting");
  await schedule();
  const send = vi.spyOn(agents.manager(), "prompt");
  await reconciled(() => settled("fixture"));
  expect(send.mock.calls.map(([id, message]) => [id, message])).toEqual([
    [replacement, expect.stringContaining(inquiry.question)],
  ]);
  expect((await bridge(workspaceId, replacement).coverage()).status).toBe(403);
  const current = await replace(first);
  const { requestId } = receipt;
  const reply = (agent: string, key: string) =>
    exchange(
      agent,
      "assigned-replies",
      { requestId, answer: "Contrast passed", source: "Test report" },
      key,
    );
  expect((await reply(chatId, "old")).status).toBe(403);
  const result = nextJob(current, "done");
  const answered = { requestId, state: "answered" };
  expect(await (await reply(replacement, "reply")).json()).toEqual(answered);
  await result;
  expect(send.mock.calls.at(-1)?.slice(0, 2)).toEqual([
    current,
    expect.stringContaining("Test report"),
  ]);
  expect(await (await reply(replacement, "reply")).json()).toEqual(answered);
  expect((await reply(replacement, "another")).status).toBe(409);
  await replace(replacement);
  expect(await (await reply(replacement, "reply")).json()).toEqual(answered);
  expect((await reply(replacement, "fresh")).status).toBe(403);
  expect(send).toHaveBeenCalledTimes(2);
});

async function homeItems() {
  const response = await server.request("GET", "/api/attention/inbox");
  return parse(Inbox, await response.json(), "inbox").items;
}

async function homeQuestions() {
  return (await homeItems()).flatMap((item) => (item.kind === "question" ? [item.question] : []));
}

it("keeps linked questions and approvals actionable and scoped after their chat is deleted", async () => {
  const audit = await audits();
  versionId = audit.versionId;
  const root = audit.sources[0] as string;
  authorize(versionId, [{ cardId: root }, { cardId, reference: "dependent" }]);
  const { workspaceId, chatId } = await delivered();
  const member = { projectId: audit.project.id, versionId, cardId: root };
  const binding = { ...member, workspaceId };
  const question = await ask(workspaceId, chatId);
  await audit.write(workspaceId, "Audit report");
  const { approvalId } = await evidence.submit(binding, "audit.md", "submit");
  const link = (existingId: string) =>
    exchanges.ensureDecision({ ...member, issueId: existingId }, { existingId });
  await link(question);
  await link(approvalId);
  await chats.stop(chatId);
  expect((await server.request("POST", `/api/agents/${chatId}/close`, {})).status).toBe(200);
  await stop();
  writeFileSync(join(scratch, "home", "settings.json"), JSON.stringify({ retention: { days: 1 } }));
  await boot(200_000_000);
  expect(() => chats.get(chatId)).toThrow();
  expect(await link(question)).toEqual({ id: question, state: "open" });
  expect(await link(approvalId)).toEqual({ id: approvalId, state: "open" });
  expect((await homeItems()).map((item) => item.kind)).toEqual(["approval", "question"]);
  const dependentGate = async () => (await starts.currentWork(versionId))?.members[1]?.decisionId;
  expect(await dependentGate()).toBe(approvalId);
  expect(
    (await server.request("POST", `/api/attention/approvals/${approvalId}/approve`, {})).status,
  ).toBe(200);
  expect((await evidence.verifyAcceptance(binding)).ok).toBe(true);
  expect(await dependentGate()).toBe(question);
  await post(`/api/attention/questions/${question}/answer`, { answer: "Blue" });
  expect(await link(question)).toEqual({ id: question, state: "answered", answer: "Blue" });
  expect(await link(approvalId)).toEqual({ id: approvalId, state: "approved" });
});

it.each(["ended", "revoked"])(
  "keeps new consultations origin-bound after supervision is %s",
  async (state) => {
    const { workspaceId, chatId } = await delivered();
    const { projectId } = workspaces.get(workspaceId);
    const planner = await chats.activeWorker((await workspaces.planner(projectId)).id);
    if (state === "ended") expect((await control("end", 1)).status).toBe(200);
    else activate(false);
    const sent = nextJob(planner.id, "done");
    const response = await exchange(
      chatId,
      "project-questions",
      { question: "Which color?", scope: "Contrast" },
      "ordinary",
    );
    const { requestId } = parse(ProjectQuestionReceipt, await response.json(), "ask");
    await sent;
    await replace(chatId);
    const answer = await exchange(
      planner.id,
      "project-answers",
      {
        requestId,
        kind: "escalate",
        question: "Which color?",
        reason: "Two choices meet the guide.",
        options: ["Blue", "Green"],
        recommended: 0,
      },
      "answer",
    );
    expect(answer.status).toBe(200);
    expect(await homeQuestions()).toMatchObject([{ agentId: chatId }]);
  },
);

it("keeps one supervised decision through closure, retention and handover without reviving revoked work", async () => {
  const { workspaceId, chatId } = await delivered();
  const { projectId } = workspaces.get(workspaceId);
  const planner = await chats.activeWorker((await workspaces.planner(projectId)).id);
  const sent = nextJob(planner.id, "done");
  const asked = await exchange(
    chatId,
    "project-questions",
    {
      question: "Internal question",
      scope: "Private instructions",
      disposition: "conflict",
    },
    "ask",
  );
  const { requestId } = parse(ProjectQuestionReceipt, await asked.json(), "ask");
  await sent;
  const escalation = {
    requestId,
    kind: "escalate",
    question: "Which color should we use?",
    reason: "The mockup and the guide disagree.",
    options: ["Keep blue", "Review green"],
    recommended: 0,
  };
  expect((await exchange(planner.id, "project-answers", escalation, "missing")).status).toBe(400);
  const file = () =>
    exchange(planner.id, "project-answers", { ...escalation, tried: "Checked the guide." }, "file");
  const receipt = parse(ProjectQuestionReceipt, await (await file()).json(), "answer");
  if (receipt.state !== "escalated") throw new Error("Expected a Home decision");
  const id = receipt.homeQuestionId;
  const issue = { projectId, versionId, cardId, issueId: "related" };
  expect(await exchanges.ensureDecision(issue, { existingId: id })).toEqual({ id, state: "open" });
  await chats.stop(chatId);
  expect((await server.request("POST", `/api/agents/${chatId}/close`, {})).status).toBe(200);
  expect(await homeQuestions()).toMatchObject([{ id }]);
  await stop();
  writeFileSync(join(scratch, "home", "settings.json"), JSON.stringify({ retention: { days: 1 } }));
  await boot(200_000_000);
  expect(() => chats.get(chatId)).toThrow();
  expect(await (await file()).json()).toEqual(receipt);
  const replacement = await chats.activeWorker(workspaceId, { model: "spore/auto" });
  const open = await homeQuestions();
  expect(open).toMatchObject([
    { id, agentId: replacement.id, recommended: 0, choices: escalation.options },
  ]);
  expect(open[0]?.question).toBe(
    [
      escalation.question,
      `Held: [Improve contrast](#/board/${cardId})   Can continue: None confirmed`,
      escalation.reason,
      "Tried: Checked the guide.",
      `[Project Agent](#/project-agents/${projectId}) · Answering does not approve work or PRs.`,
    ].join("\n\n"),
  );
  activate(false);
  const answer = () =>
    server.request("POST", `/api/attention/questions/${id}/answer`, { answer: "Keep blue" });
  expect((await answer()).status).toBe(200);
  expect((await answer()).status).toBe(409);
  expect(exchanges.decision(issue)).toEqual({ id, state: "answered", answer: "Keep blue" });
  expect(starts.work("fixture")?.pending).toBe(false);
  expect((await bridge(workspaceId, replacement.id).coverage()).status).toBe(403);
});

async function escalateConflict() {
  const { workspaceId, chatId } = await delivered();
  const { projectId } = workspaces.get(workspaceId);
  const planner = await chats.activeWorker((await workspaces.planner(projectId)).id);
  const sent = nextJob(planner.id, "done");
  const ask = await exchange(
    chatId,
    "project-questions",
    {
      question: "Which guide applies?",
      scope: "Contrast",
      disposition: "conflict",
    },
    "ask",
  );
  const { requestId } = parse(ProjectQuestionReceipt, await ask.json(), "ask");
  await sent;
  const reply = await exchange(
    planner.id,
    "project-answers",
    {
      requestId,
      kind: "escalate",
      question: "Which guide applies?",
      reason: "The guides disagree.",
      tried: "Compared both guides.",
      options: ["Current guide", "Revisit scope"],
      recommended: 0,
    },
    "escalate",
  );
  const receipt = parse(ProjectQuestionReceipt, await reply.json(), "answer");
  if (receipt.state !== "escalated") throw new Error("Expected a Home decision");
  await schedule();
  await reconciled(() => !starts.slot("fixture"));
  return { id: receipt.homeQuestionId, chatId, workspaceId };
}

const clarification = "supervision-dispatch.clarify";

function deferReport() {
  const started = Promise.withResolvers<string>();
  const reply = Promise.withResolvers<string>();
  const turn = vi.spyOn(chats, "clarify").mockImplementationOnce((_agent, message) => {
    started.resolve(message.split("\n")[0]?.slice("Prompt ID: ".length) ?? "");
    return reply.promise;
  });
  return { turn, started: started.promise, reply: reply.resolve };
}

it("requests an isolated resolution for an answered conflict even without a board change", async () => {
  const { id, chatId, workspaceId } = await escalateConflict();
  const send = vi.spyOn(agents.manager(), "prompt");
  const { turn, reply } = deferReport();
  const waiting = nextJob(chatId, "waiting");
  chats.deliver(chatId, "Earlier input");
  await waiting;
  await post(`/api/attention/questions/${id}/answer`, { answer: "Current guide" });
  await drained();
  expect(send).not.toHaveBeenCalled();
  expect((await bridge(workspaceId, chatId).start()).status).toBe(403);
  const jobs = server.services.jobs.list({ kind: clarification, key: "fixture" });
  expect(jobs).toHaveLength(1);
  expect(starts.slot("fixture")?.state).toBe("active");
  const promptId = jobs[0]?.id;
  reply(JSON.stringify({ promptId, reason: "The current guide covers contrast", source: id }));
  await reconciled(() => settled("fixture"));
  expect(turn).toHaveBeenCalledExactlyOnceWith(
    chatId,
    expect.stringContaining(`Prompt ID: ${promptId}`),
    expect.any(Function),
  );
  expect(turn.mock.calls[0]?.[1]).toContain("Answer: Current guide");
  expect(send.mock.calls.map(([, message]) => message)).toEqual([
    "Earlier input",
    expect.stringContaining("Current guide"),
  ]);
  expect((await bridge(workspaceId, chatId).coverage()).status).toBe(200);
});

it("rejects a stale resolution across handover and keeps a reply without a source held across restart", async () => {
  const { id, chatId } = await escalateConflict();
  const { turn, reply, started } = deferReport();
  turn.mockImplementationOnce(async (_, message) => {
    const promptId = message.split("\n")[0]?.slice("Prompt ID: ".length);
    return JSON.stringify({ promptId, reason: "Resolved" });
  });
  await post(`/api/attention/questions/${id}/answer`, { answer: "Current guide" });
  const promptId = await started;
  const replacement = await replace(chatId);
  reply(JSON.stringify({ promptId, reason: "Resolved", source: id }));
  await reconciled(
    () => turn.mock.calls.length === 2 && starts.slot("fixture")?.state === "waiting",
  );
  expect(turn.mock.calls.map(([agent]) => agent)).toEqual([chatId, replacement]);
  await schedule(2000);
  const retry = vi.spyOn(chats, "clarify");
  await drained();
  expect(retry).not.toHaveBeenCalled();
  expect((await starts.currentWork(versionId))?.members[0]?.decisionId).toBe(id);
});

it("cannot use a resolution report to clear a scope failure observed during the turn", async () => {
  const { id } = await escalateConflict();
  const send = vi.spyOn(agents.manager(), "prompt");
  const { reply, started } = deferReport();
  await post(`/api/attention/questions/${id}/answer`, { answer: "Current guide" });
  const promptId = await started;
  const edit = (body: string) => server.request("PATCH", `/api/kanban/cards/${cardId}`, { body });
  await edit("Changed scope");
  await drained();
  reply(JSON.stringify({ promptId, reason: "Resolved", source: id }));
  await reconciled(() => starts.slot("fixture")?.state === "waiting");
  expect(send).not.toHaveBeenCalled();
  await edit("");
  await reconciled(() => settled("fixture"));
  expect(send).toHaveBeenCalledTimes(1);
  expect(server.services.jobs.list({ kind: clarification })).toHaveLength(1);
});

it("keeps an answered adviser escalation on the same issue until live scope recovers", async () => {
  const { chatId, id } = await escalateConflict();
  const edit = (body: string) => server.request("PATCH", `/api/kanban/cards/${cardId}`, { body });
  const send = vi.spyOn(agents.manager(), "prompt");
  const waiting = nextJob(chatId, "waiting");
  const clarified = nextJob("fixture", "done", clarification);
  await post(`/api/attention/questions/${id}/answer`, { answer: "Current guide" });
  await waiting;
  await clarified;
  await drained();
  expect((await starts.currentWork(versionId))?.members[0]?.decisionId).toBe(id);
  expect(starts.slot("fixture")?.state).toBe("waiting");
  expect(send).not.toHaveBeenCalled();
  await schedule(2000);
  const resumed = vi.spyOn(agents.manager(), "prompt");
  await drained();
  expect(starts.slot("fixture")?.state).toBe("waiting");
  await edit("Changed scope");
  await drained();
  expect(server.services.jobs.list({ kind: clarification })).toHaveLength(1);
  expect(await homeQuestions()).toEqual([]);
  expect(resumed).not.toHaveBeenCalled();
  await edit("");
  await reconciled(() => settled("fixture"));
  expect(resumed.mock.calls.map(([id]) => id)).toEqual([chatId]);
  await control("end", 1);
});

it("settles a pending consultation once when Home takes over and routes its answer through the lease", async () => {
  const { workspaceId, chatId } = await delivered();
  const { projectId } = workspaces.get(workspaceId);
  const planner = await chats.activeWorker((await workspaces.planner(projectId)).id);
  const sent = nextJob(planner.id, "done");
  const ask = await exchange(
    chatId,
    "project-questions",
    { question: "Internal question", scope: "Private notes" },
    "ask",
  );
  const { requestId } = parse(ProjectQuestionReceipt, await ask.json(), "ask");
  await sent;
  const issue = { projectId, versionId, cardId, issueId: requestId };
  const { id } = await exchanges.ensureDecision(issue, { cause: "delivery" });
  const late = await exchange(
    planner.id,
    "project-answers",
    {
      requestId,
      kind: "sourced",
      answer: "Blue",
      sources: ["Guide"],
    },
    "late",
  );
  expect(late.status).toBe(409);
  expect(await homeQuestions()).toMatchObject([{ id }]);
  const replacement = await replace(chatId);
  expect(release("fixture")).toBe(true);
  const held = nextJob(replacement, "waiting");
  await post(`/api/attention/questions/${id}/answer`, { answer: "Check the guide" });
  await held;
  await schedule();
  const send = vi.spyOn(agents.manager(), "prompt");
  await reconciled(() => settled("fixture"));
  expect(send.mock.calls.map(([id, message]) => [id, message])).toEqual([
    [replacement, expect.stringContaining("Check the guide")],
  ]);
});

async function beforeDispatch(limit = 1) {
  const other = await addCard(cards.get(cardId).projectId as string, "Independent");
  const audit = await audits([other]);
  versionId = audit.versionId;
  const root = audit.sources[0] as string;
  authorize(
    versionId,
    [{ cardId: root }, { cardId, reference: "dependent" }, { cardId: other, reference: "other" }],
    limit,
  );
  const issue = { projectId: audit.project.id, versionId, cardId: root, issueId: "blocked-once" };
  return { issue, root, other };
}

it("reuses an exact planner decision before dispatch without holding unrelated work", async () => {
  const { issue, root, other } = await beforeDispatch(2);
  const planner = await workspaces.planner(issue.projectId);
  const id = await ask(planner.id, (await chats.activeWorker(planner.id)).id);
  expect((await starts.currentWork(versionId))?.next).toEqual([]);
  expect(await exchanges.ensureDecision(issue, { existingId: id })).toEqual({ id, state: "open" });
  await stop();
  await boot(1000);
  expect(await exchanges.ensureDecision(issue, { cause: "scope" })).toEqual({ id, state: "open" });
  expect(await homeQuestions()).toMatchObject([{ id }]);
  const work = await starts.currentWork(versionId);
  expect(work?.members.map((m) => m.decisionId)).toEqual([id, id, undefined]);
  expect(work?.next).toEqual([other]);
  await schedule(2000);
  await reconciled(() => settled("other"));
  const sent = nextJob((await chats.activeWorker(planner.id)).id, "done");
  await post(`/api/attention/questions/${id}/answer`, { answer: "Review" });
  await sent;
  await drained();
  expect(cards.get(root).workspaceId).toBeUndefined();
  expect((await starts.currentWork(versionId))?.members.map((m) => m.decisionId)).toEqual([
    id,
    id,
    undefined,
  ]);
  await control("end", 1);
});

it("scopes a server decision before dispatch to the affected path and records an answer without a chat turn", async () => {
  const { issue, root, other } = await beforeDispatch();
  const ensure = () => exchanges.ensureDecision(issue, { cause: "evidence" });
  const decision = await ensure();
  await stop();
  await boot(1000);
  expect(await ensure()).toEqual(decision);
  const open = await homeQuestions();
  expect(open).toMatchObject([{ id: decision.id, recommended: 0 }]);
  expect(open[0]?.question).toContain(
    `Held: [Contrast audit](#/board/${root}) → [Improve contrast](#/board/${cardId})   Can continue: [Independent](#/board/${other})`,
  );
  expect((await starts.currentWork(versionId))?.members.map((m) => m.decisionId)).toEqual([
    decision.id,
    decision.id,
    undefined,
  ]);
  const send = vi.spyOn(chats, "deliver");
  const assigned = vi.spyOn(chats, "deliverAssigned");
  await post(`/api/attention/questions/${decision.id}/answer`, { answer: "Review" });
  expect(await ensure()).toEqual({ id: decision.id, state: "answered", answer: "Review" });
  expect(send).not.toHaveBeenCalled();
  expect(assigned).not.toHaveBeenCalled();
});

it("holds assigned advice across a switch and rejects foreign and revoked replies", async () => {
  const { workspaceId, chatId } = await delivered();
  const planner = await workspaces.planner(workspaces.get(workspaceId).projectId);
  const adviser = (await chats.activeWorker(planner.id)).id;
  const question = nextJob(adviser, "done");
  const response = await exchange(
    chatId,
    "project-questions",
    { question: "Which color?", scope: "Contrast" },
    "ask",
  );
  const { requestId } = parse(ProjectQuestionReceipt, await response.json(), "question");
  await question;
  const reply = (key: string) =>
    exchange(
      adviser,
      "project-answers",
      { requestId, kind: "reversible", answer: "Blue", reason: "Local token" },
      key,
    );
  const path = join(scratch, "other");
  execFileSync("git", ["init", "-q", "-b", "main", path]);
  const { project } = parse(
    Type.Object({ project: Project }),
    await post("/api/projects", { path }),
    "project",
  );
  const foreign = await chats.activeWorker((await workspaces.planner(project.id)).id);
  expect(
    (
      await exchange(
        foreign.id,
        "assigned-inquiries",
        { versionId, cardId, kind: "status" },
        "foreign",
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await exchange(
        foreign.id,
        "project-answers",
        { requestId, kind: "sourced", answer: "Green", sources: ["Chart"] },
        "reply",
      )
    ).status,
  ).toBe(404);
  const replacement = await replace(chatId);
  const send = vi.spyOn(agents.manager(), "prompt");
  activate(false);
  expect((await reply("revoked")).status).toBe(403);
  activate(true);
  expect(release("fixture")).toBe(true);
  const held = nextJob(replacement, "waiting");
  expect((await reply("current")).status).toBe(200);
  await held;
  expect(send).not.toHaveBeenCalled();
  await schedule();
  const resume = vi.spyOn(agents.manager(), "prompt");
  await reconciled(() => settled("fixture"));
  expect(resume.mock.calls.map(([id, message]) => [id, message])).toEqual([
    [replacement, expect.stringContaining("Local token")],
  ]);
});

it("holds a status inquiry revoked during startup and never treats its receipt as a delivered question", async () => {
  const { workspaceId, chatId } = await delivered();
  await chats.stop(chatId);
  const planner = await workspaces.planner(workspaces.get(workspaceId).projectId);
  const adviser = (await chats.activeWorker(planner.id)).id;
  resources.mockImplementationOnce(async () => {
    activate(false);
    return [];
  });
  const waiting = nextJob(chatId, "waiting");
  const status = { versionId, cardId, kind: "status" };
  const response = await exchange(adviser, "assigned-inquiries", status, "status");
  const receipt = parse(ProjectQuestionReceipt, await response.json(), "inquiry");
  await waiting;
  expect(starts.work("fixture")?.pending).toBe(true);
  expect(chats.get(chatId).deliveryError).toBeUndefined();
  expect(await (await exchange(adviser, "assigned-inquiries", status, "status")).json()).toEqual(
    receipt,
  );
  activate(true);
  const result = await exchange(
    chatId,
    "assigned-replies",
    { requestId: receipt.requestId, answer: "Ready", source: "Report" },
    "early",
  );
  expect(result.status).toBe(409);
});

it("rejects a reply when the inbound inquiry delivery is missing", async () => {
  const { workspaceId, chatId } = await delivered();
  const planner = await workspaces.planner(workspaces.get(workspaceId).projectId);
  const adviser = (await chats.activeWorker(planner.id)).id;
  server.services.jobs.stop();
  const response = await exchange(
    adviser,
    "assigned-inquiries",
    { versionId, cardId, kind: "status" },
    "inquiry",
  );
  const { requestId } = parse(ProjectQuestionReceipt, await response.json(), "inquiry");
  const stored = server.store.get<{ delivery_id: string }>(
    "SELECT delivery_id FROM attention_project_questions WHERE id = ?",
    requestId,
  );
  if (!stored?.delivery_id) throw new Error("Missing inquiry delivery");
  chats.dropDeliveries(chatId);
  expect(chats.deliveryPending(stored.delivery_id)).toBe(false);
  const reply = await exchange(
    chatId,
    "assigned-replies",
    { requestId, answer: "Ready", source: "Report" },
    "reply",
  );
  expect(reply.status).toBe(409);
  expect(await reply.json()).toMatchObject({ error: { code: "assignment_changed" } });
  expect(
    server.store.get<{ state: string; outbound: string | null }>(
      "SELECT state, outbound FROM attention_project_questions WHERE id = ?",
      requestId,
    ),
  ).toMatchObject({ state: "pending", outbound: null });
});

it("requeues an assigned reply when its delivery is dropped before restart", async () => {
  const { workspaceId, chatId } = await delivered();
  const planner = await workspaces.planner(workspaces.get(workspaceId).projectId);
  const adviser = (await chats.activeWorker(planner.id)).id;
  const questionSent = nextJob(adviser, "done");
  const response = await exchange(
    chatId,
    "project-questions",
    { question: "Which color?", scope: "Contrast" },
    "ask",
  );
  const { requestId } = parse(ProjectQuestionReceipt, await response.json(), "question");
  await questionSent;
  server.services.jobs.stop();
  expect(
    (
      await exchange(
        adviser,
        "project-answers",
        { requestId, kind: "reversible", answer: "Blue", reason: "Local token" },
        "answer",
      )
    ).status,
  ).toBe(200);
  const stored = server.store.get<{ delivery_id: string; outbound: string }>(
    "SELECT delivery_id, outbound FROM attention_project_questions WHERE id = ?",
    requestId,
  );
  if (!stored?.delivery_id || !stored.outbound) throw new Error("Missing assigned reply");
  const oldDelivery = stored.delivery_id;
  chats.dropDeliveries(chatId);
  expect(chats.deliveryPending(oldDelivery)).toBe(false);
  await stop();
  await boot(1000);
  const current = server.store.get<{ delivery_id: string; outbound: string }>(
    "SELECT delivery_id, outbound FROM attention_project_questions WHERE id = ?",
    requestId,
  );
  if (!current?.delivery_id || !current.outbound) throw new Error("Missing assigned reply");
  expect(current.delivery_id).not.toBe(oldDelivery);
  const requeued = server.store.get<{ message: string }>(
    "SELECT message FROM agents_deliveries WHERE id = ?",
    current.delivery_id,
  );
  expect(requeued?.message).toBe(current.outbound);
  expect(requeued?.message).toContain("Blue");
});

it("cancels a planner delivery when its assigned workspace is deleted", async () => {
  const { workspaceId, chatId } = await delivered();
  const planner = await workspaces.planner(workspaces.get(workspaceId).projectId);
  await chats.activeWorker(planner.id);
  writeFileSync(
    join(scratch, "home", "settings.json"),
    JSON.stringify({ retention: { days: 30 } }),
  );
  await stop();
  const intervals = vi.spyOn(globalThis, "setInterval");
  await boot(1000);
  const sweep = intervals.mock.calls.find(([, ms]) => ms === 86_400_000)?.[0];
  intervals.mockRestore();
  if (typeof sweep !== "function") throw new Error("Missing retention sweep");
  server.services.jobs.stop();
  const response = await exchange(
    chatId,
    "project-questions",
    { question: "Which color?", scope: "Contrast" },
    "ask",
  );
  const { requestId } = parse(ProjectQuestionReceipt, await response.json(), "question");
  const stored = server.store.get<{ delivery_id: string }>(
    "SELECT delivery_id FROM attention_project_questions WHERE id = ?",
    requestId,
  );
  if (!stored?.delivery_id) throw new Error("Missing planner delivery");
  const plannerDelivery = stored.delivery_id;
  expect(chats.deliveryPending(plannerDelivery)).toBe(true);
  server.store.run(
    "UPDATE workspaces_workspaces SET state = 'archived', archived_at = 0 WHERE id = ?",
    workspaceId,
  );
  sweep();
  await vi.waitFor(() =>
    expect(
      server.store.get("SELECT 1 FROM workspaces_workspaces WHERE id = ?", workspaceId),
    ).toBeUndefined(),
  );
  server.services.jobs.stop();
  expect(
    server.store.get("SELECT 1 FROM attention_project_questions WHERE id = ?", requestId),
  ).toBeUndefined();
  expect(
    server.store.get("SELECT 1 FROM agents_deliveries WHERE id = ?", plannerDelivery),
  ).toBeUndefined();
  expect(chats.deliveryPending(plannerDelivery)).toBe(false);
});

function nextDialog(agentId: string) {
  return new Promise<void>((resolve) =>
    chats.onChange((id, change) => {
      if (id === agentId && change === "dialog") resolve();
    }),
  );
}

it("releases assigned ownership when a queued ordinary dialog takes over the replacement", async () => {
  const { workspaceId, chatId } = await delivered();
  const replacement = await replace(chatId);
  const copy = workspaces.get(workspaceId);
  const planner = await chats.activeWorker((await workspaces.planner(copy.projectId)).id);
  const gate = join(copy.path, ".fake-pi-hold-delta");
  writeFileSync(gate, "");
  const started = new Promise<void>((resolve) =>
    chats.onChange((id, change) => {
      if (id === replacement && change === "status" && chats.get(id).status === "busy") resolve();
    }),
  );
  const sent = nextJob(replacement, "done");
  const response = await exchange(
    planner.id,
    "assigned-inquiries",
    { versionId, cardId, kind: "status" },
    "status",
  );
  expect(response.status).toBe(201);
  await Promise.all([sent, started]);
  expect(starts.work("fixture")).toEqual({ busy: true, pending: false });
  const dialog = nextDialog(replacement);
  const queued = nextJob(replacement, "done");
  chats.deliver(replacement, "/dialog");
  await queued;
  rmSync(gate);
  await dialog;
  expect(starts.work("fixture")).toEqual({ busy: false, pending: false });
});

it("preserves a held inquiry's return ticket across revocation, refresh and restart", async () => {
  await pair();
  const a = await delivered();
  release("fixture");
  const b = await delivered("second");
  const planner = await workspaces.planner(workspaces.get(a.workspaceId).projectId);
  const held = nextJob(a.chatId, "waiting");
  await exchange(
    (await chats.activeWorker(planner.id)).id,
    "assigned-inquiries",
    { versionId, cardId, kind: "status" },
    "status",
  );
  await held;
  const ticket = starts.slot("fixture")?.ticket;
  activate(false);
  await ask(b.workspaceId, b.chatId);
  expect(starts.work("fixture")?.pending).toBe(true);
  await schedule();
  await reconciled(() => !starts.slot("second") && exceptionOpen());
  expect(starts.slot("fixture")).toEqual({ state: "waiting", ticket });
  const [lost] = await homeQuestions();
  if (!lost) throw new Error("Missing authority decision");
  activate(true);
  await addCard(workspaces.get(a.workspaceId).projectId, "Refresh");
  await reconciled(() => true);
  expect(starts.work("fixture")?.pending).toBe(true);
  await post(`/api/attention/questions/${lost.id}/answer`, { answer: "Check again" });
  await reconciled(() => settled("fixture"));
  expect(starts.slot("fixture")).toEqual({ state: "active", ticket });
});

it("does not count a replacement's ordinary dialog and follow-up against an active lease", async () => {
  const { chatId } = await delivered();
  const replacement = await replace(chatId);
  const dialog = nextDialog(replacement);
  await post(`/api/agents/${replacement}/prompt`, { message: "/dialog" });
  await dialog;
  const sent = nextJob(replacement, "done");
  chats.deliver(replacement, "Manual follow-up");
  await sent;
  expect(chats.get(replacement).status).toBe("busy");
  expect(starts.slot("fixture")?.state).toBe("active");
  expect(starts.work("fixture")).toEqual({ busy: false, pending: false });
});

it("sends ordinary prompts to a replacement worker without reserving a return", async () => {
  const { workspaceId, chatId } = await delivered();
  await chats.stop(chatId);
  expect(release("fixture")).toBe(true);
  expect(
    (await server.request("POST", "/api/agents/chats", { workspaceId, kind: "worker" })).status,
  ).toBe(201);
  const replacement = await chats.activeWorker(workspaceId);
  expect(await post(`/api/agents/${replacement.id}/prompt`, { message: "Manual work" })).toEqual({
    disposition: "started",
  });
  const sent = nextJob(replacement.id, "done");
  chats.deliver(replacement.id, "Follow up");
  await sent;
  expect(starts.slot("fixture")).toBeUndefined();
});

it("allows Review returns only for a matching open workspace PR", async () => {
  const { workspaceId, chatId } = await delivered();
  const caller = bridge(workspaceId, chatId);
  cards.workChanged(workspaceId, "review", "manual");
  expect((await caller.coverage()).status).toBe(403);
  const pr = {
    number: 1,
    url: "https://example.invalid/1",
    title: "Contrast",
    state: "open",
    base: "main",
    line: "wrong",
    draft: false,
    headId: "head",
    review: "none",
    mergeable: "unknown",
  } as const;
  const read = vi.spyOn(prs, "storedOpen").mockReturnValue({ ...pr, checks: [] });
  const held = nextJob(chatId, "waiting");
  const id = chats.deliver(chatId, "Check failed");
  await held;
  expect((await caller.start()).status).toBe(403);
  expect(read).toHaveBeenCalledWith(workspaceId);
  read.mockReturnValue({ ...pr, checks: [], line: onlyCopy().line as string });
  const sent = nextJob(chatId, "done");
  starts.wake("fixture");
  await sent;
  expect(chats.deliveryPending(id)).toBe(false);
  expect((await caller.coverage()).status).toBe(200);
});

it("keeps paused returns through restart and only accepts current user controls until End", async () => {
  const first = await delivered();
  const token = server.agentTokens.issue({ workspaceId: first.workspaceId, agentId: first.chatId });
  expect(
    (await control("pause", 1, { "x-pi-spore-token": "", authorization: `Bearer ${token}` }))
      .status,
  ).toBe(401);
  expect((await control("enable", 1)).status).toBe(400);
  expect((await control("pause", 1)).status).toBe(200);
  expect((await control("resume", 1)).status).toBe(409);
  expect(release("fixture")).toBe(true);
  starts.queueReturn("fixture", true);
  await stop();
  await boot(1000);
  expect(starts.plan(versionId)).toMatchObject({ state: "paused", generation: 2 });
  expect(await starts.reacquire("fixture")).toMatchObject({ status: "held" });
  expect((await control("resume", 2)).status).toBe(200);
  expect(starts.slot("fixture")?.state).toBe("queued");
  await server.request("PATCH", `/api/kanban/cards/${cardId}`, { body: "New scope" });
  expect(await starts.reacquire("fixture")).toMatchObject({
    status: "held",
    reason: expect.stringContaining("scope"),
  });
  await server.request("PATCH", `/api/kanban/cards/${cardId}`, { body: "" });
  expect((await control("end", 3)).status).toBe(200);
  expect((await control("resume", 4)).status).toBe(409);
  expect(starts.plan(versionId)?.state).toBe("ended");
  expect(await dispatch()).toEqual(first);
  expect(await starts.reacquire("fixture")).toMatchObject({
    status: "held",
    reason: expect.stringContaining("authorization"),
  });
  expect(starts.slot("fixture")?.state).toBe("queued");
});

it("rejects work spanning pause and resume during preflight, setup and pipeline admission", async () => {
  let generation = 1;
  async function interrupt() {
    expect((await control("pause", generation++)).status).toBe(200);
    expect((await control("resume", generation++)).status).toBe(200);
  }
  vi.spyOn(evidence, "preflight").mockImplementationOnce(async () => {
    await interrupt();
    return { status: "empty" };
  });
  expect(await dispatch()).toMatchObject({ status: "held" });
  expect(starts.slot("fixture")).toBeUndefined();
  workspaces.afterCopyCreated(async () => {
    await interrupt();
    return undefined;
  });
  expect(await dispatch()).toMatchObject({ status: "held" });
  const copy = onlyCopy();
  expect(chats.inWorkspace(copy.id)).toEqual([]);
  const first = await delivered();
  expect(first.workspaceId).toBe(copy.id);
  const project = await projects.get(copy.projectId);
  vi.spyOn(projects.vcsFor(project), "verifyCheckout").mockImplementationOnce(async () => {
    await interrupt();
    return { ok: true };
  });
  const caller = bridge(copy.id, first.chatId);
  expect((await caller.start()).status).toBe(403);
  expect(pipelines.runsOf(copy.id)).toEqual([]);
  expect((await caller.coverage()).status).toBe(200);
});

it("preserves legacy start and run receipts and holds interrupted copies on upgrade", async () => {
  const home = join(scratch, "legacy");
  const legacy = await createTestServer([], { home });
  const { store } = legacy;
  store.migrate("supervision-dispatch", MIGRATIONS.slice(0, 3));
  function grant(reference: string, cardId: string, slot: number) {
    const raw = JSON.stringify({
      ...terms,
      projectId: "project",
      versionId: "version",
      cardId,
      activeLimit: 2,
      slot,
      bindings: [],
    });
    store.run("INSERT INTO supervision_dispatch_grants VALUES (?, 1, ?)", reference, raw);
    return createHash("sha256").update(raw).digest("hex");
  }
  const grantHash = grant("complete", "a", 1);
  store.run(
    `INSERT INTO supervision_dispatch_claims VALUES
     ('complete', ?, 'a', 'version', 1, 'copy-a', ?, 'chat-a', 'brief-a'),
     ('interrupted', ?, 'b', 'version', 2, 'copy-b', NULL, NULL, NULL)`,
    grantHash,
    JSON.stringify({ updatedAt: 1, head: "head", line: "branch", warnings: [] }),
    grant("interrupted", "b", 2),
  );
  store.run("INSERT INTO supervision_dispatch_runs VALUES ('run-a', ?)", grantHash);
  legacy.close();
  await stop();
  await boot(1000, undefined, home);
  const create = vi.spyOn(workspaces, "create");
  expect(await starts.dispatch("complete")).toEqual({
    status: "started",
    workspaceId: "copy-a",
    chatId: "chat-a",
    deliveryId: "brief-a",
  });
  expect(
    server.store.get("SELECT grantHash FROM supervision_dispatch_runs WHERE runId = 'run-a'"),
  ).toEqual({ grantHash });
  expect(starts.plan("version")).toBeUndefined();
  expect(starts.slot("complete")?.state).toBe("active");
  expect(starts.slot("interrupted")?.state).toBe("active");
  await expect(starts.authority("copy-b", "chat-b")).rejects.toMatchObject({
    code: "supervision_denied",
  });
  expect(await starts.dispatch("interrupted")).toMatchObject({ status: "held" });
  expect(release("interrupted")).toBe(false);
  expect(create).not.toHaveBeenCalled();
});

it("reconciles proven setup after restart and commits one isolated brief and receipt", async () => {
  expect(await starts.dispatch(versionId)).toMatchObject({ status: "held" });
  workspaces.afterCopyCreated(async () => {
    activate(false);
    return undefined;
  });
  expect(await dispatch()).toMatchObject({
    status: "held",
    reason: expect.stringContaining("authorization"),
  });
  const copy = onlyCopy();
  expect(copy).toMatchObject({ isolation: "new", base: "main" });
  expect(chats.inWorkspace(copy.id)).toEqual([]);
  await stop();
  await boot(1000);
  activate(true);
  if (!copy.line) throw new Error("Missing branch");
  execFileSync("git", ["switch", "-q", "--detach"], { cwd: copy.path });
  expect(await dispatch()).toMatchObject({
    status: "held",
    reason: expect.stringContaining("branch"),
  });
  expect(chats.inWorkspace(copy.id)).toEqual([]);
  execFileSync("git", ["switch", "-q", copy.line], { cwd: copy.path });
  const sent = delivery();
  const enqueue = vi.spyOn(chats, "deliver");
  const result = await dispatch();
  expect(result).toMatchObject({ status: "started", workspaceId: copy.id });
  await sent;
  expect(cards.get(cardId)).toMatchObject({ column: "in-progress", workspaceId: copy.id });
  expect(enqueue).toHaveBeenCalledWith(
    expect.any(String),
    expect.stringContaining(versionId),
    expect.objectContaining({ query: expect.stringContaining("Improve contrast") }),
  );
  activate(false);
  expect(await dispatch()).toEqual(result);
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(workspaces.list()).toEqual([copy]);
});

it.each(["failed", "unacknowledged"])(
  "holds %s setup across restart despite an active workspace row",
  async (failure) => {
    if (failure === "failed") {
      workspaces.afterCopyCreated(async () => ({ name: "setup", ok: false, message: "failed" }));
    } else {
      const create = workspaces.create;
      vi.spyOn(workspaces, "create").mockImplementationOnce(async (...args) => {
        await create(...args);
        throw new Error("Stopped before recording setup");
      });
    }
    expect(await dispatch()).toMatchObject({ status: "held" });
    await stop();
    await boot(1000);
    expect(await dispatch()).toMatchObject({
      status: "held",
      reason: expect.stringContaining("interrupted"),
    });
    expect(release("fixture")).toBe(false);
    expect(chats.inWorkspace(onlyCopy().id)).toEqual([]);
    expect(cards.get(cardId)).toMatchObject({ column: "ready" });
  },
);

async function audits(independent: string[] = []) {
  const [project] = await projects.list();
  if (!project) throw new Error("Missing project");
  const projectId = project.id;
  const sources = [
    await addCard(projectId, "Contrast audit"),
    await addCard(projectId, "Focus audit"),
  ];
  const { versionId } = drafts.propose(
    project,
    { key: "audit", hash: "audit" },
    {
      selection: { cardIds: [...sources, cardId, ...independent] },
      activeLimit: 1,
      plans: [
        ...[...independent, ...sources].map((id) => ({
          ...plan(id),
          result: { kind: "non-code" as const, summary: "Audit", base: "main" },
        })),
        {
          ...plan(cardId),
          after: sources.map((id) => ({
            cardId: id,
            kind: "prerequisite",
            reason: "Needs audit",
          })),
        },
      ],
    },
  );
  const write = (id: string, text: string) =>
    artifacts.write({ scope: "workspace", id }, "audit.md", text);
  async function accept(cardId: string, workspaceId: string, key = cardId) {
    const binding = { projectId, cardId, versionId, workspaceId };
    await write(workspaceId, "Original");
    const { approvalId } = await evidence.submit(binding, "audit.md", key);
    const decision = nextJob((await chats.activeWorker(workspaceId)).id, "done");
    await post(`/api/attention/approvals/${approvalId}/approve`, {});
    await decision;
    return binding;
  }
  return { project, versionId, sources, accept, write };
}

const reconcile = "supervision-dispatch.reconcile";
async function schedule(firstId = 1000, script?: string) {
  await stop();
  await boot(firstId, script, undefined, false, true);
}

async function consent() {
  await control("end", 1);
  const project = await projects.get(cards.get(cardId).projectId as string);
  const workspaceId = (await workspaces.planner(project.id)).id;
  const caller = { workspaceId, agentId: (await chats.activeWorker(workspaceId)).id };
  const propose = (key: string, plans: ProposeSupervisionRequest["plans"], revisionOf?: string) =>
    drafts.propose(
      project,
      { key, hash: key },
      {
        selection: revisionOf ? { revisionOf } : { cardIds: plans.map((m) => m.cardId) },
        plans,
      },
    ).versionId;
  const file = async (id: string) => {
    const receipt = await starts.requestApproval(caller, id, id);
    const url = `/api/attention/approvals/${receipt.approvalId}`;
    const read = async () =>
      parse(
        Type.Object({ approval: Approval }),
        await (await server.request("GET", url)).json(),
        "approval",
      ).approval;
    const subject = parse(SupervisionSubject, (await read()).subject, "subject");
    const approve = (edit = {}, headers = {}) =>
      server.request("POST", `${url}/approve`, { subject: { ...subject, ...edit } }, headers);
    return { receipt, url, read, approve, subject };
  };
  return { project, caller, propose, file };
}

const publication = { repository: "github.com/example/game" };

const feedbackMessages = () =>
  server.store.all<{ message: string; agent_id: string }>(
    "SELECT message, agent_id FROM agents_deliveries WHERE message LIKE 'Supervised PR feedback.%' AND state = 'done' ORDER BY rowid",
  );

async function reviewedWorkspace(
  next?: "independent" | "dependent",
  {
    legacy = false,
    role = "reviewer",
    gates = ["check", "test"],
    polish = false,
    fixAfterGates = false,
  } = {},
) {
  const { project, file, caller: planner } = await consent();
  const other = next ? await addCard(project.id, "Next") : undefined;
  const ids = other ? [cardId, other] : [cardId];
  versionId = drafts.propose(
    project,
    { key: "publish", hash: "publish" },
    {
      selection: { cardIds: ids },
      activeLimit: 1,
      plans: ids.map((id) =>
        id === other && next === "dependent"
          ? { ...plan(id), after: [{ kind: "prerequisite", cardId, reason: "Needs contrast" }] }
          : plan(id),
      ),
    },
  ).versionId;
  await stop();
  const script = join(scratch, "script.json");
  writeFileSync(
    script,
    JSON.stringify({
      worker: [done, done, done],
      [role]: Array.from({ length: 3 }, (_, i) => ({
        summary: "Reviewed",
        verdict: fixAfterGates && i === 0 ? "revise" : "approve",
        ...(polish && { findings: [{ severity: "minor", title: "Trim" }] }),
      })),
    }),
  );
  const pushes: (readonly string[])[] = [];
  const creates: (readonly string[])[] = [];
  const merges: (readonly string[])[] = [];
  const hooks: {
    guardingPush?: () => void;
    preparingCreate?: () => void;
    pushed?: () => Promise<void>;
    created?: () => Promise<void>;
    assess?: () => void;
    merging?: () => Promise<void>;
    lost?: boolean;
    uncertain?: boolean;
  } = {};
  const pr = {
    number: 12,
    url: `https://${publication.repository}/pull/12`,
    title: "Contrast",
    body: "Tested",
    state: "OPEN",
    mergeCommit: null as { oid: string } | null,
    baseRefName: "main",
    headRefName: "",
    headRefOid: "",
    headRepository: { url: `https://${publication.repository}` },
    timelineItems: { totalCount: 0 },
    isDraft: false,
    reviewDecision: "",
    mergeable: "UNKNOWN",
    statusCheckRollup: [],
  };
  const page = <T>(...nodes: T[]) => ({
    totalCount: nodes.length,
    pageInfo: { hasNextPage: false },
    nodes,
  });
  const checks = { state: "SUCCESS" };
  const evidence = {
    merged: false,
    isInMergeQueue: false,
    isMergeQueueEnabled: false,
    autoMergeRequest: null,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: null as string | null,
    comments: page(),
    reviews: page(),
    reviewThreads: page(),
  };
  const target = {
    url: `https://${publication.repository}`,
    base: { name: "main", target: { oid: "" } },
    head: null as { name: string; target: { oid: string } } | null,
    pullRequests: { totalCount: 0, nodes: [] as (typeof pr)[] },
  };
  const exec = (async (command, args, options) => {
    if (command === "gh") {
      if (args[0] === "pr") {
        if (args[1] === "create") {
          creates.push(args);
          target.pullRequests = { totalCount: 1, nodes: [pr] };
          await hooks.created?.();
          if (hooks.lost) return { code: 1, stdout: "", stderr: "private diagnostic" };
          return { code: 0, stdout: pr.url, stderr: "" };
        }
        if (args[1] === "merge") {
          merges.push(args);
          if (hooks.uncertain) throw new Error("Timeout");
          git(
            "-C",
            project.path,
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "merge",
            "--no-ff",
            "-qm",
            "Merge contrast",
            pr.headRefOid,
          );
          target.base.target.oid = git("rev-parse", "main");
          pr.state = "MERGED";
          pr.mergeCommit = { oid: target.base.target.oid };
          evidence.merged = true;
          await hooks.merging?.();
          return { code: 0, stdout: "", stderr: "" };
        }
        expect(args[1]).toBe("view");
        if (args[2] !== String(pr.number) && args[2] !== pr.url)
          return { code: 1, stdout: "", stderr: "no pull requests found" };
        return { code: 0, stdout: JSON.stringify(pr), stderr: "" };
      }
      expect(args).toContain("github.com");
      if (args.join(" ").includes("pullRequests")) expect(args.join(" ")).toContain("CLOSED");
      const assessing = args.join(" ").includes("reviewThreads") && target.pullRequests.totalCount;
      if (assessing) hooks.assess?.();
      if (target.head && !target.pullRequests.totalCount) hooks.preparingCreate?.();
      const repository = assessing
        ? {
            ...target,
            pullRequests: page({
              ...pr,
              ...evidence,
              baseRefOid: target.base.target.oid,
              statusCheckRollup: {
                ...checks,
                commit: { oid: pr.headRefOid },
                contexts: page({
                  __typename: "StatusContext",
                  id: "ci",
                  name: "test",
                  isRequired: true,
                  ...checks,
                }),
              },
            }),
          }
        : target;
      return { code: 0, stdout: JSON.stringify({ data: { repository } }), stderr: "" };
    }
    if (command === "git" && args.includes("hooks/pre-push")) hooks.guardingPush?.();
    if (command === "git" && args.includes("push")) {
      pushes.push(args);
      const origin = join(scratch, "origin.git");
      execFileSync("git", ["init", "-q", "--bare", origin]);
      const result = await realExec(
        command,
        args.map((arg) => (arg === `${target.url}.git` ? origin : arg)),
        { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: "file", SPORE_PUSH_URL: origin } },
      );
      if (result.code === 0 && line) {
        pr.headRefName = line;
        pr.headRefOid = execFileSync("git", ["--git-dir", origin, "rev-parse", line], {
          encoding: "utf8",
        }).trim();
        target.head = { name: line, target: { oid: pr.headRefOid } };
        await hooks.pushed?.();
      }
      return result;
    }
    return realExec(command, args, options);
  }) as Exec;
  await boot(1000, script, join(scratch, "home"), false, false, exec);
  const rootGit = (...args: string[]) =>
    execFileSync("git", args, { cwd: project.path, encoding: "utf8" }).trim();
  target.base.target.oid = rootGit("rev-parse", "main");
  rootGit("remote", "add", "origin", `${target.url}.git`);
  if (legacy) {
    const original = approvals.file;
    vi.spyOn(approvals, "file").mockImplementationOnce((caller, request) => {
      const { publicationPolicy, ...subject } = parse(SupervisionSubject, request.subject, "offer");
      return original(caller, { ...request, subject });
    });
  }
  const gate = await file(versionId);
  expect(gate.subject.repository).toBe(publication.repository);
  if (legacy) {
    expect(
      (await gate.approve({ delegatePRs: true, publicationPolicy: "configured" })).status,
    ).toBe(422);
  }
  if (next === "dependent") {
    rootGit("remote", "set-url", "--push", "origin", "git@github.com:example/other.git");
    expect((await gate.approve({ delegatePRs: true })).status).toBe(409);
    expect(starts.plan(versionId)).toBeUndefined();
    rootGit("remote", "set-url", "--push", "origin", `${target.url}.git`);
  }
  const sent = nextJob(planner.agentId, "done");
  expect((await gate.approve({ delegatePRs: true })).status).toBe(200);
  await sent;
  const [first, second] = server.store.all<{ reference: string }>(
    "SELECT reference FROM supervision_dispatch_members WHERE versionId = ? ORDER BY position",
    versionId,
  );
  if (!first) throw new Error("Missing first grant");
  const { reference } = first;
  const { workspaceId, chatId: agentId } = await delivered(reference);
  const caller = { workspaceId, agentId };
  const { path, line } = workspaces.get(workspaceId);
  if (!line) throw new Error("Missing branch");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: path, encoding: "utf8" }).trim();
  writeFileSync(join(path, "contrast"), "changed");
  git("add", "contrast");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "Adjust contrast",
  );
  const inspection = {
    ...publication,
    line,
    base: "main",
    baseId: target.base.target.oid,
    headId: git("rev-parse", "HEAD"),
    title: "Contrast",
    body: "Tested",
    inspectedScopeChecksAndPrivacy: true as const,
  };
  const prepare = () => prs.preflightPublication(caller, inspection);
  const home = server.paths.root;
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({ tiers: { "spore/auto": "medium", "fake/strong": "heavy" } }),
  );
  mkdirSync(join(home, "pipelines"), { recursive: true });
  const pipeline = join(home, "pipelines/default.toml");
  const reviewer = role && `[[stage]]\nname = "review"\nrole = "${role}"\nmodel = "fake/strong"`;
  const gateStage = gates.length
    ? `[[stage]]\nname = "gates"\ngates = ${JSON.stringify(gates)}`
    : "";
  writeFileSync(
    pipeline,
    [
      'id = "default"',
      '[[stage]]\nname = "implement"\nrole = "worker"\ntier = "route"',
      ...(fixAfterGates ? [gateStage, `${reviewer}\nrounds = 2`] : [reviewer, gateStage]),
    ].join("\n"),
  );
  const config = join(project.path, ".pi-spore/config.toml");
  mkdirSync(join(project.path, ".pi-spore"), { recursive: true });
  const run = JSON.stringify([process.execPath, "-e", "process.exit(0)"]);
  writeFileSync(config, gates.map((name) => `[actions.${name}]\nrun = ${run}\n`).join(""));
  async function review(change?: string) {
    const ended = new Promise<PipelineRun>((resolve) => pipelines.afterRunEnded(resolve));
    expect((await bridge(workspaceId, agentId).start()).status).toBe(201);
    if (change) {
      writeFileSync(join(path, "contrast"), change);
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-qam",
        "Update contrast",
      );
      inspection.headId = git("rev-parse", "HEAD");
    }
    const reviewed = await ended;
    expect(reviewed.state).toBe("passed");
    return reviewed;
  }
  const reviewed = await review();
  let calls = 0;
  const send = (route = "pr", body: unknown = inspection, key = `call-${++calls}`) =>
    server.request("POST", `/api/bridge/workspace/${route}`, body, {
      authorization: `Bearer ${server.agentTokens.issue(caller)}`,
      ...(key && { "idempotency-key": key }),
    });
  let firstId = 1000;
  async function restart(schedule = false) {
    await stop();
    firstId += 1000;
    await boot(firstId, script, home, false, schedule, exec);
  }
  return {
    caller,
    git,
    target,
    other,
    evidence,
    page,
    checks,
    creates,
    merges,
    hooks,
    pr,
    send,
    restart,
    reference,
    otherSettled: () => !!second && settled(second.reference),
    async followUp() {
      checks.state = "FAILURE";
      await restart(true);
      await reconciled(() => feedbackMessages().length === 1 && settled(reference));
      await review("updated");
      await reconciled(() => settled(reference));
    },
    pushes,
    inspection,
    prepare,
    review,
    reviewed,
    config,
    pipeline,
    project,
  };
}

it("certifies an adversarial approval and passing gates under an earlier publication offer", async () => {
  const { prepare, reviewed } = await reviewedWorkspace(undefined, {
    legacy: true,
    role: "adversarial-reviewer",
  });
  await expect(prepare()).resolves.toMatchObject({ runId: reviewed.id });
});

it("requires independent review and gates for an earlier offer even when all configured steps pass", async () => {
  const { prepare } = await reviewedWorkspace(undefined, { legacy: true, role: "" });
  await expect(prepare()).rejects.toMatchObject({ code: "pr_review_required" });
});

it.each([{ gates: [] }, { gates: ["verify"] }])(
  "pins the worker result and configured gates $gates without requiring review",
  async ({ gates }) => {
    const { prepare, reviewed, config, pipeline } = await reviewedWorkspace(undefined, {
      role: "",
      gates,
    });
    await expect(prepare()).resolves.toMatchObject({ runId: reviewed.id });
    writeFileSync(gates.length ? config : pipeline, "");
    await expect(prepare()).rejects.toMatchObject({ code: "pr_review_required" });
  },
);

it("refuses gates that passed before a no-op fix even when the reviewer approves again", async () => {
  const { prepare, reviewed, git, inspection } = await reviewedWorkspace(undefined, {
    fixAfterGates: true,
  });
  expect(reviewed.gateRuns).toMatchObject([{ stage: "gates", state: "passed" }]);
  expect(reviewed.turns).toMatchObject([
    { kind: "task" },
    { kind: "review", report: { verdict: "revise" } },
    { kind: "fix" },
    { kind: "review", report: { verdict: "approve" } },
  ]);
  expect(git("rev-parse", "HEAD")).toBe(inspection.headId);
  await expect(prepare()).rejects.toMatchObject({ code: "pr_review_required" });
});

it("refuses a passing run when only the gates ran again after polish", async () => {
  const { prepare, reviewed } = await reviewedWorkspace(undefined, { polish: true });
  expect(reviewed.turns.at(-1)?.kind).toBe("polish");
  await expect(prepare()).rejects.toMatchObject({ code: "pr_review_required" });
});

it("binds a new publication to the inspected text, supervised review and current gates", {
  timeout: 15_000,
}, async () => {
  const {
    caller,
    inspection,
    prepare,
    reviewed,
    pushes,
    creates,
    send,
    followUp,
    hooks,
    checks,
    restart,
  } = await reviewedWorkspace();
  const ready = await prepare();
  expect(ready.runId).toBe(reviewed.id);
  expect(pushes).toEqual([]);
  inspection.title = "Replacement";
  expect(ready.proposal.title).toBe("Contrast");
  inspection.title = ready.proposal.title;
  expect((await send("pr", { title: "Plain", body: "Manual" })).status).toBe(400);
  expect((await send("push", {})).status).toBe(400);
  expect((await send("push")).status).toBe(403);
  let duplicate = 0;
  hooks.created = async () => {
    duplicate = (await send()).status;
  };
  expect((await send()).status).toBe(201);
  expect(duplicate).toBe(409);
  expect(creates[0]).toEqual(
    expect.arrayContaining([
      `--repo=${publication.repository}`,
      `--head=${inspection.line}`,
      "--base=main",
      "--title=Contrast",
      "--body=Tested",
    ]),
  );
  expect((await send()).status).toBe(201);
  expect(creates).toHaveLength(1);
  const status = await server.request("GET", `/api/github-pr/workspaces/${caller.workspaceId}`);
  expect(await status.json()).toMatchObject({
    supervised: true,
    watch: { state: "off" },
    mergeWhenReady: false,
  });
  expect(pushes[0]?.slice(-2)).toEqual([
    `https://${publication.repository}.git`,
    `${inspection.headId}:refs/heads/${inspection.line}`,
  ]);
  await expect(
    prs.preflightPublication(caller, { ...inspection, headId: inspection.baseId }),
  ).rejects.toMatchObject({ code: "pr_review_required" });
  await followUp();
  expect(feedbackMessages()[0]?.message).toContain("Routine fix 1 of 1");
  expect((await send("push")).status).toBe(200);
  await reconciled(exceptionOpen);
  expect(feedbackMessages()).toHaveLength(1);
  const [limit] = await homeQuestions();
  expect(limit?.question).toContain("limit reached");
  checks.state = "SUCCESS";
  await post(`/api/attention/questions/${limit?.id}/answer`, { answer: "Keep on hold" });
  await restart(true);
  await drained();
  expect((await starts.currentWork(versionId))?.members[0]?.state).toBe("blocked");
  expect(await homeQuestions()).toEqual([]);
  expect(prs.storedOpen(caller.workspaceId)?.headId).toBe(inspection.headId);
  expect(pushes).toHaveLength(2);
  expect((await control("end", 1)).status).toBe(200);
  expect((await send("push")).status).toBe(403);
  expect((await send("push", {})).status).toBe(400);
  expect((await send("pr", { title: "Plain", body: "Manual" })).status).toBe(400);
  expect(pushes).toHaveLength(2);
});

it("binds delegated tool calls before a send and replays each exact result after cache expiry", {
  timeout: 20_000,
}, async () => {
  const { send, inspection, creates, pushes, followUp, restart } = await reviewedWorkspace();
  const original = { ...inspection };
  const expire = () => server.store.run("DELETE FROM core_idempotency");
  expect((await send("pr", original, "")).status).toBe(400);
  expect((await send("push", original, "")).status).toBe(400);
  await control("pause", 1);
  expect((await send("pr", original, "paused")).status).toBe(403);
  expire();
  await control("resume", 2);
  expect((await send("pr", { ...original, title: "Different" }, "paused")).status).toBe(422);
  expect(pushes).toHaveLength(0);
  const created = await send("pr", original, "open");
  expect(created.status).toBe(201);
  await followUp();
  expire();
  expect((await send("push", inspection, "open")).status).toBe(422);
  const updated = await send("push", inspection, "update");
  expect(updated.status).toBe(200);
  await reconciled(exceptionOpen);
  expire();
  await restart();
  expect(await (await send("pr", original, "open")).json()).toEqual(await created.json());
  expect(await (await send("push", inspection, "update")).json()).toEqual(await updated.json());
  expect(creates).toHaveLength(1);
  expect(pushes).toHaveLength(2);
});

it("merges one reviewed fix and starts its dependent on the verified result after archive", {
  timeout: 20_000,
}, async () => {
  const {
    caller,
    other,
    otherSettled,
    send,
    followUp,
    hooks,
    checks,
    merges,
    inspection,
    pr,
    restart,
    project,
  } = await reviewedWorkspace("dependent");
  if (!other) throw new Error("Missing dependent");
  expect((await send()).status).toBe(201);
  await followUp();
  expect(cards.get(other).workspaceId).toBeUndefined();
  hooks.pushed = async () => {
    checks.state = "SUCCESS";
  };
  hooks.merging = async () => {
    await control("pause", 1);
    await server.request("GET", `/api/github-pr/workspaces/${caller.workspaceId}?refresh=1`);
  };
  expect((await send("push")).status).toBe(200);
  await reconciled(() => workspaces.get(caller.workspaceId).state === "archived");
  expect(cards.get(other).workspaceId).toBeUndefined();
  expect(prs.publicationStatus(caller.workspaceId)).toMatchObject({
    head: inspection.headId,
    mergeOid: pr.mergeCommit?.oid,
    mergeSubmittedAt: expect.any(Number),
  });
  await restart(true);
  await control("resume", 2);
  await reconciled(otherSettled);
  const id = cards.get(other).workspaceId;
  if (!id || !pr.mergeCommit) throw new Error("Missing dependent checkout or merge");
  const cwd = workspaces.get(id).path;
  expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim()).toBe(
    pr.mergeCommit.oid,
  );
  expect(merges).toEqual([
    [
      "pr",
      "merge",
      "12",
      "--merge",
      "--match-head-commit",
      inspection.headId,
      `--repo=${publication.repository}`,
    ],
  ]);
  expect((await starts.currentWork(versionId))?.members[0]?.state).toBe("complete");
  pr.headRefOid = inspection.baseId;
  expect(
    await prs.verifyMerge({ projectId: project.id, workspaceId: caller.workspaceId }),
  ).toMatchObject({ ok: false });
});

it("verifies and archives a legacy publication without granting merge authority", {
  timeout: 15_000,
}, async () => {
  const { send, caller, pr, project, restart, merges, inspection } = await reviewedWorkspace();
  const { workspaceId } = caller;
  expect((await send()).status).toBe(201);
  server.store.run(
    "UPDATE github_pr_publications SET agentId = NULL WHERE workspaceId = ?",
    workspaceId,
  );
  await restart();
  const archived = nextJob(workspaceId, "done", "github-pr.auto-archive");
  pr.state = "MERGED";
  pr.mergeCommit = { oid: "d".repeat(40) };
  await server.request("GET", `/api/github-pr/workspaces/${workspaceId}?refresh=1`);
  expect(prs.storedState(workspaceId)).toBe("merged");
  await archived;
  expect(workspaces.get(workspaceId).state).toBe("archived");
  const binding = { workspaceId, projectId: project.id, base: "main" };
  expect(await prs.verifyMerge(binding)).toMatchObject({ ok: true, mergeOid: pr.mergeCommit.oid });
  pr.headRefOid = inspection.baseId;
  expect(await prs.verifyMerge(binding)).toMatchObject({ ok: false });
  expect(merges).toEqual([]);
});

it("cancels a persisted ordinary watch and refuses a manual merge before a possible timeout", {
  timeout: 15_000,
}, async () => {
  const { send, caller, pr, restart, hooks, merges } = await reviewedWorkspace();
  const { workspaceId } = caller;
  pr.mergeable = "MERGEABLE";
  expect((await send()).status).toBe(201);
  hooks.uncertain = true;
  server.store.run(
    "UPDATE github_pr_prs SET watch_state = 'watching', merge_when_ready = 1 WHERE workspace_id = ?",
    workspaceId,
  );
  const kind = "github-pr.watch";
  server.services.jobs.start(kind, { workspaceId }, { key: workspaceId, after: 60_000 });
  await restart();
  expect(server.services.jobs.list({ kind, key: workspaceId })).toMatchObject([
    { state: "cancelled" },
  ]);
  const url = `/api/github-pr/workspaces/${workspaceId}`;
  expect(await (await server.request("GET", url)).json()).toMatchObject({
    watch: { state: "off" },
    mergeWhenReady: false,
  });
  const manual = await server.request("POST", `${url}/merge`, {
    confirm: true,
    headId: pr.headRefOid,
  });
  expect(manual.status).toBe(409);
  expect(merges).toEqual([]);
});

it.each(["changes requested", "revocation", "head substitution", "gate change"])(
  "blocks a merge on last-read %s",
  { timeout: 15_000 },
  async (change) => {
    const { send, hooks, evidence, restart, merges, pr, reference, config } =
      await reviewedWorkspace();
    expect((await send()).status).toBe(201);
    let reads = 0;
    hooks.assess = () => {
      if (++reads !== 3) return;
      if (change === "gate change") writeFileSync(config, "");
      else if (change === "revocation") activate(false, reference);
      else if (change === "head substitution") pr.headRefOid = "b".repeat(40);
      else evidence.reviewDecision = "CHANGES_REQUESTED";
    };
    await restart(true);
    await drained();
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(merges).toEqual([]);
    expect((await starts.currentWork(versionId))?.members[0]?.state).toBe("blocked");
  },
);

it.each(["create", "merge"])(
  "refuses a moved base during the final %s review",
  { timeout: 15_000 },
  async (step) => {
    const { send, hooks, target, creates, merges, restart } = await reviewedWorkspace();
    let reviews = 0;
    function moveDuringVerification() {
      const read = pipelines.reviewedPublication;
      if (!read) throw new Error("Missing publication review");
      vi.spyOn(pipelines, "reviewedPublication").mockImplementation(async (...args) => {
        const result = await read(...args);
        if (++reviews === 2) target.base.target.oid = "b".repeat(40);
        return result;
      });
    }
    if (step === "create") {
      hooks.pushed = async () => moveDuringVerification();
      expect((await send()).status).toBe(409);
      expect(creates).toHaveLength(0);
    } else {
      expect((await send()).status).toBe(201);
      let reads = 0;
      hooks.assess = () => {
        if (++reads === 2) moveDuringVerification();
      };
      await restart(true);
      await drained();
      expect(merges).toHaveLength(0);
    }
    expect(reviews).toBeGreaterThanOrEqual(2);
  },
);

it("holds an ambiguous merge once across restart without delaying independent work", {
  timeout: 15_000,
}, async () => {
  const { send, hooks, restart, merges, other, otherSettled, caller, pr, evidence } =
    await reviewedWorkspace("independent");
  expect((await send()).status).toBe(201);
  hooks.uncertain = true;
  await restart(true);
  await reconciled(() => exceptionOpen() && otherSettled());
  expect(other && cards.get(other).workspaceId).toBeTruthy();
  const questions = await homeQuestions();
  expect(questions).toHaveLength(1);
  expect(questions[0]?.question).toContain("Do not retry");
  hooks.uncertain = false;
  await restart(true);
  await drained();
  expect(await homeQuestions()).toEqual(questions);
  await post(`/api/attention/questions/${questions[0]?.id}/answer`, {
    answer: "Recheck after review",
  });
  await drained();
  expect((await starts.currentWork(versionId))?.members[0]?.state).toBe("blocked");
  expect(await homeQuestions()).toEqual([]);
  await control("end", 1);
  expect(await publicationNotices()).toEqual([]);
  pr.state = "MERGED";
  evidence.merged = true;
  pr.mergeCommit = { oid: "c".repeat(40) };
  await restart(true);
  await new Promise<void>((resolve) => {
    const check = () => {
      if (prs.publicationStatus(caller.workspaceId)?.mergeOid === pr.mergeCommit?.oid) resolve();
    };
    prs.onChange(check);
    check();
  });
  expect(starts.plan(versionId)?.state).toBe("ended");
  expect(merges).toHaveLength(1);
});

const note = (url: string, type = "User") => ({
  id: "note",
  url: `${url}#note`,
  author: { __typename: type, login: "reviewer" },
  body: "Thanks",
  updatedAt: "2026-01-01",
  lastEditedAt: null,
  editor: null,
});

it("routes edited feedback once to the assigned chat and rejects stale or human-driven fixes", {
  timeout: 15_000,
}, async () => {
  const { caller, send, evidence, page, restart, pr, merges, hooks, reference } =
    await reviewedWorkspace();
  const comment = note(pr.url);
  let reads = 0;
  hooks.assess = () => {
    if (++reads === 3) evidence.comments = page(comment);
  };
  expect((await send()).status).toBe(201);
  await restart(true);
  const wait = (count: number) =>
    reconciled(() => feedbackMessages().length === count && settled(reference));
  await wait(1);
  expect(merges).toEqual([]);
  const classify = (key: string, verdict: string) =>
    server.request(
      "POST",
      "/api/bridge/supervision/feedback",
      {
        digest: feedbackMessages()
          .at(-1)
          ?.message.match(/Digest: (\w+)/)?.[1],
        verdict,
      },
      { authorization: `Bearer ${server.agentTokens.issue(caller)}`, "idempotency-key": key },
    );
  expect(feedbackMessages()[0]?.agent_id).toBe(caller.agentId);
  expect((await classify("bot", "routine-bots")).status).toBe(409);
  expect((await bridge(caller.workspaceId, caller.agentId).start()).status).toBe(409);
  comment.body = "Looks good";
  expect((await classify("old", "nonblocking")).status).toBe(409);
  await wait(2);
  await restart(true);
  await drained();
  expect(feedbackMessages()).toHaveLength(2);
  expect((await classify("fresh", "nonblocking")).status).toBe(200);
  await reconciled(() => merges.length === 1 && !starts.slot(reference));
  expect((await classify("fresh", "nonblocking")).status).toBe(200);
  expect((await starts.currentWork(versionId))?.members[0]?.state).toBe("complete");
  expect(exceptionOpen()).toBe(false);
});

it("isolates one PR decision across restart and rechecks only the original head after review", {
  timeout: 15_000,
}, async () => {
  const {
    evidence,
    other,
    otherSettled,
    reference,
    target,
    inspection,
    send,
    restart,
    page,
    pr,
    checks,
    project,
  } = await reviewedWorkspace("independent");
  evidence.reviewDecision = "CHANGES_REQUESTED";
  expect((await send()).status).toBe(201);
  await restart(true);
  await reconciled(() => exceptionOpen() && otherSettled());
  expect(other && cards.get(other).workspaceId).toBeTruthy();
  const plans = await server.request(
    "GET",
    `/api/supervision-dispatch/projects/${project.id}/plans`,
  );
  expect(parse(SupervisionPlans, await plans.json(), "plans")[0]?.members[0]).toMatchObject({
    state: "blocked",
    reason: "Changes requested",
    publication: {
      ...publication,
      base: "main",
      head: inspection.headId,
      number: 12,
      checks: "Passed",
    },
  });
  const [decision] = await homeQuestions();
  expect(decision).toMatchObject({
    choices: ["Keep on hold", "Recheck after review"],
    recommended: 0,
  });
  await restart(true);
  await drained();
  expect(await homeQuestions()).toEqual([decision]);
  evidence.reviewDecision = null;
  if (!target.head) throw new Error("Missing test branch");
  target.head.target.oid = "a".repeat(40);
  await post(`/api/attention/questions/${decision?.id}/answer`, { answer: "Recheck after review" });
  await drained();
  expect((await starts.currentWork(versionId))?.members[0]?.state).toBe("blocked");
  expect(await homeQuestions()).toEqual([]);
  target.head.target.oid = inspection.headId;
  checks.state = "PENDING";
  await control("pause", 1);
  await control("resume", 2);
  await drained();
  expect((await starts.currentWork(versionId))?.members[0]?.reason).toContain("Waiting for checks");
  evidence.comments = page(note(pr.url, "Bot"));
  await control("pause", 3);
  await control("resume", 4);
  await reconciled(() => starts.slot(reference)?.state === "queued");
  expect(starts.work(reference)?.pending).toBe(true);
  await control("end", 5);
  expect(starts.work(reference)?.pending).toBe(false);
  expect(feedbackMessages()).toHaveLength(0);
});

it("refuses the same passed revision without a clean checkout and a current assignment receipt", {
  timeout: 15_000,
}, async () => {
  const { caller, prepare, reviewed, pushes, config, send } = await reviewedWorkspace();
  const dirty = join(workspaces.get(caller.workspaceId).path, "unreviewed");
  writeFileSync(dirty, "extra");
  await expect(prepare()).rejects.toMatchObject({ code: "pr_review_required" });
  rmSync(dirty);
  server.store.run("DELETE FROM supervision_dispatch_runs WHERE runId = ?", reviewed.id);
  await expect(prepare()).rejects.toMatchObject({ code: "publication_evidence" });
  writeFileSync(config, "");
  await expect(prepare()).rejects.toMatchObject({ code: "pr_review_required" });
  expect((await send()).status).toBe(409);
  expect(prs.publicationHeld(caller.workspaceId)).toBe(true);
  expect(pushes).toEqual([]);
});

it("blocks ambiguous push URLs, mismatched GitHub targets, prior PRs and revocation at dispatch", {
  timeout: 15_000,
}, async () => {
  const { git, inspection, target, prepare, pushes, project, send } = await reviewedWorkspace();
  const invalid = { code: "publication_target" };
  const conflict = { code: "publication_conflict" };
  git("remote", "set-url", "--push", "origin", "git@github.com:example/other.git");
  await expect(prepare()).rejects.toMatchObject(invalid);
  git("remote", "set-url", "--add", "--push", "origin", target.url);
  await expect(prepare()).rejects.toMatchObject(invalid);
  git("config", "--unset-all", "remote.origin.pushurl");
  target.base.name = "different";
  await expect(prepare()).rejects.toMatchObject(invalid);
  target.base.name = "main";
  target.pullRequests.totalCount = 1;
  await expect(prepare()).rejects.toMatchObject(conflict);
  target.pullRequests.totalCount = 0;
  target.head = { name: inspection.line, target: { oid: inspection.headId } };
  await expect(prepare()).rejects.toMatchObject(conflict);
  target.head = null;
  await prepare();
  const publish = projects.vcsFor(project).publish as PublishOps & ReviewedPushOps;
  const { prepareReviewedPush } = publish;
  vi.spyOn(publish, "prepareReviewedPush").mockImplementationOnce(async (...args) => {
    const send = await prepareReviewedPush(...args);
    return async (verify, submit) => {
      expect((await control("pause", 1)).status).toBe(200);
      return send(verify, submit);
    };
  });
  expect((await send()).status).toBe(403);
  expect(starts.plan(versionId)?.state).toBe("paused");
  expect(pushes).toEqual([]);
});

it.each(["push", "create"])(
  "blocks a gate change during final %s preparation",
  { timeout: 15_000 },
  async (step) => {
    const { send, pushes, creates, hooks, config } = await reviewedWorkspace();
    hooks[step === "push" ? "guardingPush" : "preparingCreate"] = () => writeFileSync(config, "");
    expect((await send()).status).toBe(409);
    expect(pushes).toHaveLength(step === "push" ? 0 : 1);
    expect(creates).toHaveLength(0);
  },
);

it("revokes pre-activation publication grants without reopening ordinary routes", {
  timeout: 15_000,
}, async () => {
  const { send, pushes, restart } = await reviewedWorkspace();
  server.store.run("DROP TABLE supervision_dispatch_publication_returns");
  server.store.run(
    "DELETE FROM core_migrations WHERE module = 'supervision-dispatch' AND version >= 12",
  );
  await restart();
  expect((await send()).status).toBe(403);
  expect((await send("pr", { title: "Replacement", body: "" })).status).toBe(400);
  expect((await send("push", {})).status).toBe(400);
  expect(pushes).toHaveLength(0);
});

it("never creates from a pushed receipt missing the assigned agent", {
  timeout: 15_000,
}, async () => {
  const { send, hooks, caller, restart, pushes, creates } = await reviewedWorkspace();
  hooks.pushed = async () => {
    await control("pause", 1);
  };
  expect((await send()).status).toBe(403);
  server.store.run(
    "UPDATE github_pr_publications SET agentId = NULL WHERE workspaceId = ?",
    caller.workspaceId,
  );
  await restart();
  await control("resume", 2);
  expect((await send()).status).toBe(403);
  expect(pushes).toHaveLength(1);
  expect(creates).toHaveLength(0);
});

it("resumes the same pushed proposal and reconciles a late create receipt after restart", {
  timeout: 15_000,
}, async () => {
  const { caller, hooks, send, restart, creates, pushes, pr, followUp } = await reviewedWorkspace();
  hooks.pushed = async () => {
    await control("pause", 1);
  };
  expect((await send()).status).toBe(403);
  expect(creates).toHaveLength(0);
  expect(await publicationNotices()).toMatchObject([
    { detail: expect.stringContaining("branch was pushed") },
  ]);
  expect((await control("resume", 2)).status).toBe(200);
  hooks.created = async () => {
    await control("pause", 3);
  };
  expect((await send()).status).toBe(403);
  expect(prs.storedOpen(caller.workspaceId)).toBeUndefined();
  await restart();
  expect(await publicationNotices()).toMatchObject([
    { detail: expect.stringContaining(`#${pr.number}`) },
  ]);
  expect((await control("resume", 4)).status).toBe(200);
  expect((await send()).status).toBe(201);
  expect(prs.storedOpen(caller.workspaceId)?.url).toBe(pr.url);
  await followUp();
  pr.timelineItems.totalCount = 1;
  expect((await send("push")).status).toBe(409);
  pr.timelineItems.totalCount = 0;
  expect((await send("push")).status).toBe(409);
  expect(pushes).toHaveLength(1);
  expect(creates).toHaveLength(1);
});

async function publicationNotices() {
  return (await homeItems()).filter(
    (item) => item.kind === "notice" && item.source === "supervision-dispatch",
  );
}

it.each(["confirmed", "lost"])(
  "shows a %s create result on Home when supervision ends during submission",
  { timeout: 15_000 },
  async (outcome) => {
    const { caller, hooks, send, restart, creates, pushes, pr } = await reviewedWorkspace();
    hooks.lost = outcome === "lost";
    hooks.created = async () => {
      await control("end", 1);
    };
    expect((await send()).status).toBe(hooks.lost ? 409 : 403);
    const evidence = await publicationNotices();
    expect(evidence).toMatchObject([
      {
        href: `#/workspaces/${caller.workspaceId}`,
        detail: hooks.lost
          ? expect.stringContaining("could not be confirmed")
          : expect.stringContaining(`#${pr.number}`),
      },
    ]);
    await restart(true);
    expect((await send()).status).toBe(hooks.lost ? 409 : 403);
    expect(await publicationNotices()).toEqual(evidence);
    expect(prs.storedState(caller.workspaceId)).toBeUndefined();
    expect(pushes).toHaveLength(1);
    expect(creates).toHaveLength(1);
  },
);

it("will not replace the inspected text after a push even across restart", {
  timeout: 15_000,
}, async () => {
  const { hooks, inspection, send, restart, creates, pushes } = await reviewedWorkspace();
  hooks.pushed = async () => {
    await control("pause", 1);
  };
  expect((await send()).status).toBe(403);
  await restart();
  expect((await control("resume", 2)).status).toBe(200);
  expect((await send("pr", { ...inspection, body: "Different" })).status).toBe(409);
  expect((await send()).status).toBe(409);
  expect(pushes).toHaveLength(1);
  expect(creates).toHaveLength(0);
});

async function publicationMember(projectId: string) {
  const response = await server.request(
    "GET",
    `/api/supervision-dispatch/projects/${projectId}/plans`,
  );
  return parse(SupervisionPlans, await response.json(), "plans")[0]?.members[0];
}

it("explains a rejected opening and returns only the original assignment after a fresh recheck", {
  timeout: 20_000,
}, async () => {
  const {
    caller,
    reference,
    project,
    target,
    send,
    pushes,
    creates,
    restart,
    other,
    otherSettled,
  } = await reviewedWorkspace("dependent");
  if (!other) throw new Error("Missing dependent");
  target.pullRequests.totalCount = 1;
  expect((await send()).status).toBe(409);
  expect(pushes).toHaveLength(0);
  await restart(true);
  await reconciled(exceptionOpen);
  const [decision] = await homeQuestions();
  expect(decision?.question).toContain("No push or PR creation was submitted");
  expect(decision?.question).toContain("branch or PR history");
  expect(await publicationMember(project.id)).toMatchObject({
    state: "blocked",
    decisionId: decision?.id,
    publication: { notice: expect.stringContaining("branch or PR history") },
  });
  expect(await publicationNotices()).toEqual([]);
  await post(`/api/attention/questions/${decision?.id}/answer`, { answer: "Recheck after review" });
  await drained();
  expect(prs.publicationHeld(caller.workspaceId)).toBe(true);
  await control("pause", 1);
  target.pullRequests.totalCount = 0;
  await drained();
  expect(prs.publicationHeld(caller.workspaceId)).toBe(true);
  await control("resume", 2);
  await reconciled(() => !prs.publicationHeld(caller.workspaceId) && settled(reference));
  expect(
    server.store.all(
      "SELECT agent_id FROM agents_deliveries WHERE message LIKE 'Supervised publication recheck.%' AND state = 'done'",
    ),
  ).toEqual([{ agent_id: caller.agentId }]);
  expect(pushes).toHaveLength(0);
  expect(creates).toHaveLength(0);
  expect(cards.get(other).workspaceId).toBeUndefined();
  expect((await send("pr", undefined, "call-1")).status).toBe(409);
  expect((await send()).status).toBe(201);
  await reconciled(otherSettled);
  expect(cards.get(other).workspaceId).toBeTruthy();
  expect(pushes).toHaveLength(1);
  expect(creates).toHaveLength(1);
});

it("returns the original chat for fresh supervised evidence without releasing the send hold", {
  timeout: 20_000,
}, async () => {
  const { caller, reviewed, review, reference, send, restart, pushes, creates, checks, target } =
    await reviewedWorkspace(undefined, { legacy: true, role: "adversarial-reviewer" });
  const { workspaceId, agentId } = caller;
  server.store.run("UPDATE pipelines_runs SET pr_review = NULL WHERE id = ?", reviewed.id);
  expect((await send()).status).toBe(409);
  await restart(true);
  await reconciled(exceptionOpen);
  const [decision] = await homeQuestions();
  expect(decision?.question).toContain("no supervised publication evidence");
  const chat = bridge(workspaceId, agentId);
  const pending = chats.deliver(agentId, "The original pipeline ended");
  expect((await chat.start()).status).toBe(403);
  await post(`/api/attention/questions/${decision?.id}/answer`, { answer: "Recheck after review" });
  await drained();
  expect(starts.slot(reference)?.state).not.toBe("waiting");
  await reconciled(() => settled(reference));
  const coverage = await chat.coverage();
  expect(coverage.status).toBe(200);
  expect(await coverage.json()).not.toHaveProperty("publication");
  expect((await send()).status).toBe(409);
  expect((await chat.cut(reviewed.id)).status).toBe(403);
  target.pullRequests.totalCount = 1;
  expect((await chat.start()).status).toBe(403);
  target.pullRequests.totalCount = 0;
  expect(prs.publicationHeld(workspaceId)).toBe(true);
  expect(chats.deliveryState(pending)).toBe("done");
  const fresh = await review();
  expect(fresh.id).not.toBe(reviewed.id);
  await reconciled(() => settled(reference) && !prs.publicationHeld(workspaceId));
  expect(await (await chat.coverage()).json()).toHaveProperty("publication");
  expect(pushes).toHaveLength(0);
  expect(creates).toHaveLength(0);
  checks.state = "PENDING";
  expect((await send()).status).toBe(201);
  expect(prs.publicationStatus(workspaceId)?.runId).toBe(fresh.id);
});

it("keeps a legacy hold unknown and separates missing review today from the cause", {
  timeout: 15_000,
}, async () => {
  const { caller, project, reviewed, restart, pushes, creates, send } = await reviewedWorkspace();
  server.store.run("INSERT INTO github_pr_holds (workspaceId) VALUES (?)", caller.workspaceId);
  server.store.run("UPDATE pipelines_runs SET pr_review = NULL WHERE id = ?", reviewed.id);
  await restart(true);
  await reconciled(exceptionOpen);
  const [decision] = await homeQuestions();
  if (!decision) throw new Error("Missing publication decision");
  expect(decision.question).toContain("Cause and submission status unknown");
  expect(decision.question).toContain("no supervised publication evidence");
  expect((await publicationMember(project.id))?.publication?.notice).toContain("Do not retry");
  server.store.run(
    "UPDATE attention_questions SET question = ? WHERE id = ?",
    "Inspect the delegated publication",
    decision.id,
  );
  await restart(true);
  await drained();
  expect(await homeQuestions()).toMatchObject([
    { id: decision.id, question: expect.stringContaining("submission status unknown") },
  ]);
  expect(await publicationNotices()).toEqual([]);
  await post(`/api/attention/questions/${decision.id}/answer`, { answer: "Recheck after review" });
  await drained();
  expect((await send()).status).toBe(409);
  expect(await publicationNotices()).toHaveLength(1);
  expect(pushes).toHaveLength(0);
  expect(creates).toHaveLength(0);
});

it("holds a lost create response once on Home without claiming the discoverable match", {
  timeout: 15_000,
}, async () => {
  const { caller, hooks, send, restart, creates, pushes, project } = await reviewedWorkspace();
  hooks.lost = true;
  const response = await send();
  expect(response.status).toBe(409);
  expect(await response.text()).not.toContain("private diagnostic");
  await restart(true);
  await reconciled(exceptionOpen);
  await server.request("GET", `/api/github-pr/workspaces/${caller.workspaceId}?refresh=1`);
  expect(prs.storedState(caller.workspaceId)).toBeUndefined();
  expect((await send()).status).toBe(409);
  await drained();
  const decisions = await homeQuestions();
  expect(decisions).toHaveLength(1);
  expect(decisions[0]?.question).toContain("PR creation");
  expect(decisions[0]?.question).toContain("Do not retry");
  expect(decisions[0]?.question).not.toContain("private diagnostic");
  expect((await publicationMember(project.id))?.publication?.notice).toContain("Do not retry");
  await restart(true);
  await drained();
  expect(await homeQuestions()).toEqual(decisions);
  expect(await publicationNotices()).toEqual([]);
  await post(`/api/attention/questions/${decisions[0]?.id}/answer`, {
    answer: "Recheck after review",
  });
  await drained();
  expect(prs.storedState(caller.workspaceId)).toBeUndefined();
  expect((await send()).status).toBe(409);
  expect((await control("end", 1)).status).toBe(200);
  expect(await publicationNotices()).toHaveLength(1);
  expect(pushes).toHaveLength(1);
  expect(creates).toHaveLength(1);
});

async function publicationFor(id: string) {
  await reconciled(() => !!cards.get(id).workspaceId);
  const workspaceId = cards.get(id).workspaceId;
  if (!workspaceId) throw new Error("Missing dispatch");
  const agentId = (await chats.activeWorker(workspaceId)).id;
  const assignment = await starts.authority(workspaceId, agentId);
  if (!assignment) throw new Error("Missing assignment");
  await reconciled(() => settled(assignment.reference));
  const { line, projectId } = workspaces.get(workspaceId);
  if (!line) throw new Error("Missing branch");
  const caller = { workspaceId, agentId };
  const target = { ...publication, projectId, base: "main", line };
  return { caller, target, check: () => prs.publicationAuthority(caller, target) };
}

it.each(["unavailable", "unchecked"])(
  "rejects forged targets and keeps publication separate when delegation is %s",
  async (choice) => {
    const { caller, propose, file } = await consent();
    versionId = propose("ordinary", [plan(cardId)]);
    if (choice === "unchecked")
      vi.spyOn(prs, "publicationRepository").mockResolvedValue(publication.repository);
    const gate = await file(versionId);
    expect(gate.subject.repository).toBe(
      choice === "unchecked" ? publication.repository : undefined,
    );
    expect((await gate.approve({ publication })).status).toBe(400);
    expect(
      (await gate.approve({ repository: "github.com/example/other", delegatePRs: true })).status,
    ).toBe(422);
    if (choice === "unavailable")
      expect((await gate.approve({ delegatePRs: true })).status).toBe(422);
    expect(starts.plan(versionId)).toBeUndefined();
    const sent = nextJob(caller.agentId, "done");
    expect((await gate.approve()).status).toBe(200);
    await sent;
    await schedule();
    const { check, target } = await publicationFor(cardId);
    expect(await check()).toBeUndefined();
    expect(
      await prs.publicationAuthority({ workspaceId: "ordinary", agentId: "other" }, target),
    ).toBeUndefined();
  },
);

it("binds publication to the exact code assignment and never revives stale authority on resume or replay", async () => {
  const { project, caller: planner, propose, file } = await consent();
  const audit = await addCard(project.id, "Audit");
  versionId = propose("group", [
    plan(cardId),
    { ...plan(audit), result: { kind: "non-code", summary: "Report", base: "main" } },
  ]);
  vi.spyOn(prs, "publicationRepository").mockResolvedValue(publication.repository);
  const gate = await file(versionId);
  const token = server.agentTokens.issue(planner);
  expect(
    (
      await gate.approve(
        { delegatePRs: true },
        { "x-pi-spore-token": "", authorization: `Bearer ${token}` },
      )
    ).ok,
  ).toBe(false);
  const sent = nextJob(planner.agentId, "done");
  expect((await gate.approve({ delegatePRs: true })).status).toBe(200);
  await sent;
  await schedule();
  const { caller, target, check } = await publicationFor(cardId);
  const other = await publicationFor(audit);
  const read = async ({ workspaceId, agentId }: typeof caller) =>
    parse(PlanCoverage, await (await bridge(workspaceId, agentId).coverage()).json(), "coverage");
  expect((await read(caller))?.publication).toEqual({
    ...publication,
    policy: "configured",
    line: target.line,
  });
  expect((await read(other.caller))?.publication).toBeUndefined();
  const denied = { code: "supervision_denied" };
  await expect(other.check()).rejects.toMatchObject(denied);
  await expect(
    prs.publicationAuthority({ ...caller, agentId: planner.agentId }, target),
  ).rejects.toMatchObject(denied);
  for (const mismatch of [
    { projectId: "other" },
    { repository: "github.com/example/other" },
    { line: other.target.line },
    { base: "other" },
  ]) {
    await expect(
      prs.publicationAuthority(caller, { ...target, ...mismatch }),
    ).rejects.toMatchObject(denied);
  }
  const first = await check();
  if (!first) throw new Error("Missing publication authority");
  first.recheck();
  const stored = vi.spyOn(prs, "storedState").mockReturnValueOnce("closed");
  expect(first.recheck).toThrow();
  stored.mockRestore();
  expect((await control("pause", 1)).status).toBe(200);
  await expect(check()).rejects.toMatchObject(denied);
  expect((await control("resume", 2)).status).toBe(200);
  expect(first.recheck).toThrow();
  const resumed = await check();
  if (!resumed) throw new Error("Missing resumed authority");
  expect(resumed.generation).toBe(3);
  const hold = questions.file(caller, { question: "Confirm contrast?" });
  chats.deliver(caller.agentId, "Pending input");
  await reconciled(() => starts.slot(first.reference)?.state === "waiting");
  await expect(check()).rejects.toMatchObject(denied);
  await post(`/api/attention/questions/${hold.id}/answer`, { answer: "Yes" });
  await reconciled(() => settled(first.reference));
  const last = await check();
  if (!last) throw new Error("Missing new lease");
  expect(last.ticket).toBe(resumed.ticket);
  expect(resumed.recheck).toThrow();
  expect((await control("end", 3)).status).toBe(200);
  expect(last.recheck).toThrow();
  await stop();
  await boot(2000);
  expect(await starts.requestApproval(planner, versionId, versionId)).toEqual(gate.receipt);
  expect((await gate.approve()).status).toBe(409);
  expect(await starts.dispatch(last.reference)).toMatchObject({ workspaceId: caller.workspaceId });
  await expect(check()).rejects.toMatchObject(denied);
});

it("reads authorized progress and ended plans only for the user's selected project", async () => {
  const { project, caller, propose, file } = await consent();
  const revision = propose("new", [plan(cardId)]);
  const gate = await file(revision);
  const read = (id: string) => `/api/supervision-dispatch/projects/${id}/plans`;
  const plans = async () =>
    parse(SupervisionPlans, await (await server.request("GET", read(project.id))).json(), "plans");
  const token = server.agentTokens.issue(caller);
  expect(
    (
      await server.request("GET", read(project.id), undefined, {
        "x-pi-spore-token": "",
        authorization: `Bearer ${token}`,
      })
    ).status,
  ).toBe(401);
  expect(await plans()).toMatchObject([{ versionId, state: "ended" }]);
  expect((await gate.approve()).status).toBe(200);
  expect(await plans()).toMatchObject([
    {
      versionId: revision,
      generation: 1,
      state: "active",
      next: [cardId],
      members: [{ title: "Improve contrast", state: "ready" }],
    },
    { versionId, state: "ended" },
  ]);
  const other = join(scratch, "other");
  execFileSync("git", ["init", "-q", other]);
  const second = parse(
    Type.Object({ project: Project }),
    await post("/api/projects", { path: other }),
    "project",
  );
  expect(await (await server.request("GET", read(second.project.id))).json()).toEqual([]);
  const foreign = await chats.activeWorker((await workspaces.planner(second.project.id)).id);
  const response = await exchange(
    foreign.id,
    "supervision/request-approval",
    { versionId: revision },
    "foreign",
  );
  expect(response.status).toBe(404);
  versionId = revision;
  expect((await control("end", 1)).status).toBe(200);
  await schedule();
  expect(starts.plan(versionId)?.state).toBe("ended");
  expect(server.services.jobs.list({ kind: reconcile, key: versionId })).toHaveLength(0);
  expect(cards.get(cardId).workspaceId).toBeUndefined();
});

it("authorizes only the reviewed members at the chosen limit and wakes the scheduler once across replay", async () => {
  const { project, caller, propose, file } = await consent();
  const audit = await addCard(project.id, "Audit");
  const other = await addCard(project.id, "Independent");
  versionId = propose("group", [
    { ...plan(cardId), after: [{ kind: "overlap", cardId: audit, reason: "Shared styles" }] },
    { ...plan(audit), result: { kind: "non-code", summary: "Report", base: "main" } },
    plan(other),
  ]);
  const gate = await file(versionId);
  expect(gate.subject).toMatchObject({
    activeLimit: 2,
    model: "spore/auto",
    issues: [],
    members: [
      { cardId, prerequisites: [{ versionId, cardId: audit }] },
      { cardId: audit, result: { base: "main" } },
      { cardId: other },
    ],
  });
  const unrelated = propose("unrelated", [plan(await addCard(project.id, "Unrelated"))]);
  await expect(starts.requestApproval(caller, unrelated, versionId)).rejects.toMatchObject({
    code: "idempotency_mismatch",
  });
  await file(unrelated);
  await replace(caller.agentId);
  expect((await server.request("POST", `/api/agents/${caller.agentId}/close`, {})).status).toBe(
    200,
  );
  await schedule();
  expect((await homeItems()).filter((item) => item.kind === "approval")).toHaveLength(2);
  expect(starts.plan(versionId)).toBeUndefined();
  expect((await gate.approve({ activeLimit: 1 })).status).toBe(200);
  await reconciled(() => !!cards.get(audit).workspaceId);
  expect(await starts.currentWork(versionId)).toMatchObject({
    activeLimit: 1,
    working: 1,
    next: [other],
    members: [
      { cardId, state: "waiting" },
      { cardId: audit, workspaceId: cards.get(audit).workspaceId },
      { cardId: other, state: "ready" },
    ],
  });
  expect((await gate.approve()).status).toBe(409);
  await control("pause", 1);
  await server.request("PATCH", `/api/kanban/cards/${other}`, { body: "Different outcome" });
  await schedule(2000);
  await control("resume", 2);
  await reconciled(exceptionOpen);
  expect((await starts.currentWork(versionId))?.members[2]).toMatchObject({
    state: "blocked",
    reason: "Card, blockers, dependencies or target changed",
    decisionId: expect.any(String),
  });
  expect(workspaces.list().filter((w) => !w.planner)).toHaveLength(1);
  await control("end", 3);
});

it("rejects agent decisions and edits, then preserves decline and the original request receipt", async () => {
  const { caller, propose, file } = await consent();
  versionId = propose("single", [plan(cardId)]);
  const gate = await file(versionId);
  const token = server.agentTokens.issue(caller);
  expect(
    (await gate.approve({}, { "x-pi-spore-token": "", authorization: `Bearer ${token}` })).status,
  ).toBe(401);
  expect((await gate.approve({ activeLimit: 0 })).status).toBe(400);
  expect(
    (await gate.approve({ members: [{ ...gate.subject.members[0], checks: ["Skip"] }] })).status,
  ).toBe(422);
  const sent = nextJob(caller.agentId, "done");
  expect((await server.request("POST", `${gate.url}/decline`, { note: "Revise" })).status).toBe(
    200,
  );
  await sent;
  await stop();
  await boot(1000);
  expect(await starts.requestApproval(caller, versionId, versionId)).toEqual(gate.receipt);
  expect((await gate.read()).state).toBe("declined");
  expect(starts.plan(versionId)).toBeUndefined();
});

it("requires revision for missing bases, unbound outside work, superseded and materially changed plans", async () => {
  const { project, propose, file } = await consent();
  const outside = await addCard(project.id, "Outside");
  await server.request("PATCH", `/api/kanban/cards/${cardId}`, {
    blockedBy: [{ kind: "card", id: outside }],
  });
  const missing = propose("missing", [
    { ...plan(cardId), result: { kind: "non-code", summary: "Audit" } },
  ]);
  const incomplete = await file(missing);
  expect(incomplete.subject.issues).toHaveLength(2);
  expect((await incomplete.approve()).status).toBe(409);
  await server.request("PATCH", `/api/kanban/cards/${cardId}`, { blockedBy: [] });
  const first = propose("first", [plan(cardId)], missing);
  const old = await file(first);
  const second = propose("second", [plan(cardId)], first);
  expect((await old.approve()).status).toBe(409);
  const latest = await file(second);
  await server.request("PATCH", `/api/kanban/cards/${cardId}`, { body: "Changed" });
  expect((await latest.approve()).status).toBe(409);
  for (const id of [missing, first, second]) expect(starts.plan(id)).toBeUndefined();
});

it("rolls back plan and decision together on failure and refuses a conflicting grant", async () => {
  const { caller, propose, file } = await consent();
  versionId = propose("first", [plan(cardId)]);
  const gate = await file(versionId);
  const conflicting = await file(propose("second", [plan(cardId)]));
  let fail = true;
  questions.onDecisionChange(() => {
    if (fail && starts.plan(versionId)) throw new ApiError(409, "abort", "Abort decision");
  });
  expect((await gate.approve()).status).toBe(409);
  expect((await gate.read()).state).toBe("open");
  expect(starts.plan(versionId)).toBeUndefined();
  fail = false;
  const sent = nextJob(caller.agentId, "done");
  expect((await gate.approve()).status).toBe(200);
  await sent;
  expect(await starts.requestApproval(caller, versionId, versionId)).toEqual(gate.receipt);
  expect((await conflicting.approve()).status).toBe(409);
  expect((await starts.currentWork(versionId))?.next).toEqual([cardId]);
});

function reconciled(condition: () => boolean) {
  return new Promise<void>((resolve, reject) => {
    const jobs = server.services.jobs;
    const check = () => {
      const [job] = jobs.list({ kind: reconcile, key: versionId });
      if (job?.error) reject(new Error(job.error));
      if (job?.state === "waiting" && condition()) resolve();
    };
    jobs.onChange(check);
    check();
  });
}

// The runner publishes waiting before applying wakes latched during that pass.
async function drained() {
  const jobs = server.services.jobs;
  do {
    await reconciled(() => true);
  } while (jobs.list({ kind: reconcile, key: versionId, states: ["running"] }).length);
}

async function ask(workspaceId: string, agentId: string) {
  const token = server.agentTokens.issue({ workspaceId, agentId });
  const response = await server.request(
    "POST",
    "/api/bridge/questions",
    { question: "Private question" },
    { authorization: `Bearer ${token}` },
  );
  return parse(Type.Object({ question: Question }), await response.json(), "question").question.id;
}

function exceptionOpen() {
  const projectId = cards.get(cardId).projectId as string;
  const ids = workspaces.list({ projectId }).map((w) => w.id);
  return questions.openDecisions(new Set(ids)).some((d) => d.supervised?.versionId === versionId);
}

const settled = (reference: string) => {
  const work = starts.work(reference);
  return !!work && !work.busy && !work.pending;
};

it("delegates one exact draft, fills freed capacity and verifies accepted results after a paused restart", async () => {
  const { project, caller, propose } = await consent();
  await schedule();
  const second = await addCard(project.id, "Focus");
  const third = await addCard(project.id, "Labels");
  const cardIds = [cardId, second, third];
  const proposal: ProposeSupervisionRequest = {
    selection: { cardIds },
    plans: cardIds.map((id) => ({
      ...plan(id),
      result: { kind: "non-code", summary: "Audit", base: "main" },
    })),
  };
  const saved = await exchange(caller.agentId, "supervision/propose", proposal, "call");
  versionId = parse(SupervisionDraft, await saved.json(), "draft").versionId;
  propose("unrelated", [plan(await addCard(project.id, "Not selected"))]);
  const planner = await replace(caller.agentId);
  const request = async () => {
    const result = await exchange(planner, "supervision/request-approval", { versionId }, "call");
    expect(result.status).toBe(201);
    return parse(SupervisionApprovalReceipt, await result.json(), "receipt");
  };
  const gate = await request();
  expect(await request()).toEqual(gate);
  expect((await homeItems()).filter((item) => item.kind === "approval")).toHaveLength(1);
  expect(starts.plan(versionId)).toBeUndefined();
  const approve = (id: string) =>
    server.request("POST", `/api/attention/approvals/${id}/approve`, {});
  expect((await approve(gate.approvalId)).status).toBe(200);
  await reconciled(() => !!cards.get(second).workspaceId);
  expect(await starts.currentWork(versionId)).toMatchObject({ working: 2, next: [third] });
  expect(cards.get(third).workspaceId).toBeUndefined();

  async function submit(id: string) {
    const workspaceId = cards.get(id).workspaceId;
    if (!workspaceId) throw new Error("Missing dispatch");
    const chatId = (await chats.activeWorker(workspaceId)).id;
    const grant = await starts.authority(workspaceId, chatId);
    if (!grant) throw new Error("Missing coverage");
    await reconciled(() => settled(grant.reference));
    const path = "audit.md";
    await artifacts.write({ scope: "workspace", id: workspaceId }, path, "Report");
    const response = await exchange(chatId, "supervision/results", { path }, "submit");
    const { approvalId } = parse(ResultReceipt, await response.json(), "submission");
    await reconciled(() => !starts.slot(grant.reference));
    return { approvalId, reference: grant.reference, workspaceId };
  }
  const first = await submit(cardId);
  await reconciled(() => !!cards.get(third).workspaceId);
  expect(await starts.currentWork(versionId)).toMatchObject({
    working: 2,
    members: [
      { state: "waiting", decisionId: first.approvalId },
      { cardId: second },
      { cardId: third },
    ],
  });
  const results = [first, await submit(second), await submit(third)];
  expect((await control("pause", 1)).status).toBe(200);
  for (const { approvalId } of results) expect((await approve(approvalId)).status).toBe(200);
  await drained();
  await schedule(31 * 86_400_000);
  await reconciled(() => results.every(({ reference }) => starts.work(reference)?.pending));
  expect(await request()).toEqual(gate);
  expect(await starts.currentWork(versionId)).toMatchObject({ state: "paused", working: 0 });
  expect((await control("resume", 2)).status).toBe(200);
  await reconciled(() =>
    results.every(({ reference }) => settled(reference) && !starts.slot(reference)),
  );
  expect(await starts.currentWork(versionId)).toMatchObject({
    working: 0,
    members: results.map((result) => ({
      workspaceId: result.workspaceId,
      approvalId: result.approvalId,
      state: "complete",
    })),
  });
  expect(workspaces.list().filter((w) => !w.planner)).toHaveLength(3);
});

it("replays a waiting review and resumes a returned result before releasing its dependent", async () => {
  const { project, propose } = await consent();
  const audit = await addCard(project.id, "Audit");
  versionId = propose("report", [
    { ...plan(audit), result: { kind: "non-code", summary: "Report", base: "main" } },
    { ...plan(cardId), after: [{ kind: "prerequisite", cardId: audit, reason: "Needs report" }] },
  ]);
  const source = { cardId: audit, reference: "report" };
  authorize(versionId, [
    source,
    { cardId, reference: "dependent", bindings: [{ ...source, projectId: project.id, versionId }] },
  ]);
  const { workspaceId, chatId } = await delivered("report");
  await schedule();
  const submit = async (key: string) => {
    const response = await exchange(chatId, "supervision/results", { path: "work.md" }, key);
    expect(response.status).toBe(201);
    return parse(ResultReceipt, await response.json(), "receipt");
  };
  const first = await submit("first");
  await reconciled(() => !starts.slot("report"));
  await schedule(31 * 86_400_000); // Expire the HTTP receipt while the review is open.
  expect(await submit("first")).toEqual(first);
  expect((await exchange(chatId, "supervision/results", { path: "other" }, "first")).status).toBe(
    422,
  );
  expect((await homeItems()).filter((item) => item.kind === "approval")).toHaveLength(1);
  const feedback = nextJob(chatId, "done");
  await post(`/api/attention/approvals/${first.approvalId}/decline`, { note: "Add examples" });
  await feedback;
  await reconciled(() => settled("report"));
  expect(await homeQuestions()).toEqual([]);
  expect(cards.get(cardId).workspaceId).toBeUndefined();
  await artifacts.write({ scope: "workspace", id: workspaceId }, "work.md", "Report with examples");
  const second = await submit("revision");
  expect(second.version).toBe(2);
  await reconciled(() => !starts.slot("report"));
  await post(`/api/attention/approvals/${second.approvalId}/approve`, {});
  await reconciled(() => settled("dependent"));
  expect((await starts.currentWork(versionId))?.members[0]).toMatchObject({
    state: "complete",
    approvalId: second.approvalId,
  });
  await control("end", 1);
});

it("refuses unassigned submissions and rechecks the grant after reading the result", async () => {
  const submit = (id: string, key: string, body = {}) =>
    exchange(id, "supervision/results", { path: "work.md", ...body }, key);
  const pr = await delivered();
  expect((await submit(pr.chatId, "pr")).status).toBe(403);
  const audit = await audits();
  const root = audit.sources[0] as string;
  authorize(audit.versionId, [{ cardId: root, reference: "report" }]);
  const { workspaceId, chatId } = await delivered("report");
  const stage = chats.createStage(workspaceId, { role: "worker", title: "Stage" });
  expect((await submit(stage.id, "stage")).status).toBe(403);
  expect((await submit(chatId, "binding", { cardId: root })).status).toBe(400);
  expect((await submit(chatId, "path", { path: "../work.md" })).status).toBe(400);
  versionId = audit.versionId;
  const read = artifacts.readWorkspaceText;
  vi.spyOn(artifacts, "readWorkspaceText").mockImplementationOnce(async (...args) => {
    const file = await read(...args);
    await control("end", 1);
    return file;
  });
  expect((await submit(chatId, "end")).status).toBe(403);
  expect(starts.plan(versionId)?.state).toBe("ended");
  expect((await homeItems()).filter((item) => item.kind === "approval")).toEqual([]);
});

it("holds a changed member and its dependent through restart and answer until the original scope returns", async () => {
  const other = await addCard(cards.get(cardId).projectId as string, "Independent");
  const audit = await audits([other]);
  versionId = audit.versionId;
  const [root, waiting] = audit.sources as [string, string];
  const sources = [
    { cardId: root, reference: "fixture" },
    { cardId: waiting, reference: "waiting" },
  ];
  authorize(
    versionId,
    [
      ...sources,
      {
        cardId,
        reference: "dependent",
        bindings: sources.map((m) => ({ ...m, projectId: audit.project.id, versionId })),
      },
      { cardId: other, reference: "other" },
    ],
    3,
  );
  const edit = (body: string) => server.request("PATCH", `/api/kanban/cards/${root}`, { body });
  await edit("Private change");
  await schedule();
  await reconciled(() => settled("other") && settled("waiting") && exceptionOpen());
  const [question] = await homeQuestions();
  if (!question) throw new Error("Missing scope decision");
  expect(question.question).not.toContain("Private");
  expect(question.recommended).toBe(0);
  await schedule(2000);
  const send = vi.spyOn(chats, "deliverAssigned");
  await edit("Another change");
  await reconciled(() => true);
  expect(await homeQuestions()).toMatchObject([{ id: question.id }]);
  await post(`/api/attention/questions/${question.id}/answer`, { answer: "Restore the plan" });
  await reconciled(() => true);
  expect((await starts.currentWork(versionId))?.members.map((m) => m.decisionId)).toEqual([
    question.id,
    undefined,
    question.id,
    undefined,
  ]);
  expect(cards.get(root).workspaceId).toBeUndefined();
  await edit("");
  await reconciled(() => settled("fixture"));
  expect(cards.get(cardId).workspaceId).toBeUndefined();
  expect(await homeQuestions()).toEqual([]);
  expect(send).not.toHaveBeenCalled();
  await control("end", 1);
});

it("takes a failed consultation to Home once and rejects the late adviser reply", async () => {
  const { workspaceId, chatId } = await delivered();
  const { projectId } = workspaces.get(workspaceId);
  const planner = await chats.activeWorker((await workspaces.planner(projectId)).id);
  await schedule();
  await reconciled(() => true);
  const send = vi
    .spyOn(agents.manager(), "prompt")
    .mockRejectedValueOnce(new Error("Private send failure"));
  const response = await exchange(
    chatId,
    "project-questions",
    {
      question: "Private question",
      scope: "Private scope",
      disposition: "conflict",
    },
    "ask",
  );
  const { requestId } = parse(ProjectQuestionReceipt, await response.json(), "ask");
  const issue = { projectId, versionId, cardId, issueId: requestId };
  await reconciled(() => !!exchanges.decision(issue));
  const [question] = await homeQuestions();
  if (!question) throw new Error("Missing consultation decision");
  expect(question.question).not.toContain("Private");
  expect(exchanges.decision(issue)?.id).toBe(question.id);
  expect(send).toHaveBeenCalledTimes(1);
  expect(
    (
      await exchange(
        planner.id,
        "project-answers",
        {
          kind: "sourced",
          requestId,
          answer: "Continue",
          sources: ["Guide"],
        },
        "late",
      )
    ).status,
  ).toBe(409);
  expect(starts.slot("fixture")).toBeUndefined();
  await post(`/api/attention/questions/${question.id}/answer`, { answer: "Review first" });
  await drained();
  expect(send).toHaveBeenCalledTimes(1);
  const edit = (body: string) => server.request("PATCH", `/api/kanban/cards/${cardId}`, { body });
  await edit("Conflict");
  await drained();
  await edit("");
  await reconciled(() => settled("fixture") && send.mock.calls.length === 2);
  expect(send.mock.calls.at(-1)?.slice(0, 2)).toEqual([
    chatId,
    expect.stringContaining("Review first"),
  ]);
  await control("end", 1);
});

it("fills two slots, retains running work and admits queued PR feedback before fresh work", async () => {
  const project = await projects.get(cards.get(cardId).projectId as string);
  const ids = [cardId];
  for (const title of ["B", "C", "D"]) ids.push(await addCard(project.id, title));
  const refs = ["fixture", "b", "c", "d"];
  versionId = drafts.propose(
    project,
    { key: "four", hash: "four" },
    {
      selection: { cardIds: ids },
      plans: ids.map(plan),
    },
  ).versionId;
  authorize(
    versionId,
    ids.map((cardId, i) => ({ cardId, reference: refs[i] as string })),
    2,
  );
  const script = join(scratch, "hang.json");
  writeFileSync(script, JSON.stringify({ worker: ["hang"] }));
  await schedule(1000, script);
  await reconciled(() => settled("fixture") && settled("b"));
  const [a, b] = (await starts.currentWork(versionId))?.members ?? [];
  if (!a?.workspaceId || !a.chatId || !b?.workspaceId || !b.chatId)
    throw new Error("Missing workers");
  expect(workspaces.list()).toHaveLength(2);
  const run = await pipelines.start(b.workspaceId, {
    pipeline: "default",
    brief: "Test",
    askingAgentId: b.chatId,
  });
  await ask(b.workspaceId, b.chatId);
  vi.spyOn(prs, "storedOpen").mockImplementation((id) =>
    id === a.workspaceId
      ? {
          number: 1,
          url: "https://example.invalid/1",
          title: "Contrast",
          state: "open",
          base: "main",
          line: workspaces.get(id).line as string,
          draft: false,
          headId: "head",
          review: "none",
          mergeable: "unknown",
          checks: [
            { name: "Build", state: "fail" },
            { name: "Tests", state: "pending" },
          ],
        }
      : undefined,
  );
  cards.workChanged(a.workspaceId, "review", "opened");
  await reconciled(() => settled("c"));
  expect(starts.slot("b")?.state).toBe("active");
  expect(starts.work("b")?.busy).toBe(true);
  const send = vi.spyOn(agents.manager(), "prompt");
  const create = vi.spyOn(workspaces, "create");
  const held = nextJob(a.chatId, "waiting");
  const feedback = chats.deliver(a.chatId, "Private feedback");
  await held;
  const view = await starts.currentWork(versionId);
  expect(view).toMatchObject({ activeLimit: 2, working: 2, next: [cardId, ids[3]] });
  expect(view?.members[1]?.runId).toBe(run.id);
  expect(JSON.stringify(view)).not.toContain("Private");
  const c = view?.members[2];
  if (!c?.workspaceId || !c.chatId) throw new Error("Missing C");
  await ask(c.workspaceId, c.chatId);
  await reconciled(() => settled("d") && !chats.deliveryPending(feedback));
  expect(send.mock.calls.map(([id]) => id)).toEqual([a.chatId, expect.any(String)]);
  expect(send).toHaveBeenCalledBefore(create);
  expect(workspaces.list()).toHaveLength(4);
  expect(exceptionOpen()).toBe(false);
  vi.spyOn(prs, "waitingForUser").mockImplementation((id) => id === a.workspaceId);
  await addCard(project.id, "Refresh");
  await reconciled(exceptionOpen);
  expect((await starts.currentWork(versionId))?.members[0]).toMatchObject({
    state: "blocked",
    prNumber: 1,
    decisionId: expect.any(String),
  });
  expect(send).toHaveBeenCalledTimes(2);
  expect(server.services.jobs.list({ kind: reconcile })).toHaveLength(1);
  await control("end", 1);
});

async function pair() {
  const project = await projects.get(cards.get(cardId).projectId as string);
  const other = await addCard(project.id, "Second");
  versionId = drafts.propose(
    project,
    { key: "returns", hash: "returns" },
    {
      selection: { cardIds: [cardId, other] },
      plans: [plan(cardId), plan(other)],
    },
  ).versionId;
  authorize(versionId, [{ cardId }, { cardId: other, reference: "second" }]);
}

it("keeps an active return ahead of younger input when a decision holds it through Pause", async () => {
  await pair();
  const a = await delivered();
  release("fixture");
  const b = await delivered("second");
  release("second");
  const held = nextJob(b.chatId, "waiting");
  chats.deliver(b.chatId, "Older input");
  await held;
  expect(await starts.reacquire("second")).toEqual(b);
  const ticket = starts.slot("second")?.ticket;
  await control("pause", 1);
  const question = await ask(b.workspaceId, b.chatId);
  const waiting = nextJob(a.chatId, "waiting");
  const younger = chats.deliver(a.chatId, "Younger input");
  await waiting;
  await schedule();
  await reconciled(() => starts.slot("second")?.state === "waiting");
  expect(starts.slot("second")?.ticket).toBe(ticket);
  await post(`/api/attention/questions/${question}/answer`, { answer: "Yes" });
  await control("resume", 2);
  await reconciled(() => settled("second") || settled("fixture"));
  expect(starts.slot("second")).toEqual({ state: "active", ticket });
  expect(settled("second")).toBe(true);
  expect(chats.deliveryPending(younger)).toBe(true);
  await control("end", 3);
});

it("keeps capacity after a run stops until its busy stage settles", async () => {
  await pair();
  const { workspaceId, chatId, script } = await workerRun(["hang"]);
  await schedule(2000, script);
  const run = await pipelines.start(workspaceId, {
    pipeline: "default",
    brief: "Test",
    askingAgentId: chatId,
  });
  await reconciled(() => {
    const id = pipelines.get(run.id).workerAgentId;
    return !!id && chats.get(id).status === "busy" && !starts.work("fixture")?.pending;
  });
  const worker = pipelines.get(run.id).workerAgentId;
  if (!worker) throw new Error("Missing stage");
  await ask(workspaceId, chatId);
  const held = nextJob(chatId, "waiting");
  pipelines.stop(run.id, "Stop during worker turn");
  await held;
  await reconciled(() => true);
  expect(starts.work("fixture")?.busy).toBe(true);
  expect(starts.slot("fixture")?.state).toBe("active");
  expect(workspaces.list()).toHaveLength(1);
  await agents.manager().abort(worker);
  await reconciled(() => settled("second"));
  expect(starts.slot("fixture")?.state).toBe("waiting");
  expect(workspaces.list()).toHaveLength(2);
  await control("end", 1);
});

it("passes a blocked older return after Pause and admits a failed send only on retry", async () => {
  await pair();
  const a = await delivered();
  await ask(a.workspaceId, a.chatId);
  await schedule();
  await reconciled(() => settled("second"));
  const b = await starts.dispatch("second");
  if (b.status !== "started") throw new Error(b.reason);
  await control("pause", 1);
  const question = await ask(b.workspaceId, b.chatId);
  await reconciled(() => !starts.slot("second"));
  const first = chats.deliver(a.chatId, "Still blocked");
  const waiting = nextJob(b.chatId, "waiting");
  await post(`/api/attention/questions/${question}/answer`, { answer: "Yes" });
  const id = await waiting;
  const ticket = starts.slot("fixture")?.ticket;
  const retryTicket = starts.slot("second")?.ticket;
  expect(ticket).toBeLessThan(retryTicket as number);
  const send = vi.spyOn(agents.manager(), "prompt").mockRejectedValueOnce(new Error("Failed send"));
  await control("resume", 2);
  await reconciled(
    () =>
      !!chats.get(b.chatId).deliveryError &&
      starts.slot("second")?.state === "waiting" &&
      exceptionOpen(),
  );
  expect(starts.slot("second")?.ticket).toBe(retryTicket);
  expect(send).toHaveBeenCalledTimes(1);
  const [failure] = (await homeQuestions()).filter((q) => q.recommended !== undefined);
  if (!failure) throw new Error("Missing send failure");
  await post(`/api/attention/questions/${failure.id}/answer`, { answer: "Check delivery" });
  await reconciled(() => true);
  expect(send).toHaveBeenCalledTimes(1);
  server.services.jobs.retry(id);
  await reconciled(() => settled("second"));
  expect(send).toHaveBeenCalledTimes(2);
  expect(starts.slot("second")).toEqual({ state: "active", ticket: retryTicket });
  expect(chats.deliveryPending(first)).toBe(true);
  expect(starts.slot("fixture")).toEqual({ state: "waiting", ticket });
  await control("end", 3);
});

it("holds unknown decisions globally, scopes owned questions and verifies outside results again", async () => {
  const other = await addCard(cards.get(cardId).projectId as string, "Independent");
  const audit = await audits([other]);
  versionId = audit.versionId;
  const bindings = [];
  for (const source of audit.sources) {
    const sent = delivery();
    const { workspace } = parse(
      StartCardResponse,
      await post(`/api/kanban/cards/${source}/start`, { isolation: "new" }),
      "start",
    );
    await sent;
    bindings.push(await audit.accept(source, workspace.id));
  }
  const [first] = bindings;
  if (!first) throw new Error("Missing audit");
  const scoped = await ask(first.workspaceId, (await chats.activeWorker(first.workspaceId)).id);
  const planner = await workspaces.planner(audit.project.id);
  const shared = await ask(planner.id, (await chats.activeWorker(planner.id)).id);
  authorize(
    versionId,
    [
      { cardId, bindings },
      { cardId: other, reference: "other" },
    ],
    2,
  );
  await schedule();
  await reconciled(() => true);
  expect((await starts.currentWork(versionId))?.next).toEqual([]);
  expect(cards.get(other).workspaceId).toBeUndefined();
  const answer = (id: string) => post(`/api/attention/questions/${id}/answer`, { answer: "Yes" });
  await answer(shared);
  await reconciled(() => settled("other"));
  expect((await starts.currentWork(versionId))?.members[0]?.decisionId).toBe(scoped);
  await audit.write(first.workspaceId, "Changed");
  await answer(scoped);
  await reconciled(exceptionOpen);
  expect((await starts.currentWork(versionId))?.members[0]?.state).toBe("blocked");
  expect(cards.get(cardId).workspaceId).toBeUndefined();
  const [uncertain] = await homeQuestions();
  if (!uncertain) throw new Error("Missing evidence decision");
  await answer(uncertain.id);
  await audit.accept(first.cardId, first.workspaceId, "replacement");
  await reconciled(() => settled("fixture"));
  expect(cards.get(cardId).workspaceId).toBeDefined();
  const copy = cards.get(other).workspaceId;
  if (!copy) throw new Error("Missing independent audit");
  await audit.accept(other, copy);
  await reconciled(() => settled("other") && !starts.slot("other"));
  expect((await starts.currentWork(versionId))?.members[1]?.state).toBe("complete");
  await audit.write(copy, "Replaced");
  expect((await starts.currentWork(versionId))?.members[1]?.state).toBe("blocked");
  await control("end", 1);
});

it("resumes only proven setup after an interrupted pass and never enrolls drafts or revoked grants", async () => {
  const project = await projects.get(cards.get(cardId).projectId as string);
  const other = await addCard(project.id, "Draft only");
  const draft = drafts.propose(
    project,
    { key: "draft", hash: "draft" },
    { selection: { cardIds: [other] }, plans: [plan(other)] },
  );
  activate(false);
  await schedule();
  expect(server.services.jobs.list({ kind: reconcile })).toHaveLength(0);
  expect(await starts.currentWork(draft.versionId)).toBeUndefined();
  activate(true);
  let race: number | undefined;
  workspaces.afterCopyCreated(async () => {
    race = (await manual()).status;
    await control("pause", 1);
    await control("resume", 2);
    await control("pause", 3);
    return undefined;
  });
  await server.request("PATCH", `/api/kanban/cards/${cardId}`, { labels: ["start"] });
  await reconciled(() => starts.plan(versionId)?.generation === 4);
  expect(race).toBe(409);
  const copy = onlyCopy();
  expect(chats.inWorkspace(copy.id)).toEqual([]);
  await schedule(2000);
  const enqueue = vi.spyOn(chats, "deliver");
  await control("resume", 4);
  await reconciled(() => settled("fixture"));
  expect(onlyCopy().id).toBe(copy.id);
  expect(enqueue).toHaveBeenCalledTimes(1);
  await control("end", 5);
  await schedule(3000);
  expect(
    server.services.jobs.list({ kind: reconcile, states: ["running", "waiting"] }),
  ).toHaveLength(0);
  expect(cards.get(other).workspaceId).toBeUndefined();
});

it("resolves new prerequisite workspaces from completed dispatch receipts after release", async () => {
  const { project, versionId, sources, accept } = await audits();
  const predecessors = sources.map((cardId) => ({ cardId, reference: cardId }));
  authorize(versionId, [
    ...predecessors,
    { cardId, bindings: predecessors.map((p) => ({ ...p, projectId: project.id, versionId })) },
  ]);
  expect(await dispatch()).toMatchObject({
    status: "held",
    reason: expect.stringContaining("receipt"),
  });
  for (const source of sources) {
    const { workspaceId } = await delivered(source);
    await accept(source, workspaceId);
    expect(release(source)).toBe(true);
  }
  const { workspaceId } = await delivered();
  expect(cards.get(cardId).workspaceId).toBe(workspaceId);
});

it.each(["the final checkout check", "the second prerequisite's final read"])(
  "holds delivery when an accepted prerequisite is replaced during %s",
  async (during) => {
    const { project, versionId, sources, accept, write } = await audits();
    const bindings = [];
    for (const source of sources) {
      const sent = delivery();
      const { workspace } = parse(
        StartCardResponse,
        await post(`/api/kanban/cards/${source}/start`, { isolation: "new" }),
        "start",
      );
      await sent;
      bindings.push(await accept(source, workspace.id));
    }
    authorize(versionId, [{ cardId, bindings }]);
    const [first, second] = bindings;
    if (!first || !second) throw new Error("Missing audit workspaces");
    vi.spyOn(projects.vcsFor(project), "verifyCheckout").mockImplementationOnce(async () => {
      if (during === "the final checkout check") await write(first.workspaceId, "Replacement");
      else {
        const read = artifacts.readWorkspaceText;
        vi.spyOn(artifacts, "readWorkspaceText").mockImplementation(async (id, path) => {
          const file = await read(id, path);
          if (id === second.workspaceId) await write(first.workspaceId, "Replacement");
          return file;
        });
      }
      return { ok: true };
    });
    const enqueue = vi.spyOn(chats, "deliver");
    expect(await dispatch()).toMatchObject({
      status: "held",
      reason: `Submission changed for card ${first.cardId}`,
    });
    expect(cards.get(cardId).workspaceId).toBeUndefined();
    expect(enqueue).not.toHaveBeenCalled();
  },
);

it("shows only the dispatched member and admits its pipeline, not a sibling's default", async () => {
  const project = await projects.get(cards.get(cardId).projectId as string);
  const { card } = parse(
    Type.Object({ card: Card }),
    await post("/api/kanban/cards", { title: "Other", projectId: project.id }),
    "card",
  );
  const member = {
    ...plan(cardId),
    slices: [{ scope: "Colors", pipeline: "light", reason: "Small change" }],
  };
  const { versionId } = drafts.propose(
    project,
    { key: "pair", hash: "pair" },
    {
      selection: { cardIds: [cardId, card.id] },
      activeLimit: 1,
      plans: [member, plan(card.id)],
    },
  );
  authorize(versionId, [{ cardId }]);
  const { workspaceId, chatId } = await delivered();
  const caller = bridge(workspaceId, chatId);
  expect((await caller.coverage("?versionId=other")).status).toBe(400);
  const coverage = parse(PlanCoverage, await (await caller.coverage()).json(), "coverage");
  expect(coverage).toEqual({
    versionId,
    cardId,
    outcome: member.outcome,
    scope: member.scope,
    checks: member.checks,
    slices: member.slices,
    result: member.result,
    allowedPipelines: ["light"],
  });
  expect((await caller.start({ approved: true })).status).toBe(400);
  expect((await caller.start()).status).toBe(403);
  server.services.jobs.stop();
  expect((await caller.start({ pipeline: "light" })).status).toBe(201);
  expect(pipelines.runsOf(workspaceId)).toMatchObject([
    { askingAgentId: chatId, pipelineId: "light", brief: "Check contrast" },
  ]);
});

it("rejects missing or different callers, model overrides and changed work at admission", async () => {
  const { workspaceId, chatId } = await delivered();
  const request = { pipeline: "default", brief: "Work" };
  const denied = { code: "supervision_denied" };
  await expect(pipelines.start(workspaceId, request)).rejects.toMatchObject(denied);
  await expect(
    pipelines.start(workspaceId, { ...request, askingAgentId: chatId, workerModel: "fake/other" }),
  ).rejects.toMatchObject(denied);
  const stage = chats.createStage(workspaceId, { role: "worker", title: "Stage" });
  const wrong = bridge(workspaceId, stage.id);
  expect((await wrong.coverage()).status).toBe(403);
  expect((await wrong.start()).status).toBe(403);
  await server.request("PATCH", `/api/kanban/cards/${cardId}`, { body: "Different scope" });
  const caller = bridge(workspaceId, chatId);
  expect((await caller.coverage()).status).toBe(403);
  expect((await caller.start()).status).toBe(403);
  expect(pipelines.runsOf(workspaceId)).toEqual([]);
});

it("rechecks revocation during preparation without blocking a direct user start", async () => {
  const { workspaceId, chatId } = await delivered();
  const caller = bridge(workspaceId, chatId);
  const project = await projects.get(onlyCopy().projectId);
  vi.spyOn(projects.vcsFor(project), "verifyCheckout").mockImplementationOnce(async () => {
    activate(false);
    return { ok: true };
  });
  expect((await caller.start()).status).toBe(403);
  expect(pipelines.runsOf(workspaceId)).toEqual([]);
  expect((await caller.coverage()).status).toBe(403);
  server.services.jobs.stop();
  expect((await userRun(workspaceId)).status).toBe(201);
});

const userRun = (workspaceId: string) =>
  server.request("POST", `/api/pipelines/workspaces/${workspaceId}/runs`, {
    pipeline: "default",
    brief: "User work",
  });

const done = { summary: "Done", tests: [{ name: "contrast" }] };
async function workerRun(worker: unknown[]) {
  await stop();
  const script = join(scratch, "script.json");
  writeFileSync(script, JSON.stringify({ worker }));
  await boot(1000, script);
  const { workspaceId, chatId } = await delivered();
  const dir = join(server.paths.root, "pipelines");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "default.toml"),
    'id = "default"\n[[stage]]\nname = "implement"\nrole = "worker"\ntier = "route"\n',
  );
  return { workspaceId, chatId, script };
}

it.each(["resume", "end"])(
  "lets running stages finish during Pause and admits one retained retry after %s",
  async (action) => {
    const { workspaceId, chatId, script } = await workerRun([{ error: "usage limit" }, done]);
    const blocked = nextJob(workspaceId, "waiting", "pipelines.stage");
    expect((await bridge(workspaceId, chatId).start()).status).toBe(201);
    await control("pause", 1);
    const job = await blocked;
    const [run] = pipelines.runsOf(workspaceId);
    if (!run) throw new Error("Missing run");
    if (!run.blocked)
      await new Promise<void>((resolve) =>
        pipelines.onChange(() => {
          if (pipelines.get(run.id).blocked) resolve();
        }),
      );
    expect(pipelines.get(run.id).blocked).toContain("usage limit");
    expect(release("fixture")).toBe(true);
    const paused = nextJob(workspaceId, "waiting", "pipelines.stage");
    expect((await server.request("POST", `/api/pipelines/runs/${run.id}/retry`)).status).toBe(200);
    await paused;
    const held = nextJob(workspaceId, "waiting", "pipelines.stage");
    server.services.jobs.retry(job);
    await held;
    expect(pipelines.get(run.id).turns[0]?.attempts).toBeUndefined();
    await stop();
    await boot(2000, script);
    if (server.services.jobs.get(job)?.state !== "waiting")
      await nextJob(workspaceId, "waiting", "pipelines.stage");
    expect(pipelines.get(run.id).turns[0]?.attempts).toBeUndefined();
    await control(action, 2);
    const ended = new Promise<PipelineRun>((resolve) => pipelines.afterRunEnded(resolve));
    if (action === "end") {
      expect(
        (await server.request("POST", "/api/supervision-dispatch/plans/continue", { workspaceId }))
          .status,
      ).toBe(200);
    } else expect(await starts.reacquire("fixture")).toMatchObject({ status: "started" });
    starts.wake("fixture");
    starts.wake("fixture");
    expect(await ended).toMatchObject({ state: "passed", turns: [{ attempts: 2 }] });
    if (action === "end") {
      const caller = bridge(workspaceId, chatId);
      expect((await caller.start()).status).toBe(403);
      expect((await caller.cut(run.id)).status).toBe(403);
    }
  },
);

it.each(["stops", "blocks again"])(
  "holds a retry prompt when its source run %s before delivery",
  async (event) => {
    const { workspaceId, chatId } = await workerRun([{ error: "usage limit" }, done]);
    const blocked = new Promise<PipelineRun>((resolve) =>
      pipelines.onChange(() => {
        const [run] = pipelines.runsOf(workspaceId);
        if (run?.blocked) resolve(run);
      }),
    );
    expect((await bridge(workspaceId, chatId).start()).status).toBe(201);
    const run = await blocked;
    const worker = run.workerAgentId;
    if (!worker) throw new Error("Missing worker");
    const manager = agents.manager();
    const prompt = manager.prompt.bind(manager);
    const sends = vi.spyOn(manager, "prompt").mockImplementation(async (...args) => {
      if (args[0] === worker) {
        if (event === "blocks again") throw new Error("Send refused");
        pipelines.stop(run.id, "Stopped during admission");
      }
      return prompt(...args);
    });
    const held = nextJob(worker, "waiting");
    const failed = new Promise<void>((resolve) =>
      server.services.jobs.onChange((job) => {
        if (
          job.kind === "pipelines.stage" &&
          job.key === workspaceId &&
          job.state === "waiting" &&
          job.error
        )
          resolve();
      }),
    );
    expect((await server.request("POST", `/api/pipelines/runs/${run.id}/retry`)).status).toBe(200);
    const job = await held;
    if (event === "blocks again") await failed;
    const retry = nextJob(worker, "waiting");
    server.services.jobs.retry(job);
    await retry;
    expect(sends.mock.calls.filter(([id]) => id === worker)).toHaveLength(1);
    expect(starts.work("fixture")?.pending).toBe(true);
  },
);

async function reusableWorker() {
  const { workspaceId, chatId, script } = await workerRun([done, "hang"]);
  const passed = new Promise<PipelineRun>((resolve) => pipelines.afterRunEnded(resolve));
  expect((await bridge(workspaceId, chatId).start()).status).toBe(201);
  const run = await passed;
  const worker = run.workerAgentId;
  if (!worker) throw new Error("Missing worker");
  return { workspaceId, chatId, script, run, worker };
}

it("keeps an older stage delivery held when an ordinary run reuses its worker", async () => {
  const { chatId, run, worker } = await reusableWorker();
  expect(release("fixture")).toBe(true);
  const held = nextJob(worker, "waiting");
  const id = chats.deliver(worker, "Pending stage input");
  const job = await held;
  expect(await starts.reacquire("fixture")).toMatchObject({ status: "started" });
  const woken = nextJob(worker, "waiting");
  const reuse = await pipelines.cut(run.id, ["Trim"], chatId);
  // Model a pre-existing ordinary reuse: its run has no supervision receipt.
  server.store.run("DELETE FROM supervision_dispatch_runs WHERE runId = ?", reuse.id);
  await control("end", 1);
  await woken;
  expect(pipelines.get(reuse.id).workerAgentId).toBe(worker);
  const retried = nextJob(worker, "waiting");
  server.services.jobs.retry(job);
  await retried;
  expect(chats.deliveryPending(id)).toBe(true);
});

it("holds legacy stage input across ordinary reuse, restart and raw retry until manual release", async () => {
  const { workspaceId, chatId, script, run, worker } = await reusableWorker();
  await control("end", 1);
  await stop();
  await boot(2000, script, undefined, true);
  const held = nextJob(worker, "waiting");
  const id = chats.deliver(worker, "Older input");
  const job = await held;
  const woken = nextJob(worker, "waiting");
  const reuse = await pipelines.cut(run.id, ["Trim"], chatId);
  await woken;
  expect(pipelines.get(reuse.id).workerAgentId).toBe(worker);
  await stop();
  await boot(3000, script);
  const settled = async () => {
    if (server.services.jobs.get(job)?.state === "running")
      await new Promise<void>((resolve) =>
        server.services.jobs.onChange((j) => {
          if (j.id === job && j.state !== "running") resolve();
        }),
      );
    expect(chats.deliveryPending(id)).toBe(true);
  };
  await settled();
  server.services.jobs.retry(job);
  await settled();
  const sent = nextJob(worker, "done");
  expect(
    (await server.request("POST", "/api/supervision-dispatch/plans/continue", { workspaceId }))
      .status,
  ).toBe(200);
  await sent;
  expect(chats.deliveryPending(id)).toBe(false);
});

it.each(["supervised", "ordinary"])(
  "applies live supervision to gate rechecks by run receipt in a claimed workspace: %s run",
  async (kind) => {
    const { workspaceId, chatId, script } = await workerRun([done]);
    writeFileSync(
      script,
      JSON.stringify({ worker: [done], reviewer: [{ summary: "Good", verdict: "approve" }] }),
    );
    writeFileSync(
      join(server.paths.root, "pipelines", "default.toml"),
      `id = "default"
[[stage]]
name = "implement"
role = "worker"
tier = "route"
[[stage]]
name = "review"
role = "reviewer"
[[stage]]
name = "gates"
gates = ["test"]`,
    );
    const dir = join(scratch, "repo", ".pi-spore");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "config.toml"),
      `[actions.test]\nrepeatable_test = true\nrun = ${JSON.stringify([process.execPath, "-e", "process.exit(1)"])}\n`,
    );
    const waiting = new Promise<PipelineRun>((resolve) =>
      pipelines.onChange(() => {
        const [run] = pipelines.runsOf(workspaceId);
        if (run?.recheck) resolve(run);
      }),
    );
    const started =
      kind === "supervised"
        ? await bridge(workspaceId, chatId).start()
        : await userRun(workspaceId);
    expect(started.status).toBe(201);
    const run = await waiting;
    const failureId = run.recheck?.failureId as string;
    const user = () =>
      server.request("POST", `/api/pipelines/runs/${run.id}/recheck`, { failureId });
    activate(false);
    if (kind === "supervised") {
      await expect(
        pipelines.recheck(run.id, failureId, { workspaceId, agentId: chatId }),
      ).rejects.toMatchObject({ code: "supervision_denied" });
      expect((await user()).status).toBe(403);
      activate(true);
    }
    const ended = new Promise<PipelineRun>((resolve) => pipelines.afterRunEnded(resolve));
    expect((await user()).status).toBe(200);
    expect((await ended).gateRuns[0]?.attempts).toHaveLength(3);
  },
);

it("allows cuts only on supervised runs, not user runs reporting to the same chat", async () => {
  const setup = vi.spyOn(pipelinesModule, "setup");
  const { workspaceId, chatId } = await workerRun([done, done]);
  const host = setup.mock.calls[0]?.[0];
  setup.mockRestore();
  if (!host) throw new Error("Missing pipeline host");
  const ended = () => new Promise<PipelineRun>((resolve) => pipelines.afterRunEnded(resolve));
  const user = ended();
  expect((await userRun(workspaceId)).status).toBe(201);
  const direct = await user;
  expect(direct).toMatchObject({ state: "passed", askingAgentId: chatId });
  const cuts = ["Drop the redundant check"];
  await expect(pipelines.cut(direct.id, cuts, chatId)).rejects.toMatchObject({
    code: "supervision_denied",
  });
  const supervised = ended();
  expect((await bridge(workspaceId, chatId).start()).status).toBe(201);
  const passed = await supervised;
  expect(passed.state).toBe("passed");
  server.services.jobs.stop();
  expect(release("fixture")).toBe(true);
  await expect(pipelines.cut(passed.id, cuts, chatId)).rejects.toMatchObject({
    code: "supervision_denied",
  });
  starts.queueReturn("fixture", true);
  expect(await starts.reacquire("fixture")).toMatchObject({ status: "started" });
  // IDs need not sort in start order within the same millisecond.
  vi.spyOn(host, "now").mockReturnValue(passed.createdAt);
  vi.spyOn(host, "newId").mockReturnValueOnce("01FIRST0000000000000000000");
  const cut = await pipelines.cut(passed.id, cuts, chatId);
  expect(cut).toMatchObject({ pipelineId: "cut", cuts, createdAt: passed.createdAt });
  expect((await starts.currentWork(versionId))?.members[0]?.runId).toBe(cut.id);
});

it("refuses a competing board start and holds a material edit during setup", async () => {
  let status: number | undefined;
  workspaces.afterCopyCreated(async () => {
    status = (await manual()).status;
    await server.request("PATCH", `/api/kanban/cards/${cardId}`, { body: "Different work" });
    return undefined;
  });
  expect(await dispatch()).toMatchObject({
    status: "held",
    reason: expect.stringContaining("scope"),
  });
  expect(status).toBe(409);
  expect(chats.inWorkspace(onlyCopy().id)).toEqual([]);
  expect(cards.get(cardId).workspaceId).toBeUndefined();
});

it("does not reserve over a board start in flight", async () => {
  let competing: Awaited<ReturnType<typeof dispatch>> | undefined;
  workspaces.afterCopyCreated(async () => {
    competing = await dispatch();
    return undefined;
  });
  const sent = delivery();
  expect((await manual()).status).toBe(201);
  await sent;
  const { id } = onlyCopy();
  const chat = await chats.activeWorker(id);
  expect(await (await bridge(id, chat.id).coverage()).json()).toBeNull();
  expect((await exchange(chat.id, "supervision/results", { path: "work.md" }, "call")).status).toBe(
    403,
  );
  expect(competing).toMatchObject({
    status: "held",
    reason: expect.stringContaining("already starting"),
  });
  expect(workspaces.list()).toHaveLength(1);
});
