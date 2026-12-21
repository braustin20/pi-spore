import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import type { ServerModule } from "@pi-spore/module-api";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import { MemoryList, MemoryNote, MemoryReceipt, parse } from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type MemoryChange, MemoryKey, memoryModule } from "./server.js";

let scratch: string;
let server: TestServer;
let projectId: string;
let other: string;
let path: string;
const changes: MemoryChange[] = [];
const observer: ServerModule = {
  id: "observer",
  core: false,
  requires: ["memory"],
  setup(host) {
    host.use(MemoryKey).onChange((change) => changes.push(change));
  },
};
const start = (firstId = 0) =>
  createTestServer([projectsModule, vcsFolderModule, memoryModule, observer], {
    home: join(scratch, "home"),
    firstId,
  });
const collection = (id: string) => `/api/memory/projects/${id}`;
const fields = { title: "Build cache", body: "# Clear cache\n", conditions: "Toolchain 2" };
const file = (id: string) => join(server.paths.root, "memory/projects", projectId, `${id}.md`);

async function register(name: string): Promise<string> {
  const folder = join(scratch, name);
  mkdirSync(folder);
  const response = await server.request("POST", "/api/projects", { path: folder });
  expect(response.status).toBe(201);
  return (await response.json()).project.id;
}

beforeEach(async () => {
  scratch = mkdtempSync(join(tmpdir(), "pi-spore-memory-"));
  changes.length = 0;
  server = await start();
  projectId = await register("orchard");
  other = await register("meadow");
  path = collection(projectId);
});
afterEach(() => {
  server.close();
  rmSync(scratch, { recursive: true, force: true });
});

async function create(scope = "project") {
  const response = await server.request("POST", path, { scope, ...fields });
  expect(response.status).toBe(201);
  return parse(MemoryReceipt, await response.json(), "receipt");
}
const list = async (id = projectId) =>
  parse(MemoryList, await (await server.request("GET", collection(id))).json(), "list");
const read = async (url: string) =>
  parse(MemoryNote, await (await server.request("GET", url)).json(), "note");

it("preserves scope and provenance across restart and correction, signaling only committed changes", async () => {
  const { id, owner } = await create();
  const global = await create("global");
  const url = `${path}/project/${id}`;
  const { body, version, ...metadata } = await read(url);
  expect({ ...metadata, body }).toMatchObject({ ...fields, status: "user-confirmed", revision: 1 });
  expect((await list(other)).notes.map((n) => n.id)).toEqual([global.id]);
  expect(await read(`${collection(other)}/global/${global.id}`)).toMatchObject(global);
  server.close();
  const source = { kind: "Test run", reference: "run-42", evidence: "Clean build passed" };
  const verified = { ...metadata, status: "verified", source };
  writeFileSync(file(id), `---\n${JSON.stringify(verified)}\n---\n${body}`);
  // Reuse the first note's ID after the two project IDs to force a creation collision.
  server = await start(2);
  expect((await server.request("POST", path, { scope: "project", ...fields })).status).toBe(409);
  const note = await read(url);
  expect(note.version).not.toBe(version);
  expect(note).toMatchObject({ status: "verified", source });
  const edit = {
    ...fields,
    conditions: "Major upgrades",
    body: "Use a fresh build",
    version: note.version,
  };
  expect((await server.request("PUT", url, { ...edit, status: "verified" })).status).toBe(400);
  const saved = await server.request("PUT", url, edit, { "idempotency-key": "edit" });
  const receipt = parse(MemoryReceipt, await saved.json(), "receipt");
  expect(await read(url)).toMatchObject({
    ...receipt,
    source,
    status: "user-confirmed",
    conditions: edit.conditions,
    body: edit.body,
    createdAt: note.createdAt,
    correctedAt: expect.any(Number),
  });
  expect(readFileSync(file(id), "utf8")).not.toContain(fields.body);
  expect((await server.request("DELETE", url, { version: receipt.version })).status).toBe(200);
  expect(existsSync(file(id))).toBe(false);
  expect(changes).toEqual([
    { action: "create", id, owner, revision: 1 },
    { action: "create", id: global.id, owner: global.owner, revision: 1 },
    { action: "correct", id, owner, revision: 2 },
    { action: "forget", id, owner, revision: 2 },
  ]);
});

