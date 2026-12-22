import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { actionsModule } from "@pi-spore/mod-actions/server";
import { createAgentsModule } from "@pi-spore/mod-agents/server";
import { type Artifacts, ArtifactsKey, artifactsModule } from "@pi-spore/mod-artifacts/server";
import { attentionModule } from "@pi-spore/mod-attention/server";
import { bridgeModule } from "@pi-spore/mod-bridge/server";
import {
  createGithubPrModule,
  type PullRequests,
  PullRequestsKey,
} from "@pi-spore/mod-github-pr/server";
import { kanbanModule } from "@pi-spore/mod-kanban/server";
import { memoryModule } from "@pi-spore/mod-memory/server";
import { pipelinesModule } from "@pi-spore/mod-pipelines/server";
import { type Projects, ProjectsKey, projectsModule } from "@pi-spore/mod-projects/server";
import { runsModule } from "@pi-spore/mod-runs/server";
import {
  type Supervision,
  SupervisionKey,
  supervisionModule,
} from "@pi-spore/mod-supervision/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { type Workspaces, WorkspacesKey, workspacesModule } from "@pi-spore/mod-workspaces/server";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import {
  Card,
  type CreateCardRequest,
  Inbox,
  itemHref,
  notification,
  Project,
  type ProposeSupervisionRequest,
  parse,
  StartCardResponse,
} from "@pi-spore/shared";
import Type from "typebox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  type ResultBinding,
  type SupervisionEvidence,
  SupervisionEvidenceKey,
  supervisionEvidenceModule,
} from "./server.js";

const path = "reports/audit.md";
let server: TestServer;
let agents: ReturnType<typeof createAgentsModule>;
let drafts: Supervision;
let artifacts: Artifacts;
let evidence: SupervisionEvidence;
let binding: ResultBinding;
let prVersion: string;
let scratch: string;
let ghState: string;
let projects: Projects;
let workspaces: Workspaces;
let prs: PullRequests;
let project: Project;

const post = async (url: string, body: unknown) => (await server.request("POST", url, body)).json();
const register = async (path: string) =>
  parse(Type.Object({ project: Project }), await post("/api/projects", { path }), "project")
    .project;
const card = async (
  projectId: string,
  title: string,
  blockedBy: CreateCardRequest["blockedBy"] = [],
) =>
  parse(
    Type.Object({ card: Card }),
    await post("/api/kanban/cards", { title, projectId, blockedBy }),
    "card",
  ).card.id;
type Plan = ProposeSupervisionRequest["plans"][number];
const plan = (cardId: string, after: Plan["after"] = []): Plan => ({
  cardId,
  scope: "Home",
  outcome: "Audit",
  checks: ["Check contrast"],
  slices: [{ scope: "Audit", pipeline: "default", reason: "Review" }],
  openDecisions: [],
  after,
  result: { kind: "non-code", summary: "Report" },
});
const propose = (project: Project, key: string, ...plans: Plan[]) =>
  drafts.propose(
    project,
    { key, hash: key },
    { selection: { cardIds: plans.map((p) => p.cardId) }, plans },
  ).versionId;
const start = async (cardId: string, body: unknown) =>
  parse(StartCardResponse, await post(`/api/kanban/cards/${cardId}/start`, body), "start").workspace
    .id;

const write = (text: string) =>
  artifacts.write({ scope: "workspace", id: binding.workspaceId }, path, text);
const submit = (key: string) => evidence.submit(binding, path, key);
const verify = () => evidence.verifyAcceptance(binding);
const read = (id: string) => server.request("GET", `/api/supervision-evidence/results/${id}`);
const accept = (id: string, body = {}) =>
  server.request("POST", `/api/attention/approvals/${id}/approve`, body);

