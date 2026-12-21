import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Projects, ProjectsKey, projectsModule } from "@pi-spore/mod-projects/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import {
  MessagingAssistant,
  MessagingAssistantList,
  MessagingReceipt,
  MessagingReplyPage,
  MessagingThread,
  type Project,
  parse,
} from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  type MessagingLookup,
  MessagingLookupKey,
  type MessagingPeer,
  MessagingPeerKey,
  type MessagingRecipient,
  MessagingRecipientKey,
  type MessagingScope,
  messagingModule,
} from "./server.js";

const root = "/api/messaging/assistants";
let home: string;
let server: TestServer;
let lookup: MessagingLookup;
let peer: MessagingPeer;
let transition: MessagingRecipient;
let projects: Projects;
let expireCoreResponses: () => void;

async function start(firstId = 0) {
  server = await createTestServer(
    [
      projectsModule,
      vcsFolderModule,
      messagingModule,
      {
        id: "messaging-probe",
        requires: ["messaging", "projects"],
        core: false,
        setup(host) {
          lookup = host.use(MessagingLookupKey);
          peer = host.use(MessagingPeerKey);
          transition = host.use(MessagingRecipientKey);
          projects = host.use(ProjectsKey);
          expireCoreResponses = () => host.pruneResponses(host.now());
        },
      },
    ],
    { home, firstId },
  );
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "pi-spore-messaging-"));
  await start();
});
afterEach(() => {
  server.close();
  rmSync(home, { recursive: true, force: true });
});

async function project(name: string) {
  const path = join(home, name);
  mkdirSync(path);
  const response = await server.request("POST", "/api/projects", { path });
  expect(response.status).toBe(201);
  return ((await response.json()) as { project: Project }).project.id;
}

const key = (value: string) => ({ "idempotency-key": value });
const create = (receipt: string, projectIds: string[]) =>
  server.request("POST", root, { label: "Helper", projectIds }, key(receipt));

async function assistant(response: Response, status = 201) {
  expect(response.status).toBe(status);
  return parse(MessagingAssistant, await response.json(), "messaging assistant");
}

async function list() {
  const response = await server.request("GET", root);
  return parse(MessagingAssistantList, await response.json(), "messaging assistants").assistants;
}

it("issues one private credential across concurrent setup and replay after restart", async () => {
  const id = await project("app");
  const enroll = () => create("enroll", [id]);
  const [first, concurrent] = await Promise.all([enroll(), enroll()]);
  const created = await assistant(first);
  const folder = join(home, "messaging");
  expect(statSync(folder).mode & 0o777).toBe(0o700);
  expect(created.credentialFile).toBe(join(folder, `${created.id}.token`));
  expect(statSync(created.credentialFile).mode & 0o777).toBe(0o600);
  const bearer = readFileSync(created.credentialFile, "utf8");
  expect(bearer.length).toBeGreaterThanOrEqual(43);
  expireCoreResponses();
  server.close();
  await start(100);
  const retried = await assistant(await enroll());
  expect(readdirSync(folder)).toEqual([`${created.id}.token`]);
  const results = [created, await assistant(concurrent), retried, ...(await list())];
  expect(JSON.stringify(results).includes(bearer)).toBe(false);
  expect(results).toEqual([created, created, created, created]);
  expect(await lookup(bearer, id)).toMatchObject({ assistantId: created.id, projectId: id });
});

it("refuses non-user setup, missing keys, unknown projects and unsafe credential storage", async () => {
  const token = server.agentTokens.issue({ agentId: "agent", workspaceId: "workspace" });
  const body = { label: "Helper", projectIds: [] };
  const agent = { "x-pi-spore-token": "", authorization: `Bearer ${token}`, ...key("agent") };
  expect((await server.request("POST", root, body, agent)).status).toBe(401);
  expect((await server.request("POST", root, body)).status).toBe(400);
  expect((await create("unknown", ["missing"])).status).toBe(404);
  const folder = join(home, "messaging");
  mkdirSync(folder);
  chmodSync(folder, 0o755);
  expect((await create("private", [])).status).toBe(500);
  expect(readdirSync(folder)).toEqual([]);
  expect(await list()).toEqual([]);
  chmodSync(folder, 0o700);
  await assistant(await create("private", []));
});

