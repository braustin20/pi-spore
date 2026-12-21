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
import { projectsModule } from "@pi-spore/mod-projects/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import { MessagingAssistant, MessagingAssistantList, type Project, parse } from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type MessagingLookup, MessagingLookupKey, messagingModule } from "./server.js";

const root = "/api/messaging/assistants";
let home: string;
let server: TestServer;
let lookup: MessagingLookup;
let expireCoreResponses: () => void;

async function start(firstId = 0) {
  server = await createTestServer(
    [
      projectsModule,
      vcsFolderModule,
      messagingModule,
      {
        id: "messaging-probe",
        requires: ["messaging"],
        core: false,
        setup(host) {
          lookup = host.use(MessagingLookupKey);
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