beforeEach(async () => {
  scratch = mkdtempSync(join(tmpdir(), "evidence-"));
  ghState = join(scratch, "gh.json");
  writeFileSync(ghState, JSON.stringify({ prs: [] }));
  const gh = fileURLToPath(new URL("../../github-pr/test-fixtures/fake-gh.mjs", import.meta.url));
  const fake = fileURLToPath(new URL("../../agents/test-fixtures/fake-pi.mjs", import.meta.url));
  agents = createAgentsModule({
    pi: { command: process.execPath, args: [fake] },
    resourceArgs: async () => ["--no-extensions"],
    roleDefaults: async () => ({}),
    baseEnv: { PATH: process.env.PATH },
  });
  server = await createTestServer([
    projectsModule,
    vcsFolderModule,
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
    createGithubPrModule({ gh: { command: process.execPath, args: [gh, ghState] } }),
    supervisionEvidenceModule,
    {
      id: "probe",
      requires: [
        "supervision",
        "artifacts",
        "supervision-evidence",
        "github-pr",
        "projects",
        "workspaces",
      ],
      core: false,
      setup(host) {
        prs = host.use(PullRequestsKey);
        projects = host.use(ProjectsKey);
        workspaces = host.use(WorkspacesKey);
        drafts = host.use(SupervisionKey);
        artifacts = host.use(ArtifactsKey);
        evidence = host.use(SupervisionEvidenceKey);
      },
    },
  ]);
  project = await register(scratch);
  const cardId = await card(project.id, "Accessibility audit");
  prVersion = propose(project, "pr", {
    ...plan(cardId),
    result: { kind: "pr", summary: "Fix", base: "main" },
  });
  const versionId = propose(project, "non-code", plan(cardId));
  const workspaceId = await start(cardId, { isolation: "in-place" });
  binding = { projectId: project.id, cardId, workspaceId, versionId };
  await write("# Original");
});

afterEach(async () => {
  await agents.manager().stopAll();
  server.close();
  rmSync(scratch, { recursive: true, force: true });
});

it("checks archived PR results against the created checkout, not the feature tip or preflight", async () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      { cwd, encoding: "utf8" },
    ).trim();
  const repo = join(scratch, "repo");
  const origin = join(scratch, "origin.git");
  git(scratch, "init", "-q", "--bare", origin);
  git(scratch, "init", "-q", "-b", "main", repo);
  git(repo, "commit", "-q", "--allow-empty", "-m", "initial");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  const registered = await register(repo);
  const projectId = registered.id;
  const create = (name: string, base: string) =>
    workspaces.create({ projectId, name, base, isolation: "new" });
  const { workspace } = await create("Fix", "main");
  const workspaceId = workspace.id;
  writeFileSync(join(workspace.path, "fix"), "fixed");
  git(workspace.path, "add", "fix");
  git(workspace.path, "commit", "-q", "-m", "feature");
  const tip = git(workspace.path, "rev-parse", "HEAD");
  const tree = git(workspace.path, "rev-parse", "HEAD^{tree}");
  const squash = git(repo, "commit-tree", tree, "-p", "main", "-m", "squash");
  await prs.open(workspaceId, { base: "main", title: "Fix", body: "Changes" });
  const source = await card(projectId, "Fix");
  const versionId = propose(registered, "fix", {
    ...plan(source),
    result: { kind: "pr", base: "main", summary: "Fix" },
  });
  await start(source, { workspaceId });
  const cardId = await card(projectId, "Review", [{ kind: "workspace", id: workspaceId }]);
  const request = {
    projectId,
    versionId: propose(registered, "review", plan(cardId)),
    cardId,
    bindings: [{ projectId, versionId, cardId: source, workspaceId }],
  };
  await workspaces.archive(workspaceId, { force: false });
  expect(await evidence.preflight({ ...request, bindings: [] })).toMatchObject({ status: "held" });
  expect(await evidence.preflight(request)).toMatchObject({
    status: "held",
    reason: expect.stringContaining("open"),
  });
  const state = JSON.parse(readFileSync(ghState, "utf8"));
  Object.assign(state.prs[0], { state: "MERGED", mergeCommit: { oid: squash } });
  writeFileSync(ghState, JSON.stringify(state));
  expect(await evidence.preflight(request)).toEqual({ status: "ready" });
  const stale = await create("Stale", tip);
  expect(await evidence.verifyCreated(request, stale)).toMatchObject({
    status: "held",
    reason: expect.stringContaining(squash),
  });
  const current = await create("Current", squash);
  expect(await evidence.verifyCreated(request, current)).toMatchObject({ status: "verified" });
  expect(
    await evidence.verifyCreated(request, { ...current, warnings: ["Could not fetch origin"] }),
  ).toMatchObject({ status: "held" });

  const provider = projects.vcsFor(registered);
  vi.spyOn(provider, "verifyCheckout").mockImplementationOnce(async () => {
    const changed = await server.request("PATCH", `/api/kanban/cards/${cardId}`, { blockedBy: [] });
    expect(changed.status).toBe(200);
    return { ok: true };
  });
  expect(await evidence.verifyCreated(request, current)).toMatchObject({
    status: "held",
    reason: expect.stringContaining("dependencies"),
  });
});

