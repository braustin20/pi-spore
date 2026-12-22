import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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
import { pipelinesModule } from "@pi-spore/mod-pipelines/server";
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

async function boot(firstId = 0) {
  const fake = fileURLToPath(new URL("../../agents/test-fixtures/fake-pi.mjs", import.meta.url));
  agents = createAgentsModule({
    pi: { command: process.execPath, args: [fake] },
    resourceArgs: async () => ["--no-extensions"],
    roleDefaults: async () => ({}),
    baseEnv: { PATH: process.env.PATH },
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
          "projects",
          "workspaces",
          "supervision",
          "supervision-dispatch",
          "supervision-evidence",
        ],
        setup(host) {
          chats = host.use(AgentsKey);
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
    { home: join(scratch, "home"), firstId },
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
  expect(competing).toMatchObject({
    status: "held",
    reason: expect.stringContaining("already starting"),
  });
  expect(workspaces.list()).toHaveLength(1);
});