it("keeps unchanged grants, starts regrants fresh and permanently revokes only the named assistant", async () => {
  const a = await project("a");
  const b = await project("b");
  const first = await assistant(await create("first", [a]));
  const second = await assistant(await create("second", [b]));
  const bearer = readFileSync(first.credentialFile, "utf8");
  const other = readFileSync(second.credentialFile, "utf8");
  const replace = (receipt: string, projectIds: string[]) =>
    server.request("PUT", `${root}/${first.id}/grants`, { projectIds }, key(receipt));
  const initial = await lookup(bearer, a);
  expect(initial).toEqual({ assistantId: first.id, projectId: a, grantId: first.grants[0]?.id });
  expect(await lookup(bearer, b)).toBeUndefined();
  expect(await lookup(other, a)).toBeUndefined();
  expect((await replace("bad", [b, "missing"])).status).toBe(404);
  expect(await lookup(bearer, b)).toBeUndefined();
  const both = await assistant(await replace("both", [a, b]), 200);
  expect(await lookup(bearer, a)).toEqual(initial);
  const retained = await lookup(bearer, b);
  expect(retained).toBeDefined();
  await assistant(await replace("remove", [b]), 200);
  expireCoreResponses();
  expect(await assistant(await replace("both", [a, b]), 200)).toEqual(both);
  expect(await lookup(bearer, a)).toBeUndefined();
  await assistant(await replace("restore", [a, b]), 200);
  const fresh = await lookup(bearer, a);
  expect(fresh).toBeDefined();
  expect(fresh?.grantId).not.toBe(initial?.grantId);
  expect(await lookup(bearer, b)).toEqual(retained);
  await assistant(
    await server.request("DELETE", `${root}/${first.id}`, undefined, key("revoke")),
    200,
  );
  expect((await replace("again", [a])).status).toBe(409);
  expect(await lookup(bearer, a)).toBeUndefined();
  expect(await lookup(bearer, b)).toBeUndefined();
  expect(await lookup(other, b)).toMatchObject({ assistantId: second.id });
  await server.request("DELETE", `/api/projects/${b}`);
  expect(await lookup(other, b)).toBeUndefined();
});

async function setupThread(...others: string[]) {
  const projectId = await project("app");
  const created = await assistant(await create("enroll", [projectId, ...others]));
  const bearer = readFileSync(created.credentialFile, "utf8");
  const scope = await lookup(bearer, projectId);
  if (!scope) throw new Error("No grant");
  const question = { projectId, kind: "question", text: "Which branch?" } as const;
  return { projectId, scope, bearer, question };
}

const threadPath = ({ assistantId, projectId }: MessagingScope) =>
  `${root}/${assistantId}/projects/${projectId}`;
async function history(scope: MessagingScope) {
  const response = await server.request("GET", `${threadPath(scope)}/thread`);
  return parse(MessagingThread, await response.json(), "thread").entries;
}
function respond(scope: MessagingScope, requestId: string, text: string, retryKey: string) {
  return server.request(
    "POST",
    `${threadPath(scope)}/replies`,
    { grantId: scope.grantId, requestId, text },
    key(retryKey),
  );
}

it("records notices, tracks question outcomes and pages only addressed replies in thread order", async () => {
  const { projectId, scope, bearer, question } = await setupThread();
  const notice = await peer.submit(bearer, "notice", { projectId, kind: "notice", text: "Ready" });
  expect(notice.status).toBe("delivered");
  const pending = await peer.submit(bearer, "ask", question);
  expect(pending.status).toBe("accepted");
  const { requestId } = pending;
  const target = { ...scope, requestId };
  const read = { projectId, requestId };
  await transition(target, { status: "delivered" });
  expect(await peer.status(bearer, read)).toEqual({ requestId, status: "delivered", reason: null });
  const answer = { status: "answered", text: "main" } as const;
  await transition(target, answer);
  await transition(target, answer);
  server.advance(-1);
  expect((await respond(scope, requestId, "Use a copy", "extra")).status).toBe(201);
  expect((await respond(scope, notice.requestId, "Thanks", "thanks")).status).toBe(201);
  expect((await peer.status(bearer, read)).status).toBe("answered");
  const page = parse(MessagingReplyPage, await peer.replies(bearer, { ...read, limit: 1 }), "page");
  expect(page.replies).toMatchObject([{ author: "recipient", text: "main" }]);
  const [first] = page.replies;
  if (!first) throw new Error("Missing answer");
  const next = await peer.replies(bearer, { ...read, after: first.id });
  expect(next.replies).toMatchObject([
    { author: "user", text: "Use a copy", createdAt: first.createdAt },
  ]);
  const failed = await peer.submit(bearer, "fail", question);
  await transition(
    { ...scope, requestId: failed.requestId },
    { status: "failed", reason: "unavailable" },
  );
  await respond(scope, failed.requestId, "Try tomorrow", "later");
  expect(await peer.submit(bearer, "fail", question)).toEqual({
    requestId: failed.requestId,
    status: "failed",
    reason: "unavailable",
  });
  expect((await history(scope)).map((entry) => entry.text)).toEqual([
    "Ready",
    question.text,
    "main",
    "Use a copy",
    "Thanks",
    question.text,
    "Try tomorrow",
  ]);
});