it("checks transitive outside acceptance and open blockers only on the ordered path", async () => {
  const projectId = project.id;
  const review = await card(projectId, "Review", [{ kind: "card", id: binding.cardId }]);
  const cardId = await card(projectId, "Follow-up");
  const other = await card(projectId, "Independent");
  const versionId = propose(
    project,
    "follow",
    plan(review),
    plan(cardId, [{ cardId: review, kind: "overlap", reason: "Same report" }]),
    plan(other),
  );
  const workspaceId = await start(review, { isolation: "in-place", confirmBlocked: true });
  const member = { projectId, versionId, cardId: review, workspaceId };
  const request = { projectId, versionId, cardId, bindings: [binding, member] };
  await artifacts.write({ scope: "workspace", id: workspaceId }, path, "Review");
  const report = await evidence.submit(member, path, "review");
  const audit = await submit("audit");
  expect((await accept(report.approvalId)).status).toBe(200);
  expect((await accept(audit.approvalId)).status).toBe(200);
  expect(await evidence.preflight(request)).toMatchObject({
    status: "held",
    reason: expect.stringContaining("open"),
  });
  await post(`/api/kanban/cards/${binding.cardId}/move`, { column: "done" });
  expect(await evidence.preflight(request)).toEqual({ status: "ready" });
  const created = await workspaces.create({ projectId, name: "Follow-up", isolation: "new" });
  const verified = await evidence.verifyCreated(request, created);
  if (verified.status !== "verified") throw new Error("Expected verified result");
  await verified.assertCurrent();
  await write("Replaced");
  await expect(verified.assertCurrent()).rejects.toThrow("Submission changed");
  expect(await evidence.verifyCreated(request, created)).toMatchObject({
    status: "held",
    reason: expect.stringContaining(binding.cardId),
  });
  await submit("replacement");
  expect(() => verified.assertBindings()).toThrow("Submission changed");
  expect(await evidence.preflight({ ...request, cardId: other })).toEqual({ status: "empty" });
});

it("distinguishes unsupported checkout verification from no requirements", async () => {
  const projectId = project.id;
  const { workspace } = await workspaces.create({ projectId, name: "Outside", isolation: "new" });
  await workspaces.archive(workspace.id, { force: true });
  const cardId = await card(projectId, "Review", [{ kind: "workspace", id: workspace.id }]);
  const other = await card(projectId, "Other");
  const versionId = propose(project, "outside", plan(cardId), plan(other));
  const request = {
    projectId,
    versionId,
    cardId,
    bindings: [],
    publishedWorkspaces: [workspace.id],
  };
  expect(await evidence.preflight(request)).toMatchObject({ status: "unsupported" });
  expect(await evidence.preflight({ ...request, cardId: other })).toEqual({ status: "empty" });
});

