import { actionsModule } from "@pi-spore/mod-actions/server";
import { createAgentsModule } from "@pi-spore/mod-agents/server";
import { artifactsModule } from "@pi-spore/mod-artifacts/server";
import { attentionModule } from "@pi-spore/mod-attention/server";
import { type Cards, CardsKey, kanbanModule } from "@pi-spore/mod-kanban/server";
import { memoryModule } from "@pi-spore/mod-memory/server";
import { pipelinesModule } from "@pi-spore/mod-pipelines/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { runsModule } from "@pi-spore/mod-runs/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import { Project, ProposeSupervisionRequest, parse, Workspace } from "@pi-spore/shared";
import Type from "typebox";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type Supervision, SupervisionKey, supervisionModule } from "./server.js";

let server: TestServer;
let cards: Cards;
let drafts: Supervision;
let project: Project;
const author = { agentId: "planner", workspaceId: "planner-workspace" };
const call = { key: "agent-call", hash: "request-hash" };

async function register(path: string) {
  const response = await server.request("POST", "/api/projects", { path });
  return parse(Type.Object({ project: Project }), await response.json(), "project").project;
}

beforeEach(async () => {
  server = await createTestServer([
    projectsModule,
    vcsFolderModule,
    workspacesModule,
    createAgentsModule(),
    actionsModule,
    attentionModule,
    artifactsModule,
    pipelinesModule,
    runsModule,
    memoryModule,
    kanbanModule,
    supervisionModule,
    {
      id: "probe",
      requires: ["kanban", "supervision"],
      core: false,
      setup(host) {
        cards = host.use(CardsKey);
        drafts = host.use(SupervisionKey);
      },
    },
  ]);
  project = await register(server.paths.root);
});
afterEach(() => server.close());

const blocker = (id: string) => ({ kind: "card" as const, id });
const add = (title: string, ...parents: string[]) =>
  cards.create({ projectId: project.id, title, blockedBy: parents.map(blocker) }, author);

type Plan = ProposeSupervisionRequest["plans"][number];
function plan(cardId: string, after: Plan["after"] = [], pipeline = "default"): Plan {
  return {
    cardId,
    outcome: "Readable report",
    scope: "Report layout only",
    checks: ["Check layout"],
    openDecisions: [],
    slices: [{ scope: "Layout", pipeline, reason: "Visual change" }],
    result: { kind: "pr", base: "main", summary: "One layout PR" },
    after,
  };
}

function request(...cardIds: string[]): ProposeSupervisionRequest {
  return { selection: { cardIds }, plans: cardIds.map((id) => plan(id)) };
}

it("keeps a fork and join, overlap order and outside blockers separate without writing the board", async () => {
  const response = await server.request("POST", "/api/workspaces", {
    name: "Outside workspace",
    projectId: project.id,
    isolation: "in-place",
  });
  const { workspace } = parse(
    Type.Object({ workspace: Workspace }),
    await response.json(),
    "workspace",
  );
  const outside = await add("Outside card");
  const root = await cards.create(
    {
      title: "Root",
      body: "Private details",
      projectId: project.id,
      model: "fake/small",
      blockedBy: [blocker(outside.id), { kind: "workspace", id: workspace.id }],
    },
    author,
  );
  const left = await add("Left", root.id);
  const right = await add("Right", root.id);
  const last = await add("Last");
  const join = await add("Join", last.id);
  const before = cards.list({});
  const proposal = request(root.id, left.id, right.id, last.id, join.id);
  proposal.plans[3] = plan(last.id, [{ kind: "overlap", cardId: left.id, reason: "Same layout" }]);
  proposal.plans[4] = plan(
    join.id,
    [{ kind: "prerequisite", cardId: right.id, reason: "Uses report" }],
    "review",
  );
  const draft = drafts.propose(
    project,
    call,
    parse(ProposeSupervisionRequest, proposal, "proposal"),
  );
  expect(draft.activeLimit).toBe(2);
  expect(draft.allowedPipelines).toEqual(["default", "review"]);
  expect(draft.members.map((m) => m.independentOf)).toEqual([
    [],
    [right.id],
    [left.id, last.id],
    [right.id],
    [],
  ]);
  expect(draft.members[0]?.facts).toMatchObject({
    model: "fake/small",
    blocked: true,
    unresolvedTarget: true,
    blockers: [
      { kind: "card", id: outside.id, status: "backlog", member: false },
      { kind: "workspace", id: workspace.id, status: "active" },
    ],
  });
  expect(draft.members[1]?.facts.blockers[0]).toMatchObject({ id: root.id, member: true });
  expect(JSON.stringify(draft)).not.toMatch(/Outside|Private|agent-call|request-hash/);
  expect(JSON.stringify(draft)).not.toContain(project.path);
  expect(cards.list({})).toEqual(before);
  await cards.update(outside.id, { column: "done" }, author);
  expect(drafts.review(project, {}).current[0]).toMatchObject({
    changes: [],
    facts: { blockers: [{ status: "done", open: false }, { open: true }] },
  });
});