it("refuses stale writes and deletes, including body-only disk edits and simultaneous saves", async () => {
  const { id, version } = await create();
  const url = `${path}/project/${id}`;
  const original = readFileSync(file(id), "utf8");
  writeFileSync(file(id), `${original}Disk edit`);
  expect((await server.request("PUT", url, { ...fields, version })).status).toBe(409);
  expect((await server.request("DELETE", url, { version })).status).toBe(409);
  const latest = await read(url);
  expect(latest.body).toContain("Disk edit");
  const saves = await Promise.all(
    ["First", "Second"].map((body) =>
      server.request("PUT", url, { ...fields, body, version: latest.version }),
    ),
  );
  expect(saves.map((response) => response.status).sort()).toEqual([200, 409]);
  expect(changes).toHaveLength(2);
});

it("isolates malformed and oversized files and retries after manual recovery without replacing them", async () => {
  const { id, version } = await create();
  const healthy = await create();
  const original = readFileSync(file(id));
  const url = `${path}/project/${id}`;
  for (const damaged of [
    Buffer.from("---\n{private draft\n---\ntext"),
    Buffer.alloc(65537),
    readFileSync(file(healthy.id)),
    Buffer.from(original.toString().replace(projectId, other)),
  ]) {
    writeFileSync(file(id), damaged);
    const result = await list();
    expect(result.notes.map((n) => n.id)).toEqual([healthy.id]);
    expect(result.errors).toMatchObject([
      {
        id,
        owner: healthy.owner,
        path: `memory/projects/${projectId}/${id}.md`,
        problem: expect.any(String),
      },
    ]);
    expect(JSON.stringify(result.errors)).not.toContain("private draft");
    expect((await server.request("PUT", url, { ...fields, version })).ok).toBe(false);
    expect((await server.request("DELETE", url, { version })).ok).toBe(false);
    expect(readFileSync(file(id)).equals(damaged)).toBe(true);
  }
  writeFileSync(file(id), original);
  expect((await list()).errors).toEqual([]);
  expect((await read(url)).version).toBe(version);
});

it("rejects agent tokens, cross-project notes, traversal and symlinks at the file and directory", async () => {
  const { id, version } = await create();
  const url = `${path}/project/${id}`;
  const token = server.agentTokens.issue({ agentId: "agent", workspaceId: "work" });
  const headers = { "x-pi-spore-token": "", authorization: `Bearer ${token}` };
  expect((await server.request("GET", url, undefined, headers)).status).toBe(401);
  expect((await server.request("POST", path, { scope: "global", ...fields }, headers)).status).toBe(
    401,
  );
  expect((await server.request("GET", `${collection(other)}/project/${id}`)).status).toBe(404);
  expect((await server.request("GET", collection(id))).status).toBe(404);
  expect((await server.request("GET", `${path}/project/..%2F${other}%2F${id}`)).status).toBe(400);
  const outside = join(scratch, "outside.md");
  renameSync(file(id), outside);
  symlinkSync(outside, file(id));
  expect((await server.request("GET", url)).status).toBe(422);
  expect((await server.request("PUT", url, { version, ...fields })).status).toBe(422);
  expect((await server.request("DELETE", url, { version })).status).toBe(422);
  unlinkSync(file(id));
  renameSync(outside, file(id));
  const folder = join(server.paths.root, "memory/projects", projectId);
  renameSync(folder, outside);
  symlinkSync(outside, folder);
  expect((await server.request("GET", url)).status).toBe(422);
  expect((await server.request("POST", path, { scope: "project", ...fields })).status).toBe(422);
  expect((await list()).errors).toMatchObject([{ path: `memory/projects/${projectId}` }]);
});