it("counts only the user's Home acceptance of a linked non-code member", async () => {
  const code = { ...binding, versionId: prVersion };
  await expect(evidence.submit(code, path, "pr")).rejects.toMatchObject({ code: "not_non_code" });
  const done = await server.request("POST", `/api/kanban/cards/${binding.cardId}/move`, {
    column: "done",
  });
  expect(done.status).toBe(200);
  expect(await verify()).toMatchObject({ ok: false });
  const result = await submit("first");
  const inbox = parse(
    Inbox,
    await (await server.request("GET", "/api/attention/inbox")).json(),
    "inbox",
  );
  const item = inbox.items.find((i) => i.kind === "approval");
  if (!item) throw new Error("Missing approval");
  expect(item.approval).toMatchObject({
    id: result.approvalId,
    subject: { fileName: "audit.md", version: 1 },
  });
  expect(itemHref(item)).toBe("#/");
  expect(JSON.stringify(notification(item))).not.toMatch(/Accessibility|audit.md|Original/);
  const token = server.agentTokens.issue({
    agentId: item.agentId,
    workspaceId: binding.workspaceId,
  });
  const denied = await server.request(
    "GET",
    `/api/supervision-evidence/results/${result.approvalId}`,
    undefined,
    {
      "x-pi-spore-token": "",
      authorization: `Bearer ${token}`,
    },
  );
  expect(denied.status).toBe(401);
  const file = await read(result.approvalId);
  expect(file.headers.get("cache-control")).toBe("no-store");
  expect(await file.text()).toBe("# Original");
  const edited = await accept(result.approvalId, { subject: { fileName: "audit.md", version: 2 } });
  expect(edited.status).toBe(422);
  expect(await verify()).toMatchObject({ ok: false });
  expect((await accept(result.approvalId)).status).toBe(200);
  expect(await verify()).toEqual({ ok: true, ...result });
  expect(await evidence.verifyAcceptance(code)).toMatchObject({ ok: false });
  expect(await submit("first")).toEqual(result);
  const original = join(server.paths.artifacts, "workspaces", binding.workspaceId, path);
  writeFileSync(`${original}.new`, "# Original");
  renameSync(`${original}.new`, original);
  expect((await read(result.approvalId)).status).toBe(409);
  expect(await verify()).toMatchObject({ ok: false });
});

it("never revives an earlier decision or request on resubmission, retry or return", async () => {
  const first = await submit("one");
  expect((await accept(first.approvalId)).status).toBe(200);
  const second = await submit("two");
  expect(await verify()).toMatchObject({ ok: false });
  const third = await submit("three");
  expect(third.version).toBe(3);
  expect(await submit("two")).toEqual(second);
  await expect(evidence.submit(binding, "other.md", "two")).rejects.toMatchObject({
    code: "idempotency_mismatch",
  });
  expect((await read(first.approvalId)).status).toBe(409);
  expect((await accept(second.approvalId)).status).toBe(409);
  const returned = await server.request(
    "POST",
    `/api/attention/approvals/${third.approvalId}/decline`,
    { note: "Check focus" },
  );
  expect(await returned.json()).toMatchObject({
    approval: { state: "declined", outcome: "Check focus" },
  });
  expect(await submit("three")).toEqual(third);
  expect(await verify()).toMatchObject({ ok: false, reason: "Result returned" });
});

it("holds accepted evidence when the project is removed during the artifact read", async () => {
  const { approvalId } = await submit("one");
  expect((await accept(approvalId)).status).toBe(200);
  const archive = await server.request(
    "POST",
    `/api/workspaces/${binding.workspaceId}/archive`,
    {},
  );
  expect(archive.status).toBe(200);
  expect(await verify()).toMatchObject({ ok: true });

  const reading = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const readText = artifacts.readWorkspaceText;
  vi.spyOn(artifacts, "readWorkspaceText").mockImplementationOnce(async (...args) => {
    const file = await readText(...args);
    reading.resolve();
    await resume.promise;
    return file;
  });
  const pending = verify();
  await reading.promise;
  const removed = await server.request("DELETE", `/api/projects/${binding.projectId}`);
  resume.resolve();
  expect(removed.status).toBe(200);
  expect(await pending).toMatchObject({ ok: false });
});

it("refuses changed bytes before acceptance and a missing file after acceptance", async () => {
  const first = await submit("one");
  await write("# Changed!");
  expect((await read(first.approvalId)).status).toBe(409);
  expect((await accept(first.approvalId)).status).toBe(409);
  expect(await submit("one")).toEqual(first);
  const second = await submit("two");
  expect((await accept(second.approvalId)).status).toBe(200);
  rmSync(join(server.paths.artifacts, "workspaces", binding.workspaceId, path));
  expect(await verify()).toMatchObject({ ok: false });
});