it("replays and revises fixed label members while exact review reports material changes by id", async () => {
  const { id } = await add("Original");
  await cards.update(id, { labels: ["ship"] }, author);
  const proposal = { ...request(id), selection: { label: "ship" } };
  const first = drafts.propose(project, call, proposal);
  await cards.update(id, { labels: [] }, author);
  const added = await cards.create(
    { title: "Later", projectId: project.id, labels: ["ship"] },
    author,
  );
  expect(drafts.propose(project, call, proposal)).toEqual(first);
  expect(() => drafts.propose(project, { ...call, hash: "changed" }, request(added.id))).toThrow(
    /already used/,
  );
  expect(drafts.review(project, {}).current).toMatchObject([{ cardId: id, changes: [] }]);
  await cards.update(
    id,
    { body: "Expanded", model: "fake/large", blockedBy: [blocker(added.id)], column: "done" },
    author,
  );
  const exact = { versionId: first.versionId };
  const revision = { selection: { revisionOf: first.versionId }, activeLimit: 1 };
  const next = { key: "new-call", hash: "revision" };
  expect(() => drafts.propose(project, next, { ...request(added.id), ...revision })).toThrow(
    /No plan/,
  );
  const second = drafts.propose(project, next, { ...request(id), ...revision });
  expect(second.versionId).not.toBe(first.versionId);
  expect(drafts.review(project, {})).toMatchObject({
    draft: second,
    current: [{ cardId: id, changes: [] }],
  });
  expect(drafts.review(project, exact)).toMatchObject({
    draft: first,
    current: [{ cardId: id, changes: ["scope", "model", "dependencies", "availability"] }],
  });
  const other = await register(server.paths.worktrees);
  expect(() => drafts.review(other, exact)).toThrow(/No such/);
  await cards.update(id, { projectId: other.id, title: "Moved" }, author);
  expect(drafts.review(project, exact).current).toEqual([{ cardId: id, changes: ["missing"] }]);
});

it("rejects duplicate or foreign membership and cycles spanning board and proposed edges", async () => {
  const a = await add("First");
  const b = await add("Second", a.id);
  const other = await register(server.paths.worktrees);
  const foreign = await cards.create({ title: "Foreign", projectId: other.id }, author);
  const propose = (request: ProposeSupervisionRequest) => drafts.propose(project, call, request);
  expect(() => propose(request(a.id, a.id))).toThrow(/distinct/);
  expect(() => propose(request(a.id, foreign.id))).toThrow(/No card/);
  const cycle = request(a.id, b.id);
  cycle.plans[0] = plan(a.id, [{ cardId: b.id, kind: "overlap", reason: "Shared file" }]);
  expect(() => propose(cycle)).toThrow(/depend on itself/);
  expect(() => drafts.review(project, {})).toThrow(/No such/);
});