it("replays concurrent submissions and direct user answers after restart without duplicating either", async () => {
  const { projectId, scope, bearer, question } = await setupThread();
  const send = () => peer.submit(bearer, "send", question);
  const [first, second] = await Promise.all([send(), send()]);
  expect(second).toEqual(first);
  const { requestId } = first;
  const answer = () => respond(scope, requestId, "main", "answer");
  const original = await (await answer()).json();
  expireCoreResponses();
  server.close();
  await start(100);
  expect(parse(MessagingReceipt, await send(), "receipt")).toEqual({
    requestId,
    status: "answered",
    reason: null,
  });
  await expect(
    peer.submit(bearer, "send", { ...question, text: "Different" }),
  ).rejects.toMatchObject({ status: 422 });
  expect((await respond(scope, requestId, "changed", "answer")).status).toBe(422);
  expireCoreResponses();
  expect(await (await answer()).json()).toEqual(original);
  await transition({ ...scope, requestId }, { status: "answered", text: "Late" });
  expect((await peer.replies(bearer, { projectId, requestId })).replies).toEqual([original]);
  expect(await history(scope)).toHaveLength(2);
});

it("isolates assistants and projects and keeps ended grants and stale retries desktop-only", async () => {
  const otherProject = await project("other");
  const { projectId, scope, bearer, question } = await setupThread(otherProject);
  const second = await assistant(await create("other", [projectId]));
  const other = readFileSync(second.credentialFile, "utf8");
  const forged = { ...question, assistantId: second.id };
  await expect(peer.submit(bearer, "ask", forged)).rejects.toMatchObject({
    name: "ValidationError",
  });
  const { requestId } = await peer.submit(bearer, "ask", question);
  const read = { projectId, requestId };
  await respond(scope, requestId, "Private", "private");
  const pending = await peer.submit(bearer, "pending", question);
  const denied = { status: 404, code: "message_not_found" };
  await expect(peer.status(other, read)).rejects.toMatchObject(denied);
  await expect(peer.replies(bearer, { ...read, projectId: otherProject })).rejects.toMatchObject(
    denied,
  );
  expect((await peer.submit(other, "ask", question)).requestId).not.toBe(requestId);
  const replace = (projectIds: string[], receipt: string) =>
    server.request("PUT", `${root}/${scope.assistantId}/grants`, { projectIds }, key(receipt));
  await assistant(await replace([], "remove"), 200);
  await expect(peer.submit(bearer, "ask", question)).rejects.toMatchObject(denied);
  await assistant(await replace([projectId], "restore"), 200);
  const restored = await lookup(bearer, projectId);
  if (!restored) throw new Error("No restored grant");
  expect((await respond(restored, requestId, "Wrong grant", "wrong")).status).toBe(404);
  await expect(peer.replies(bearer, read)).rejects.toMatchObject(denied);
  await expect(peer.submit(bearer, "pending", question)).rejects.toMatchObject({ status: 422 });
  await expect(
    transition({ ...scope, requestId: pending.requestId }, { status: "delivered" }),
  ).rejects.toMatchObject(denied);
  expect((await respond(scope, pending.requestId, "Late", "late")).status).toBe(404);
  const fresh = await peer.submit(bearer, "new", question);
  await server.request("DELETE", `${root}/${scope.assistantId}`, undefined, key("revoke"));
  await expect(
    peer.status(bearer, { projectId, requestId: fresh.requestId }),
  ).rejects.toMatchObject(denied);
  expect(await history(scope)).toMatchObject([
    { id: requestId },
    { requestId, text: "Private" },
    { id: pending.requestId, status: "accepted" },
    { id: fresh.requestId },
  ]);
});

it("drops a late answer when the project disappears during the access check", async () => {
  const { projectId, scope, bearer, question } = await setupThread();
  const { requestId } = await peer.submit(bearer, "ask", question);
  const resume = Promise.withResolvers<void>();
  let first = true;
  projects.registerTrait({
    id: "pause",
    async detect() {
      if (first) {
        first = false;
        await resume.promise;
      }
      return undefined;
    },
  });
  const late = transition({ ...scope, requestId }, { status: "answered", text: "Late" });
  expect((await server.request("DELETE", `/api/projects/${projectId}`)).status).toBe(200);
  resume.resolve();
  await expect(late).rejects.toMatchObject({ status: 404 });
  expect(await history(scope)).toMatchObject([{ id: requestId, status: "accepted" }]);
});
