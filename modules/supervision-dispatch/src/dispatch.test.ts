import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { actionsModule } from "@pi-spore/mod-actions/server";
import { type Agents, AgentsKey, createAgentsModule } from "@pi-spore/mod-agents/server";
import { type Artifacts, ArtifactsKey, artifactsModule } from "@pi-spore/mod-artifacts/server";
import { attentionModule } from "@pi-spore/mod-attention/server";
import { bridgeModule } from "@pi-spore/mod-bridge/server";
import { githubPrModule } from "@pi-spore/mod-github-pr/server";
import { type Cards, CardsKey, kanbanModule } from "@pi-spore/mod-kanban/server";
import { memoryModule } from "@pi-spore/mod-memory/server";
import { type Pipelines, PipelinesKey, pipelinesModule } from "@pi-spore/mod-pipelines/server";
import { type Projects, ProjectsKey, projectsModule } from "@pi-spore/mod-projects/server";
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
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import {
  Card,
  type PipelineRun,
  PlanCoverage,
  Project,
  type ProposeSupervisionRequest,
  parse,
  StartCardResponse,
} from "@pi-spore/shared";
import Type from "typebox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  type SupervisionDispatch,
  SupervisionDispatchKey,
  supervisionDispatchModule,
} from "./server.js";

let server: TestServer;
let scratch: string;
let agents: ReturnType<typeof createAgentsModule>;
let chats: Agents;
let pipelines: Pipelines;
let workspaces: Workspaces;
let cards: Cards;
let artifacts: Artifacts;
let projects: Projects;
let evidence: SupervisionEvidence;
let drafts: Supervision;
let starts: SupervisionDispatch;
let cardId: string;
let versionId: string;
const dispatch = () => starts.dispatch("fixture");
const manual = () =>
  server.request("POST", `/api/kanban/cards/${cardId}/start`, { isolation: "new" });
const activate = (active: boolean) =>
  server.store.run(
    "UPDATE supervision_dispatch_grants SET active = ? WHERE reference = 'fixture'",
    Number(active),
  );

async function boot(firstId = 0, script?: string) {
  const fake = fileURLToPath(new URL("../../agents/test-fixtures/fake-pi.mjs", import.meta.url));
  agents = createAgentsModule({
    pi: { command: process.execPath, args: [fake] },
    resourceArgs: async () => ["--no-extensions"],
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
      githubPrModule,
      supervisionEvidenceModule,
      supervisionDispatchModule,
      {
        id: "probe",
        core: false,
        requires: [
          "agents",
          "artifacts",
          "kanban",
          "pipelines",
          "projects",
          "workspaces",
          "supervision",
          "supervision-dispatch",
          "supervision-evidence",
        ],
        setup(host) {
          chats = host.use(AgentsKey);
          pipelines = host.use(PipelinesKey);
          artifacts = host.use(ArtifactsKey);
          projects = host.use(ProjectsKey);
          evidence = host.use(SupervisionEvidenceKey);
          cards = host.use(CardsKey);
          workspaces = host.use(WorkspacesKey);
          drafts = host.use(SupervisionKey);
          starts = host.use(SupervisionDispatchKey);
        },
      },
    ],
    { home: join(scratch, "home"), firstId, listen: !!script },
  );
}

async function stop() {
  await agents.manager().stopAll();
  server.close();
}

const post = async (url: string, body: unknown) => (await server.request("POST", url, body)).json();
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
  server.store.run(
    "INSERT INTO supervision_dispatch_grants VALUES ('fixture', 1, ?)",
    JSON.stringify({
      projectId,
      cardId,
      versionId,
      permission: "start-and-plan",
      base: "main",
      isolation: "new",
      model: "spore/auto",
      slot: 1,
      activeLimit: 1,
      bindings: [],
    }),
  );
});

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
  };
}

async function delivered() {
  const sent = delivery();
  const result = await dispatch();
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
    expect(chats.inWorkspace(onlyCopy().id)).toEqual([]);
    expect(cards.get(cardId)).toMatchObject({ column: "ready" });
  },
);

it.each(["the final checkout check", "the second prerequisite's final read"])(
  "holds delivery when an accepted prerequisite is replaced during %s",
  async (during) => {
    const [project] = await projects.list();
    if (!project) throw new Error("Missing project");
    const projectId = project.id;
    const sources: string[] = [];
    for (const title of ["Contrast audit", "Focus audit"]) {
      const { card } = parse(
        Type.Object({ card: Card }),
        await post("/api/kanban/cards", { title, projectId }),
        "card",
      );
      sources.push(card.id);
    }
    const { versionId } = drafts.propose(
      project,
      { key: "audit", hash: "audit" },
      {
        selection: { cardIds: [...sources, cardId] },
        activeLimit: 1,
        plans: [
          ...sources.map((id) => ({
            ...plan(id),
            result: { kind: "non-code" as const, summary: "Audit" },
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
    const bindings = [];
    const write = (id: string, text: string) =>
      artifacts.write({ scope: "workspace", id }, "audit.md", text);
    for (const source of sources) {
      const sent = delivery();
      const { workspace } = parse(
        StartCardResponse,
        await post(`/api/kanban/cards/${source}/start`, { isolation: "new" }),
        "start",
      );
      await sent;
      const binding = { projectId, cardId: source, versionId, workspaceId: workspace.id };
      bindings.push(binding);
      await write(workspace.id, "Original");
      const { approvalId } = await evidence.submit(binding, "audit.md", source);
      const decision = delivery();
      await post(`/api/attention/approvals/${approvalId}/approve`, {});
      await decision;
    }
    const [first, second] = bindings;
    if (!first || !second) throw new Error("Missing audit workspaces");
    server.store.run(
      `UPDATE supervision_dispatch_grants SET authorization = json_set(authorization,
    '$.versionId', ?, '$.bindings', json(?)) WHERE reference = 'fixture'`,
      versionId,
      JSON.stringify(bindings),
    );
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
  server.store.run(
    "UPDATE supervision_dispatch_grants SET authorization = json_set(authorization, '$.versionId', ?)",
    versionId,
  );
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

it("allows cuts only on supervised runs, not user runs reporting to the same chat", async () => {
  await stop();
  const script = join(scratch, "script.json");
  const done = { summary: "Done", tests: [{ name: "contrast" }] };
  writeFileSync(script, JSON.stringify({ worker: [done, done] }));
  await boot(1000, script);
  const { workspaceId, chatId } = await delivered();
  const dir = join(server.paths.root, "pipelines");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "default.toml"),
    'id = "default"\n[[stage]]\nname = "implement"\nrole = "worker"\ntier = "route"\n',
  );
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
  expect(await pipelines.cut(passed.id, cuts, chatId)).toMatchObject({ pipelineId: "cut", cuts });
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
  expect(competing).toMatchObject({
    status: "held",
    reason: expect.stringContaining("already starting"),
  });
  expect(workspaces.list()).toHaveLength(1);
});
