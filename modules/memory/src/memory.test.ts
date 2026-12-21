import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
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
import { ProjectsKey, projectsModule } from "@pi-spore/mod-projects/server";
import { createFolderProvider, vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import type { ServerModule } from "@pi-spore/module-api";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import { KnowledgeResult, MemoryList, MemoryNote, MemoryReceipt, parse } from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type Memory, type MemoryChange, MemoryKey, memoryModule } from "./server.js";

let scratch: string;
let server: TestServer;
let memory: Memory;
let projectId: string;
let other: string;
let path: string;
const changes: MemoryChange[] = [];
const observer: ServerModule = {
  id: "observer",
  core: false,
  requires: ["memory", "projects"],
  setup(host) {
    host.use(ProjectsKey).registerVcs({
      ...createFolderProvider(host.exec, host.home.worktrees),
      kind: "git",
      priority: 10,
      detect: async (root) => existsSync(join(root, ".git")),
    });
    memory = host.use(MemoryKey);
    memory.onChange((change) => changes.push(change));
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
  mkdirSync(folder, { recursive: true });
  const response = await server.request("POST", "/api/projects", { path: folder });
  expect(response.status).toBe(201);
  return (await response.json()).project.id;
}

async function wiki(name: string, files: Record<string, string>) {
  const root = join(scratch, name);
  execFileSync("git", ["init", "-q", root]);
  mkdirSync(join(root, "docs"));
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
  execFileSync("git", ["add", "-f", "."], { cwd: root });
  return { root, id: await register(name) };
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

it("finds a decision alongside competing reports and only the requested global baseline", async () => {
  const query = "Why do we use stable item IDs?";
  const path = "docs/design.md";
  const text = "Stable item IDs keep saves valid across renames.";
  const { id } = await wiki("game", { [path]: text });
  const second = await wiki("other", { [path]: "Stable item IDs in another project" });
  const lesson = {
    scope: "project",
    title: "Inventory",
    body: "Use array offsets, not stable item IDs.",
    conditions: "Legacy saves",
  } as const;
  await memory.create(second.id, lesson);
  await memory.create(id, { ...fields, scope: "project", body: "Why do we use caches?" });
  const global = await memory.create(id, { ...fields, scope: "global" });
  for (let i = 0; i < 7; i++) {
    await memory.create(id, lesson, {
      key: `run-${i}`,
      source: { kind: "report", runId: `run-${i}`, turnId: "turn" },
    });
  }
  const result = parse(
    KnowledgeResult,
    await memory.search(id, { query, baseline: true }),
    "search",
  );
  expect(result).toMatchObject({
    docs: "complete",
    project: "complete",
    global: "complete",
    omitted: true,
    baseline: [
      { id: global.id, owner: { scope: "global" }, status: "user-confirmed", text: fields.body },
    ],
  });
  expect(result.matches).toHaveLength(6);
  expect(result.matches[0]).toMatchObject({ path, line: 1, text });
  for (const hit of result.matches.slice(1)) {
    expect(hit).toMatchObject({
      owner: { scope: "project", projectId: id },
      text: lesson.body,
      status: "reported",
      conditions: lesson.conditions,
      source: { kind: "Worker report", reference: expect.stringContaining("run-") },
    });
  }
  expect(await memory.search(id, { query: '"Why do we use" OR * NOT (?' })).toMatchObject({
    matches: [],
    baseline: [],
  });
});

it("rereads local edits and drops withdrawn documents and forgotten notes", async () => {
  const path = "docs/keys.md";
  const { root, id } = await wiki("inventory", { [path]: "Obsolete anchors" });
  const note = await memory.create(id, { ...fields, scope: "project", body: "Obsolete anchors" });
  const target = { projectId: id, scope: "project", id: note.id } as const;
  const search = async (query: string) => (await memory.search(id, { query })).matches;
  expect(await search("obsolete")).toHaveLength(2);
  writeFileSync(join(root, path), `${"line\n".repeat(128)}🔑 Permanent keys`);
  const updated = await memory.correct(target, {
    ...fields,
    body: "Permanent anchors",
    version: note.version,
  });
  expect(await search("obsolete")).toEqual([]);
  expect(await search("permanent")).toMatchObject([
    { path, line: 129, offset: 640, clipped: true, text: "🔑 Permanent keys" },
    { id: note.id, revision: 2, text: "Permanent anchors" },
  ]);
  expect(await memory.inspectDocument(id, { path, offset: 641 })).toMatchObject({
    offset: 640,
    line: 129,
    text: "🔑 Permanent keys",
  });
  execFileSync("git", ["rm", "--cached", "-f", path], { cwd: root });
  await memory.forget(target, { version: updated.version });
  expect(await search("permanent")).toEqual([]);
  await expect(memory.inspectDocument(id, { path })).rejects.toMatchObject({ status: 404 });
});

it("excludes untracked, ignored and linked files and reports incomplete sources without private errors", async () => {
  const secret = "Excluded material";
  const paths = [
    "docs/ignored.md",
    "docs/link.md",
    "docs/hard.md",
    "docs/large.md",
    "docs/scratch.md",
    "docs/file.txt",
    "outside.md",
  ];
  const { root, id } = await wiki(
    "restricted",
    Object.fromEntries(
      paths.filter((path) => path !== "docs/scratch.md").map((path) => [path, secret]),
    ),
  );
  writeFileSync(join(root, ".gitignore"), "docs/ignored.md\n");
  writeFileSync(join(root, "docs/scratch.md"), secret);
  writeFileSync(join(root, "docs/large.md"), secret.repeat(40000));
  unlinkSync(join(root, "docs/link.md"));
  symlinkSync("scratch.md", join(root, "docs/link.md"));
  unlinkSync(join(root, "docs/hard.md"));
  linkSync(join(root, "outside.md"), join(root, "docs/hard.md"));
  for (const path of [...paths, "docs/../outside.md"]) {
    await expect(memory.inspectDocument(id, { path })).rejects.toThrow(
      /Invalid document request|Document unavailable/,
    );
  }
  const result = await memory.search(id, { query: "excluded" });
  expect(result).toMatchObject({ matches: [], docs: "partial" });
  expect(JSON.stringify(result)).not.toContain(root);
  const moved = join(root, "moved");
  renameSync(join(root, "docs"), moved);
  symlinkSync(moved, join(root, "docs"));
  writeFileSync(join(moved, "large.md"), secret);
  await expect(memory.inspectDocument(id, { path: "docs/large.md" })).rejects.toMatchObject({
    status: 404,
  });
  expect((await memory.search(id, { query: "excluded" })).matches).toEqual([]);
  const broken = await create();
  writeFileSync(file(broken.id), secret);
  const healthy = await create();
  expect(await memory.search(projectId, { query: "cache" })).toMatchObject({
    docs: "unavailable",
    project: "partial",
    matches: [{ id: healthy.id }],
  });
});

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

it("records a report once and replays its receipt even after restart and forget", async () => {
  const source = { kind: "report", runId: "run-7", turnId: "turn-2" } as const;
  const input = { scope: "project", ...fields } as const;
  expect((await server.request("POST", path, { ...input, source })).status).toBe(400);
  await expect(
    memory.create(projectId, { ...input, scope: "global" }, { key: "global", source }),
  ).rejects.toMatchObject({ code: "memory_scope" });
  const save = () => memory.create(projectId, input, { key: "report", source });
  const [first, second] = await Promise.all([save(), save()]);
  expect(second).toEqual(first);
  server.close();
  server = await start(10);
  const target = { projectId, scope: input.scope, id: first.id };
  expect(await memory.read(target)).toMatchObject({
    ...fields,
    status: "reported",
    source: { kind: "Worker report", reference: "Run run-7, turn turn-2" },
  });
  const forget = () =>
    memory.forget(
      target,
      { version: first.version },
      {
        key: "forget",
        source: { kind: "request", chatId: "chat", requestId: "request-1" },
      },
    );
  expect(await forget()).toEqual(first);
  expect(await save()).toEqual(first);
  expect(await forget()).toEqual(first);
  expect((await list()).notes).toEqual([]);
  expect(changes.map((change) => change.action)).toEqual(["create", "forget"]);
});

it("keeps planner evidence separate from a versioned human correction", async () => {
  const { id, version } = await memory.create(
    projectId,
    { scope: "project", ...fields },
    {
      key: "check",
      source: {
        kind: "planner",
        chatId: "chat",
        citation: "build.ts:8",
        explanation: "Cache key omits tool version",
      },
    },
  );
  const target = { projectId, scope: "project", id } as const;
  const source = {
    kind: "Planner check",
    reference: "Chat chat, build.ts:8",
    evidence: "Cache key omits tool version",
  };
  expect(await memory.read(target)).toMatchObject({ ...fields, status: "verified", source });
  const approval = (key: string) =>
    ({ key, source: { kind: "approval", approvalId: key } }) as const;
  const edit = { ...fields, body: "Clear on major upgrades", version };
  const corrected = await memory.correct(target, edit, approval("decision"));
  expect(await read(`${path}/project/${id}`)).toMatchObject({
    source,
    correctedBy: { kind: "user", reference: "Home approval decision" },
    status: "user-confirmed",
    revision: 2,
    body: edit.body,
  });
  const manual = `${readFileSync(file(id), "utf8")} only`;
  writeFileSync(file(id), manual);
  expect(await memory.correct(target, edit, approval("decision"))).toEqual(corrected);
  const stale = { version: corrected.version };
  await expect(
    memory.correct(target, { ...fields, ...stale }, approval("edit")),
  ).rejects.toMatchObject({ code: "memory_changed" });
  await expect(memory.forget(target, stale, approval("delete"))).rejects.toMatchObject({
    code: "memory_changed",
  });
  expect(readFileSync(file(id), "utf8")).toBe(manual);
  const latest = await memory.read(target);
  await memory.correct(target, { ...fields, version: latest.version });
  expect(await memory.read(target)).not.toHaveProperty("correctedBy");
});

it("refuses to repeat a direct request interrupted after file publication", async () => {
  server.store.run(`CREATE TEMP TRIGGER interrupt BEFORE UPDATE ON memory_operations
    BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  const operation = {
    key: "save",
    source: { kind: "request", chatId: "chat", requestId: "r1" },
  } as const;
  const save = () => memory.create(projectId, { ...fields, scope: "global" }, operation);
  await expect(save()).rejects.toThrow("interrupted");
  server.close();
  server = await start(10);
  await expect(save()).rejects.toMatchObject({ code: "memory_uncertain" });
  const { notes } = await list(other);
  expect(notes).toHaveLength(1);
  expect(await read(`${path}/global/${notes[0]?.id}`)).toMatchObject({
    status: "user-confirmed",
    source: { kind: "user", reference: "Chat chat, request r1" },
  });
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
