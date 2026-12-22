import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { actionsModule } from "@pi-spore/mod-actions/server";
import { createAgentsModule } from "@pi-spore/mod-agents/server";
import { type Artifacts, ArtifactsKey, artifactsModule } from "@pi-spore/mod-artifacts/server";
import { attentionModule } from "@pi-spore/mod-attention/server";
import { kanbanModule } from "@pi-spore/mod-kanban/server";
import { memoryModule } from "@pi-spore/mod-memory/server";
import { pipelinesModule } from "@pi-spore/mod-pipelines/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { runsModule } from "@pi-spore/mod-runs/server";
import {
  type Supervision,
  SupervisionKey,
  supervisionModule,
} from "@pi-spore/mod-supervision/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import {
  Card,
  Inbox,
  itemHref,
  notification,
  Project,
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

const write = (text: string) =>
  artifacts.write({ scope: "workspace", id: binding.workspaceId }, path, text);
const submit = (key: string) => evidence.submit(binding, path, key);
const verify = () => evidence.verifyAcceptance(binding);
const read = (id: string) => server.request("GET", `/api/supervision-evidence/results/${id}`);
const accept = (id: string, body = {}) =>
  server.request("POST", `/api/attention/approvals/${id}/approve`, body);

beforeEach(async () => {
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
    supervisionEvidenceModule,
    {
      id: "probe",
      requires: ["supervision", "artifacts", "supervision-evidence"],
      core: false,
      setup(host) {
        drafts = host.use(SupervisionKey);
        artifacts = host.use(ArtifactsKey);
        evidence = host.use(SupervisionEvidenceKey);
      },
    },
  ]);
  const post = async (url: string, body: unknown) =>
    (await server.request("POST", url, body)).json();
  const { project } = parse(
    Type.Object({ project: Project }),
    await post("/api/projects", { path: server.paths.root }),
    "project",
  );
  const { card } = parse(
    Type.Object({ card: Card }),
    await post("/api/kanban/cards", { title: "Accessibility audit", projectId: project.id }),
    "card",
  );
  const propose = (kind: "pr" | "non-code") =>
    drafts.propose(
      project,
      { key: kind, hash: kind },
      {
        selection: { cardIds: [card.id] },
        plans: [
          {
            cardId: card.id,
            scope: "Home",
            outcome: "Audit",
            checks: ["Check contrast"],
            slices: [{ scope: "Audit", pipeline: "default", reason: "Review" }],
            openDecisions: [],
            after: [],
            result:
              kind === "pr" ? { kind, summary: "Fix", base: "main" } : { kind, summary: "Report" },
          },
        ],
      },
    ).versionId;
  prVersion = propose("pr");
  const versionId = propose("non-code");
  const { workspace } = parse(
    StartCardResponse,
    await post(`/api/kanban/cards/${card.id}/start`, { isolation: "in-place" }),
    "start",
  );
  binding = { projectId: project.id, cardId: card.id, workspaceId: workspace.id, versionId };
  await write("# Original");
});

afterEach(async () => {
  await agents.manager().stopAll();
  server.close();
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
