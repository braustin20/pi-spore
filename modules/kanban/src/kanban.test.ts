import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { actionsModule } from "@pi-spore/mod-actions/server";
import { type AgentEvent, createAgentsModule } from "@pi-spore/mod-agents/server";
import { artifactsModule } from "@pi-spore/mod-artifacts/server";
import { attentionModule } from "@pi-spore/mod-attention/server";
import { type Memory, MemoryKey, memoryModule } from "@pi-spore/mod-memory/server";
import { pipelinesModule } from "@pi-spore/mod-pipelines/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { runsModule } from "@pi-spore/mod-runs/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import type { ServerModule } from "@pi-spore/module-api";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import {
  type BoardEvent,
  Card,
  type CardColumn,
  CardDetail,
  CardList,
  type CardStartTarget,
  Project,
  parse,
  Run,
  StartCardResponse,
  type TaskPrDecision,
  TaskPrStatus,
  Workspace,
} from "@pi-spore/shared";
import Type from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Cards,
  CardsKey,
  cardBrief,
  kanbanModule,
  type TaskPrGrants,
  TaskPrGrantsKey,
} from "./server.js";

const CardBody = Type.Object({ card: Card });
const FAKE_PI = fileURLToPath(new URL("../../agents/test-fixtures/fake-pi.mjs", import.meta.url));

let server: TestServer;
let agents: ReturnType<typeof createAgentsModule>;
let scratch: string;
let record: string;
let cards: Cards;
let grants: TaskPrGrants;
let memory: Memory;
let beforeLaunch: (() => Promise<void>) | undefined;

/** Hands the test the module's interface, as another module would get it. */
const probe: ServerModule = {
  id: "probe",
  requires: ["kanban", "memory"],
  core: false,
  setup(host) {
    cards = host.use(CardsKey);
    grants = host.use(TaskPrGrantsKey);
    memory = host.use(MemoryKey);
  },
};

beforeEach(async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-kanban-")));
  record = join(scratch, "launches.jsonl");
  beforeLaunch = undefined;
  await start();
});

async function start(options?: { home: string; firstId: number }) {
  agents = createAgentsModule({
    pi: { command: process.execPath, args: [FAKE_PI] },
    resourceArgs: async () => {
      await beforeLaunch?.();
      return ["--no-extensions"];
    },
    roleDefaults: async () => ({ provider: "fake", modelId: "orchestrator-1", thinking: "high" }),
    baseEnv: {
      PATH: process.env.PATH,
      FAKE_PI_RECORD: record,
      FAKE_PI_REFUSE_FILE: join(scratch, "refuse"),
    },
    idleStopMs: 60_000,
    startTimeoutMs: 1_000,
  });
  server = await createTestServer(
    [
      projectsModule,
      vcsGitModule,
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
      probe,
    ],
    options,
  );
}

async function stop() {
  await agents.manager().stopAll();
  server.close();
}

afterEach(async () => {
  await stop();
  rmSync(scratch, { recursive: true, force: true });
});

/** The `--provider`, `--model`, and `--thinking` values of the chat launches so far. */
const launchModels = () =>
  (existsSync(record) ? readFileSync(record, "utf8") : "")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const { argv } = JSON.parse(line) as { argv: string[] };
      const after = (flag: string) => argv[argv.indexOf(flag) + 1];
      return `${after("--provider")}/${after("--model")} ${after("--thinking")}`;
    });

async function json(response: Response, status = 200): Promise<unknown> {
  const body: unknown = await response.json();
  if (response.status !== status) {
    throw new Error(`Expected ${status}, got ${response.status}: ${JSON.stringify(body)}`);
  }
  return body;
}

async function errorCode(response: Response, status: number): Promise<string> {
  return ((await json(response, status)) as { error: { code: string } }).error.code;
}

async function addProject(name: string): Promise<Project> {
  const path = join(scratch, name);
  mkdirSync(path);
  const body = await json(await server.request("POST", "/api/projects", { path }), 201);
  return parse(Type.Object({ project: Project }), body, "project").project;
}

async function addCard(request: Record<string, unknown>): Promise<Card> {
  const body = await json(await server.request("POST", "/api/kanban/cards", request), 201);
  return parse(CardBody, body, "card").card;
}

async function cardCall(method: string, path: string, body?: unknown): Promise<Card> {
  return parse(
    CardBody,
    await json(await server.request(method, `/api/kanban/cards/${path}`, body)),
    path,
  ).card;
}

const getCard = async (id: string) =>
  parse(CardDetail, await json(await server.request("GET", `/api/kanban/cards/${id}`)), "detail");

async function list(query = ""): Promise<Card[]> {
  return parse(
    CardList,
    await json(await server.request("GET", `/api/kanban/cards${query}`)),
    "list",
  ).cards;
}

/** Titles per column, in board order. */
async function board(): Promise<Partial<Record<CardColumn, string[]>>> {
  const columns: Partial<Record<CardColumn, string[]>> = {};
  for (const card of await list())
    columns[card.column] = [...(columns[card.column] ?? []), card.title];
  return columns;
}

/** Starts work from a card and waits until its worker chat got the brief, so no delivery outlives the test. */
async function startCard(id: string, request: Record<string, unknown>) {
  const result = parse(
    StartCardResponse,
    await json(await server.request("POST", `/api/kanban/cards/${id}/start`, request), 201),
    "start",
  );
  await until(() =>
    userMessages(result.chatId).some((text) => text.includes(`(card ${result.card.id})`)),
  );
  return result;
}

async function addWorkspace(projectId: string, name: string): Promise<Workspace> {
  const body = await json(
    await server.request("POST", "/api/workspaces", { projectId, name, isolation: "in-place" }),
    201,
  );
  return parse(Type.Object({ workspace: Workspace }), body, "workspace").workspace;
}

async function until(check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The user messages an agent got, as seen live. */
const userMessages = (agentId: string) =>
  (server.events.eventsOf(`agent:${agentId}`) as AgentEvent[]).flatMap((event) => {
    const pi =
      event.type === "pi"
        ? (event.event as { type: string; message?: { role: string; content: unknown } })
        : undefined;
    if (pi?.type !== "message_end" || pi.message?.role !== "user") return [];
    return [String(pi.message.content)];
  });

async function newWorker(workspaceId: string) {
  const { agent } = parse(
    Type.Object({ agent: Type.Object({ id: Type.String() }) }),
    await json(await server.request("POST", "/api/agents", { workspaceId }), 201),
    "agent",
  );
  return agent;
}

const queued = (agentId: string) =>
  (server.events.eventsOf(`agent:${agentId}`) as AgentEvent[]).flatMap((event) => {
    const pi =
      event.type === "pi"
        ? (event.event as { type: string; steering?: string[]; followUp?: string[] })
        : undefined;
    return pi?.type === "queue_update" ? [pi] : [];
  });

async function workspaceStep(id: string, step: "park" | "resume" | "archive") {
  return parse(
    Type.Object({ workspace: Workspace }),
    await json(await server.request("POST", `/api/workspaces/${id}/${step}`)),
    step,
  ).workspace;
}

describe("cards", () => {
  it("creates, lists, filters, and updates cards", async () => {
    const game = await addProject("game");
    const first = await addCard({
      title: "  Fix crafting UI ",
      body: "# Steps\n- one",
      projectId: game.id,
      labels: ["ui", " ui", "bug", " "],
      due: "2026-11-10",
    });
    expect(first).toMatchObject({
      title: "Fix crafting UI",
      body: "# Steps\n- one",
      projectId: game.id,
      labels: ["ui", "bug"],
      due: "2026-11-10",
      column: "backlog",
      position: 0,
      blockedBy: [],
      blocked: false,
    });
    await addCard({ title: "Write notes", column: "ready", labels: ["docs"] });
    await addCard({ title: "Second in backlog" });

    expect(await board()).toEqual({
      backlog: ["Fix crafting UI", "Second in backlog"],
      ready: ["Write notes"],
    });
    expect((await list(`?projectId=${game.id}`)).map((card) => card.title)).toEqual([
      "Fix crafting UI",
    ]);
    expect((await list("?label=docs")).map((card) => card.title)).toEqual(["Write notes"]);

    const updated = await cardCall("PATCH", first.id, {
      title: "Fix the crafting UI",
      projectId: null,
      due: null,
      labels: [],
    });
    expect(updated.title).toBe("Fix the crafting UI");
    expect(updated.projectId).toBeUndefined();
    expect(updated.due).toBeUndefined();
    expect(updated.labels).toEqual([]);
    expect(updated.body).toBe("# Steps\n- one");
  });

  it("rejects bad input with clear errors", async () => {
    const post = (body: unknown) => server.request("POST", "/api/kanban/cards", body);
    expect(await errorCode(await post({ title: "" }), 400)).toBe("invalid_request");
    expect(await errorCode(await post({ title: "x", due: "2026-02-30" }), 400)).toBe("bad_due");
    expect(await errorCode(await post({ title: "x", column: "later" }), 400)).toBe(
      "invalid_request",
    );
    expect(await errorCode(await post({ title: "x", projectId: "nope" }), 404)).toBe(
      "project_not_found",
    );
    expect(
      await errorCode(await post({ title: "x", blockedBy: [{ kind: "card", id: "nope" }] }), 404),
    ).toBe("card_not_found");
    const broken = await server.request("POST", "/api/kanban/cards", "{", {
      "content-type": "application/json",
    });
    expect(broken.status).toBe(400);
    expect(await errorCode(await server.request("GET", "/api/kanban/cards/nope"), 404)).toBe(
      "card_not_found",
    );
  });

  it("moves and reorders cards and keeps the history of column moves", async () => {
    const a = await addCard({ title: "A" });
    await addCard({ title: "B" });
    const c = await addCard({ title: "C" });

    await cardCall("POST", `${c.id}/move`, { column: "backlog", index: 1 });
    expect(await board()).toEqual({ backlog: ["A", "C", "B"] });

    await cardCall("POST", `${a.id}/move`, { column: "ready" });
    const moved = await cardCall("POST", `${a.id}/move`, { column: "review", index: 9 });
    expect(moved.position).toBe(0);
    expect(await board()).toEqual({ backlog: ["C", "B"], review: ["A"] });
    expect((await list()).map((card) => [card.title, card.position])).toEqual([
      ["C", 0],
      ["B", 1],
      ["A", 0],
    ]);

    const { history } = await getCard(a.id);
    expect(history.map((move) => [move.from, move.to, move.reason])).toEqual([
      [undefined, "backlog", "created"],
      ["backlog", "ready", "manual"],
      ["ready", "review", "manual"],
    ]);
  });

  it("deletes a card, its links, and the gap it leaves", async () => {
    const a = await addCard({ title: "A" });
    const b = await addCard({ title: "B" });
    const c = await addCard({ title: "C", blockedBy: [{ kind: "card", id: a.id }] });
    expect(c.blocked).toBe(true);

    await json(await server.request("DELETE", `/api/kanban/cards/${a.id}`));
    expect(await board()).toEqual({ backlog: ["B", "C"] });
    expect((await list()).map((card) => card.position)).toEqual([0, 1]);
    expect((await getCard(c.id)).card).toMatchObject({ blockedBy: [], blocked: false });
    expect((await getCard(b.id)).card.blocked).toBe(false);
  });
});

describe("Home items", () => {
  // The test clock starts at 2023-11-14 22:13 UTC. Due dates are local days, like the board's.
  const zone = process.env.TZ;
  const inZone = (name: string) => {
    process.env.TZ = name;
  };
  beforeEach(() => inZone("UTC"));
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  const home = async () =>
    (
      (await json(await server.request("GET", "/api/attention/inbox"))) as {
        items: { kind: string; source: string; id: string; title: string; href: string }[];
      }
    ).items.filter((item) => item.kind === "notice" && item.source === "kanban");

  it("shows overdue and due-today cards, and drops them when moved to done or re-dated", async () => {
    const late = await addCard({ title: "Late", due: "2023-11-01" });
    const today = await addCard({ title: "Today", due: "2023-11-14" });
    await addCard({ title: "Later", due: "2023-11-15" });
    await addCard({ title: "No date" });

    expect(await home()).toMatchObject([
      { id: today.id, title: "Due today: Today", href: `#/board/${today.id}` },
      { id: late.id, title: "Overdue: Late", href: `#/board/${late.id}` },
    ]);

    await cardCall("POST", `${late.id}/move`, { column: "done" });
    await cardCall("PATCH", today.id, { due: "2023-11-20" });
    expect(await home()).toEqual([]);
  });

  it("counts the due day in the server's local time, as the board does", async () => {
    // There it is already 2023-11-15 (UTC+14).
    inZone("Pacific/Kiritimati");
    const early = await addCard({ title: "Early", due: "2023-11-15" });
    await addCard({ title: "Tomorrow", due: "2023-11-16" });
    expect(await home()).toMatchObject([{ id: early.id, title: "Due today: Early" }]);
  });

  it("pushes the inbox when a card becomes overdue", async () => {
    await addCard({ title: "Late", due: "2023-11-01" });
    for (let tries = 0; tries < 200; tries++) {
      const pushed = server.events.eventsOf("attention:inbox") as { inbox: { items: unknown[] } }[];
      if (pushed.some((event) => event.inbox.items.length > 0)) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("The inbox with the overdue card was not pushed");
  });
});

describe("blockers", () => {
  it("shows card and workspace blockers and clears them when the work ends", async () => {
    const game = await addProject("game");
    const ws = await json(
      await server.request("POST", "/api/workspaces", {
        projectId: game.id,
        name: "Prep",
        isolation: "in-place",
      }),
      201,
    );
    const prepId = (ws as { workspace: Workspace }).workspace.id;
    const first = await addCard({ title: "First" });
    const later = await addCard({
      title: "Later",
      blockedBy: [
        { kind: "card", id: first.id },
        { kind: "workspace", id: prepId },
        { kind: "card", id: first.id },
      ],
    });
    expect(later.blockedBy).toEqual([
      { kind: "card", id: first.id, title: "First", column: "backlog", open: true },
      { kind: "workspace", id: prepId, name: "Prep", state: "active", open: true },
    ]);
    expect(later.blocked).toBe(true);

    await cardCall("POST", `${first.id}/move`, { column: "done" });
    expect((await getCard(later.id)).card.blocked).toBe(true);
    await workspaceStep(prepId, "archive");
    const cleared = (await getCard(later.id)).card;
    expect(cleared.blocked).toBe(false);
    expect(cleared.blockedBy.map((blocker) => blocker.open)).toEqual([false, false]);

    expect(
      await errorCode(
        await server.request("PATCH", `/api/kanban/cards/${later.id}`, {
          blockedBy: [{ kind: "card", id: later.id }],
        }),
        422,
      ),
    ).toBe("self_blocker");
    expect((await cardCall("PATCH", later.id, { blockedBy: [] })).blockedBy).toEqual([]);
  });
});

const receipts = () => server.store.all("SELECT * FROM kanban_note_receipts ORDER BY scope");

describe("starting work from a card", () => {
  it("adds bounded project evidence and global preferences privately on new and existing starts", async () => {
    const { id: projectId } = await addProject("game");
    const note = {
      scope: "project" as const,
      title: "Crafting",
      conditions: "Version two only",
      body: `Private layout ${"x".repeat(700)} clipped tail`,
    };
    const saved = await memory.create(projectId, note);
    const withdrawn = await memory.create(projectId, { ...note, body: "Outdated layout" });
    beforeLaunch = async () => {
      await memory.forget(
        { projectId, scope: "project", id: withdrawn.id },
        { version: withdrawn.version },
      );
    };
    await memory.create((await addProject("other")).id, { ...note, body: "Other project layout" });
    const global = await memory.create(projectId, {
      ...note,
      scope: "global",
      title: "Style",
      body: "Prefer short names",
    });
    const card = await addCard({ title: "Polish", labels: ["crafting"], body: "x".repeat(5000) });
    const first = await startCard(card.id, { projectId, isolation: "in-place" });
    expect(agents.manager().view(first.chatId).title).toBe(card.title);
    const message = userMessages(first.chatId)[0] ?? "";
    expect(message).not.toMatch(/Other project layout|Outdated layout|clipped tail/);
    expect(JSON.parse(message.split("\n").at(-1) ?? "")).toMatchObject({
      queryTruncated: true,
      docs: "unavailable",
      matches: [
        {
          id: saved.id,
          revision: 1,
          status: "user-confirmed",
          conditions: note.conditions,
          source: { reference: "Workbench" },
          clipped: true,
          text: expect.stringContaining("Private layout"),
        },
      ],
      baseline: [{ id: global.id, text: "Prefer short names" }],
    });
    expect((await getCard(card.id)).card.body).toBe(card.body);
    const recipient = {
      project_id: projectId,
      workspace_id: first.workspace.id,
      pending_since: null,
      observed_revision: null,
      skipped_revision: null,
    };
    expect(receipts()).toEqual([
      { ...recipient, scope: "global", note_id: global.id, revision: 1 },
      { ...recipient, scope: "project", note_id: saved.id, revision: 1 },
    ]);

    await memory.correct(
      { projectId, scope: "project", id: saved.id },
      {
        version: saved.version,
        title: note.title,
        conditions: "",
        body: "Updated layout",
      },
    );
    const next = await addCard({ title: "Adjust", body: "Crafting" });
    await startCard(next.id, { workspaceId: first.workspace.id });
    expect(userMessages(first.chatId).at(-1)).toContain("Updated layout");
    expect(receipts()).toMatchObject([{ revision: 1 }, { note_id: saved.id, revision: 2 }]);
  });

  it("corrects only active recipients across projects, following a busy or replaced chat", async () => {
    const { id: projectId } = await addProject("game");
    const begin = async (projectId: string) =>
      startCard((await addCard({ title: "Build", projectId })).id, { isolation: "in-place" });
    const unrelated = await begin(projectId);
    const note = await memory.create(projectId, {
      scope: "global",
      title: "Style",
      conditions: "",
      body: "Old naming",
    });
    const archived = await begin(projectId);
    await workspaceStep(archived.workspace.id, "archive");
    const other = await begin((await addProject("tools")).id);
    await until(() => agents.manager().view(other.chatId).status === "idle");
    await json(await server.request("POST", `/api/agents/${other.chatId}/close`));
    const busy = await begin(projectId);
    await until(() => agents.manager().view(busy.chatId).status === "idle");
    const prompt = (message: string) =>
      server.request("POST", `/api/agents/${busy.chatId}/prompt`, { message });
    await json(await prompt("bash:build"));
    await until(() => agents.manager().view(busy.chatId).status === "busy");
    await json(
      await server.request("PUT", `/api/memory/projects/${projectId}/global/${note.id}`, {
        version: note.version,
        title: "Style",
        conditions: "In tests",
        body: "Short names",
      }),
    );
    const agent = await newWorker(other.workspace.id);
    await until(() => userMessages(agent.id).length === 1);
    const correction = userMessages(agent.id)[0] ?? "";
    expect(correction).not.toContain("Old naming");
    expect(JSON.parse(correction.split("\n").at(-1) ?? "")).toMatchObject({
      id: note.id,
      revision: 2,
      text: "Short names",
      conditions: "In tests",
      status: "user-confirmed",
      source: { reference: "Workbench" },
    });
    await until(() => queued(busy.chatId).some((update) => update.followUp?.includes(correction)));
    await json(await prompt("bash-done"));
    await until(() => userMessages(busy.chatId).includes(correction));
    for (const { chatId } of [unrelated, archived, other])
      expect(userMessages(chatId)).toHaveLength(1);
  });

  it("retries a refused notice on the new orchestrator with only the latest correction", async () => {
    const { id: projectId } = await addProject("game");
    const fields = { title: "Crafting", conditions: "", body: "Old layout" };
    const note = await memory.create(projectId, { ...fields, scope: "project" });
    const target = { projectId, scope: "project" as const, id: note.id };
    const card = await addCard({ title: "Crafting", projectId });
    const { workspace, chatId } = await startCard(card.id, { isolation: "in-place" });
    const refuse = join(scratch, "refuse");
    writeFileSync(refuse, "Refused private layout");
    const first = await memory.correct(target, {
      ...fields,
      body: "Intermediate",
      version: note.version,
    });
    await until(() => !!agents.manager().view(chatId).deliveryError);
    expect(agents.manager().view(chatId).deliveryError).not.toContain("private layout");
    expect(receipts()).toMatchObject([{ revision: 1 }]);
    await json(await server.request("POST", `/api/agents/${chatId}/close`));
    const edit = () =>
      memory.correct(
        target,
        { ...fields, body: "Latest", version: first.version },
        {
          key: "correct",
          source: { kind: "request", chatId: "planner", requestId: "change" },
        },
      );
    await edit();
    rmSync(refuse);
    const agent = await newWorker(workspace.id);
    await until(() => userMessages(agent.id).length === 1);
    await edit();
    await json(await server.request("POST", `/api/agents/${agent.id}/prompt`, { message: "Next" }));
    await until(() => userMessages(agent.id).includes("Next"));
    expect(userMessages(agent.id)).toEqual([expect.stringContaining("Latest"), "Next"]);
    expect(userMessages(agent.id)[0]).not.toContain("Intermediate");
    expect(receipts()).toMatchObject([{ revision: 3, pending_since: null }]);
  });

  it("rechecks a correction racing first acceptance and retries invalid evidence without withdrawing it", async () => {
    const { id: projectId } = await addProject("game");
    const fields = { title: "Crafting", conditions: "", body: "Old layout" };
    const note = await memory.create(projectId, { ...fields, scope: "project" });
    const file = join(server.paths.root, "memory/projects", projectId, `${note.id}.md`);
    const manager = agents.manager();
    const prompt = manager.prompt.bind(manager);
    let corrected = "";
    vi.spyOn(manager, "prompt").mockImplementationOnce(async (...args) => {
      const accepted = await prompt(...args);
      await memory.correct(
        { projectId, scope: "project", id: note.id },
        { ...fields, body: "New layout", version: note.version },
      );
      corrected = readFileSync(file, "utf8");
      writeFileSync(file, "invalid");
      return accepted;
    });
    const card = await addCard({ title: "Crafting", projectId });
    const { chatId } = await startCard(card.id, { isolation: "in-place" });
    await until(() => !!manager.view(chatId).deliveryError);
    expect(userMessages(chatId)).toEqual([expect.stringContaining("Old layout")]);
    writeFileSync(file, corrected);
    await json(await server.request("POST", `/api/agents/${chatId}/prompt`, { message: "Next" }));
    await until(() => userMessages(chatId).includes("Next"));
    expect(userMessages(chatId).slice(1)).toEqual([expect.stringContaining("New layout"), "Next"]);
    expect(manager.view(chatId).deliveryError).toBeUndefined();
  });

  it("keeps the replacement's committed correction and withdrawal when an older card commits late", async () => {
    const { id: projectId } = await addProject("game");
    const fields = { title: "Crafting", conditions: "", body: "Old layout" };
    const saved = await memory.create(projectId, { ...fields, scope: "project" });
    const forgotten = await memory.create(projectId, { ...fields, scope: "global" });
    const card = () => addCard({ title: "Crafting", projectId });
    const { chatId, workspace } = await startCard((await card()).id, { isolation: "in-place" });
    const manager = agents.manager();
    await until(() => manager.view(chatId).status === "idle");
    const prompt = manager.prompt.bind(manager);
    const release = Promise.withResolvers<void>();
    vi.spyOn(manager, "prompt").mockImplementationOnce(async (...args) => {
      const accepted = await prompt(...args);
      await release.promise;
      return accepted;
    });
    await startCard((await card()).id, { workspaceId: workspace.id });
    await until(() => manager.view(chatId).status === "idle");
    await memory.correct(
      { projectId, scope: "project", id: saved.id },
      { ...fields, body: "New layout", version: saved.version },
    );
    await memory.forget(
      { projectId, scope: "global", id: forgotten.id },
      { version: forgotten.version },
    );
    await json(await server.request("POST", `/api/agents/${chatId}/close`));
    const replacement = await newWorker(workspace.id);
    const settled = (key: string) =>
      !server.services.jobs.list({ kind: "agents.delivery", key, states: ["running", "waiting"] })
        .length;
    await until(() => userMessages(replacement.id).length === 2 && settled(replacement.id));
    release.resolve();
    await until(() => settled(chatId) && settled(replacement.id));
    expect(userMessages(replacement.id)).toEqual([
      expect.stringContaining("New layout"),
      expect.stringContaining("Withdrawn:"),
    ]);
    expect(receipts()).toMatchObject([{ note_id: saved.id, revision: 2, pending_since: null }]);
  });

  it.each(["correction", "withdrawal"])(
    "does not replay a racing %s skipped on park after resume and restart",
    async (change) => {
      await stop();
      const home = join(scratch, "home");
      await start({ home, firstId: 0 });
      const { id: projectId } = await addProject("game");
      const fields = { title: "Crafting", conditions: "", body: "Old layout" };
      const note = await memory.create(projectId, { ...fields, scope: "project" });
      const target = { projectId, scope: "project" as const, id: note.id };
      const correct = () =>
        memory.correct(target, { ...fields, body: "New layout", version: note.version });
      const manager = agents.manager();
      const prompt = manager.prompt.bind(manager);
      const send = vi.spyOn(manager, "prompt");
      if (change === "withdrawal") send.mockImplementationOnce(prompt);
      const refuse = join(scratch, "refuse");
      send.mockImplementationOnce(async (...args) => {
        const accepted = await prompt(...args);
        if (change === "correction") await correct();
        else await memory.forget(target, { version: (await memory.read(target)).version });
        writeFileSync(refuse, "Refused");
        return accepted;
      });
      const card = await addCard({ title: "Crafting", projectId });
      const { chatId, workspace } = await startCard(card.id, { isolation: "in-place" });
      if (change === "withdrawal") await correct();
      await until(() => !!manager.view(chatId).deliveryError);
      await workspaceStep(workspace.id, "park");
      rmSync(refuse);
      await workspaceStep(workspace.id, "resume");
      await stop();
      const file = join(home, "memory/projects", projectId, `${note.id}.md`);
      const saved = change === "correction" ? readFileSync(file, "utf8") : undefined;
      if (saved) writeFileSync(file, "invalid");
      await start({ home, firstId: 1000 });
      if (saved) {
        await until(() => !!agents.manager().view(chatId).deliveryError);
        writeFileSync(file, saved);
      }
      await json(await server.request("POST", `/api/agents/${chatId}/prompt`, { message: "Next" }));
      await until(() => userMessages(chatId).includes("Next"));
      expect(userMessages(chatId)).toEqual(["Next"]);
      if (saved)
        expect(receipts()).toMatchObject([
          { revision: 1, skipped_revision: 2, pending_since: null },
        ]);
    },
  );

  it("recovers a missed forget after restart without quoting or repeating the withdrawal", async () => {
    await stop();
    const home = join(scratch, "home");
    await start({ home, firstId: 0 });
    const { id: projectId } = await addProject("game");
    const note = await memory.create(projectId, {
      scope: "project",
      title: "Private title",
      conditions: "",
      body: "Crafting layout",
    });
    const card = await addCard({ title: "Crafting", projectId });
    const { chatId, workspace } = await startCard(card.id, { isolation: "in-place" });
    await stop();
    // Publish without the listener, as if the server stopped before enqueue.
    const editor = await createTestServer([projectsModule, vcsFolderModule, memoryModule], {
      home,
      firstId: 1000,
    });
    const forget = (s: TestServer) =>
      s.request(
        "DELETE",
        `/api/memory/projects/${projectId}/project/${note.id}`,
        { version: note.version },
        { "Idempotency-Key": "forget" },
      );
    try {
      await json(await forget(editor));
    } finally {
      editor.close();
    }
    await start({ home, firstId: 2000 });
    await until(() => userMessages(chatId).length > 0);
    expect(userMessages(chatId)).toEqual([
      expect.stringContaining(
        `Withdrawn: ${JSON.stringify({ scope: "project", id: note.id, revision: 1 })}`,
      ),
    ]);
    expect(userMessages(chatId)[0]).not.toMatch(/Private title|Crafting layout|Workbench/);
    expect(receipts()).toEqual([]);
    await stop();
    await start({ home, firstId: 3000 });
    await json(await forget(server));
    const next = await addCard({ title: "Crafting", projectId });
    await startCard(next.id, { workspaceId: workspace.id });
    expect(userMessages(chatId)).toHaveLength(1);
    expect(userMessages(chatId)[0]).not.toMatch(/Withdrawn|Private title|Crafting layout/);
  });

  it("records nothing on refusal and refreshes a queued brief after withdrawal", async () => {
    const { id: projectId } = await addProject("game");
    const note = await memory.create(projectId, {
      scope: "project",
      title: "Crafting",
      conditions: "",
      body: "Withdrawn layout",
    });
    const card = await addCard({ title: "Crafting", projectId });
    const refuse = join(scratch, "refuse");
    writeFileSync(refuse, "Prompt refused: Withdrawn layout");
    const { chatId } = parse(
      StartCardResponse,
      await json(
        await server.request("POST", `/api/kanban/cards/${card.id}/start`, {
          isolation: "in-place",
        }),
        201,
      ),
      "start",
    );
    await until(() => !!agents.manager().view(chatId).deliveryError);
    expect(agents.manager().view(chatId).deliveryError).not.toContain("Withdrawn layout");
    expect(receipts()).toEqual([]);
    await memory.forget({ projectId, scope: "project", id: note.id }, { version: note.version });
    rmSync(refuse);
    await json(await server.request("POST", `/api/agents/${chatId}/prompt`, { message: "Next" }));
    await until(() => userMessages(chatId).includes("Next"));
    expect(userMessages(chatId)[0]).toContain(`(card ${card.id})`);
    expect(userMessages(chatId)[0]).not.toContain("Withdrawn layout");
    expect(receipts()).toEqual([]);
  });

  it("starts a workspace named after the card, links it, and moves the card to In progress", async () => {
    const game = await addProject("game");
    const card = await addCard({ title: "Fix crafting UI", column: "ready" });

    expect(
      await errorCode(
        await server.request("POST", `/api/kanban/cards/${card.id}/start`, {
          isolation: "in-place",
        }),
        400,
      ),
    ).toBe("project_required");

    const result = await startCard(card.id, { projectId: game.id, isolation: "in-place" });
    expect(result.created?.workspace).toEqual(result.workspace);
    expect(result.workspace).toMatchObject({ name: "Fix crafting UI", state: "active" });
    expect(result.card).toMatchObject({
      column: "in-progress",
      projectId: game.id,
      workspaceId: result.workspace.id,
    });
    expect(cards.forWorkspace(result.workspace.id).map((found) => found.id)).toEqual([card.id]);
    expect((await list(`?workspaceId=${result.workspace.id}`)).map((found) => found.id)).toEqual([
      card.id,
    ]);
    // The new workspace's worker chat gets the brief, so the work starts.
    const brief = cardBrief(result.card, "The user started it here.");
    expect(userMessages(result.chatId)[0]).toContain(brief);
    expect((await getCard(card.id)).history.at(-1)).toMatchObject({
      from: "ready",
      to: "in-progress",
      reason: "workspace-started",
    });

    expect(
      await errorCode(
        await server.request("POST", `/api/kanban/cards/${card.id}/start`, {
          isolation: "in-place",
        }),
        409,
      ),
    ).toBe("card_has_workspace");
  });

  it("reopens the original card prompt and title after a board edit even when lookup failed", async () => {
    await stop();
    const home = join(scratch, "home");
    await start({ home, firstId: 0 });
    const card = await addCard({
      projectId: (await addProject("garden")).id,
      title: "Warn before watering",
      body: "## Goal\nShow the forecast.",
    });
    vi.spyOn(memory, "search").mockRejectedValueOnce(new Error("offline"));
    const { chatId } = await startCard(card.id, { isolation: "in-place" });
    const prompt = `${cardBrief(card, "The user started it here.")}\n\nPrivate project context unavailable.`;
    expect(userMessages(chatId)).toEqual([prompt]);
    await cardCall("PATCH", card.id, { title: "New title", body: "New goal" });
    await stop();
    await start({ home, firstId: 1000 });
    const [snapshot] = (await server.events.snapshot(`agent:${chatId}`)) as AgentEvent[];
    expect(snapshot).toMatchObject({ agent: { title: card.title } });
    expect(snapshot?.type === "snapshot" && snapshot.chat.messages[0]).toMatchObject({
      role: "user",
      content: prompt,
    });
  });

  it("asks before it starts a blocked card", async () => {
    const game = await addProject("game");
    const blocker = await addCard({ title: "Design first" });
    const card = await addCard({
      title: "Build it",
      projectId: game.id,
      blockedBy: [{ kind: "card", id: blocker.id }],
    });
    const refused = await server.request("POST", `/api/kanban/cards/${card.id}/start`, {
      isolation: "in-place",
    });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: { code: string; message: string } }).error).toEqual({
      code: "card_blocked",
      message: "This card is blocked by: Design first",
    });
    const workspaces = await json(await server.request("GET", "/api/workspaces"));
    expect((workspaces as { workspaces: unknown[] }).workspaces).toEqual([]);

    const result = await startCard(card.id, { isolation: "in-place", confirmBlocked: true });
    expect(result.card.column).toBe("in-progress");

    const other = await addProject("other");
    const second = await addCard({ title: "Elsewhere", projectId: game.id });
    expect(
      await errorCode(
        await server.request("POST", `/api/kanban/cards/${second.id}/start`, {
          projectId: other.id,
          isolation: "in-place",
        }),
        422,
      ),
    ).toBe("project_mismatch");
  });
});

/** A git project on `main` with one commit, so it supports runs. */
async function addGitProject(name: string): Promise<Project> {
  const path = join(scratch, name);
  mkdirSync(path);
  writeFileSync(join(path, "a.txt"), "one\n");
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["add", "."],
    ["commit", "-q", "-m", "base"],
  ]) {
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: path });
  }
  const body = await json(await server.request("POST", "/api/projects", { path }), 201);
  return parse(Type.Object({ project: Project }), body, "project").project;
}

describe("task PR authority", () => {
  const ordinary = { kind: "new", isolation: "new" } as const;
  const approve = (id: string, subject?: unknown) =>
    server.request("POST", `/api/attention/approvals/${id}/approve`, { subject });
  const settled = () =>
    until(
      () =>
        !server.services.jobs.list({ kind: "agents.delivery", states: ["running", "waiting"] })
          .length,
    );

  async function fixture() {
    const project = await addGitProject("game");
    const projectId = project.id;
    const { workspace } = parse(
      Type.Object({ workspace: Workspace }),
      await json(await server.request("POST", "/api/workspaces/planner", { projectId })),
      "planner",
    );
    const caller = { workspaceId: workspace.id, agentId: (await newWorker(workspace.id)).id };
    const card = await addCard({ projectId, title: "Crafting", body: "Add recipes" });
    const destination = {
      repository: "example/game",
      pushDestination: "github.com/example/game",
      base: "main",
      initialOid: execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: project.path,
        encoding: "utf8",
      }).trim(),
    };
    let decision: TaskPrDecision | undefined;
    grants.setStartChecks({ decision: () => decision, resolve: async () => ({ ...destination }) });
    const file = (target: CardStartTarget, companionIds: string[] = []) =>
      cards.requestStart(
        caller,
        card.id,
        { target, reason: "Next" },
        { description: "Build crafting and its tests", companionIds },
      );
    const choose = async (
      target: CardStartTarget,
      level: TaskPrDecision["level"],
      companionIds?: string[],
    ) => {
      const approval = file(target, companionIds);
      decision = { snapshot: await grants.snapshot(approval, target), level };
      return decision;
    };
    return { card, projectId, caller, destination, choose, file };
  }

  it("binds one new branch on approval and keeps the user's revocation across restart", async () => {
    await stop();
    const home = join(scratch, "home");
    await start({ home, firstId: 0 });
    const { card, caller, choose } = await fixture();
    const decision = await choose(ordinary, "open");
    const id = decision.snapshot.approvalId;
    await json(await approve(id));
    await settled();
    const workspaceId = cards.get(card.id).workspaceId as string;
    const grant = grants.status(workspaceId);
    expect(grant?.grant).toEqual({
      ...decision,
      workspaceId,
      line: expect.stringMatching(/^spore\//),
      directStart: true,
    });
    expect(grant?.blocked).toBeUndefined();
    const path = `/api/kanban/workspaces/${workspaceId}/task-pr`;
    const reader = server.agentTokens.issue({ ...caller, readApi: true });
    for (const action of ["status", "revoke"]) {
      expect(
        (
          await server.request(
            "POST",
            `${path}/${action}`,
            {},
            { "x-pi-spore-token": "", authorization: `Bearer ${reader}` },
          )
        ).status,
      ).toBe(401);
    }
    await workspaceStep(workspaceId, "archive");
    expect(grants.status(workspaceId)?.blocked).toBeDefined();
    const read = async (action: string) =>
      parse(
        Type.Object({ status: TaskPrStatus }),
        await json(await server.request("POST", `${path}/${action}`)),
        action,
      ).status;
    const revoked = await read("revoke");
    expect(revoked).toMatchObject({
      blocked: "Revoked",
      history: [
        { actor: "user", event: "bound" },
        { actor: "user", event: "revoked" },
      ],
    });
    await stop();
    await start({ home, firstId: 1000 });
    expect(await read("status")).toEqual(revoked);
    expect(await read("revoke")).toEqual(revoked);
    expect(await errorCode(await approve(id), 409)).toBe("approval_decided");
  });

  it("requires exactly the approved run cards and text, not their columns, and stops on cancellation", async () => {
    const { card, projectId, choose } = await fixture();
    const companion = await addCard({ projectId, title: "Tests", body: "Cover recipes" });
    const decision = await choose({ kind: "run" }, "open-and-merge", [companion.id]);
    await json(await approve(decision.snapshot.approvalId));
    await settled();
    const workspaceId = cards.get(card.id).workspaceId as string;
    const status = () => grants.status(workspaceId);
    expect(status()?.grant).toMatchObject({
      ...decision,
      runId: expect.any(String),
      line: expect.stringMatching(/^run\//),
    });
    expect(cards.get(companion.id).workspaceId).toBeUndefined();
    expect(status()?.blocked).toBeDefined();
    await startCard(companion.id, { workspaceId });
    cards.workChanged(workspaceId, "review", "reviewing");
    expect(status()?.blocked).toBeUndefined();
    await cardCall("PATCH", companion.id, { body: "More work" });
    expect(status()?.blocked).toBeDefined();
    await cardCall("PATCH", companion.id, { body: companion.body });
    const extra = await addCard({ projectId, title: "Unrelated" });
    await startCard(extra.id, { workspaceId });
    expect(status()?.blocked).toBeDefined();
    await json(await server.request("DELETE", `/api/kanban/cards/${extra.id}`));
    expect(status()?.blocked).toBeUndefined();
    await json(await server.request("POST", `/api/runs/${status()?.grant.runId}/cancel`));
    expect(status()?.blocked).toBe("Run cancelled");
  });

  it("rejects stale scope, wrong planner, unsafe targets and a mismatched checkout tip", async () => {
    const { card, caller, choose, file, destination } = await fixture();
    const run = { kind: "run" } as const;
    const foreign = await addCard({ projectId: (await addProject("other")).id, title: "Foreign" });
    await expect(grants.snapshot(file(run, [foreign.id]), run)).rejects.toMatchObject({
      status: 409,
    });
    expect(() => file(run, [foreign.id, foreign.id])).toThrow();
    const { snapshot } = await choose(ordinary, "open");
    for (const target of [
      { kind: "existing", workspaceId: caller.workspaceId },
      { kind: "new", isolation: "existing", line: "main" },
      { kind: "new", isolation: "in-place" },
    ]) {
      expect(
        (
          await approve(snapshot.approvalId, {
            cardId: card.id,
            target,
            scope: { description: snapshot.description, companionIds: [] },
          })
        ).status,
      ).toBe(409);
    }
    await cardCall("PATCH", card.id, { body: "Changed" });
    expect((await approve(snapshot.approvalId)).status).toBe(409);
    destination.initialOid = "a".repeat(40);
    const changed = await choose(ordinary, "open");
    expect((await approve(changed.snapshot.approvalId)).status).toBe(409);
    expect(cards.get(card.id).workspaceId).toBeUndefined();
    await json(
      await server.request("POST", "/api/agents/chats", {
        workspaceId: caller.workspaceId,
        kind: "worker",
      }),
      201,
    );
    expect((await approve(changed.snapshot.approvalId)).status).toBe(403);
  });

  it("never upgrades a regular start from a request body or another approval's choice", async () => {
    const { card, caller, choose } = await fixture();
    const decision = await choose(ordinary, "open-and-merge");
    const legacy = cards.requestStart(caller, card.id, {
      target: ordinary,
      reason: "Open and merge",
    });
    expect((await approve(legacy.id, { cardId: card.id, target: ordinary, decision })).status).toBe(
      400,
    );
    expect(
      (
        await approve(legacy.id, {
          cardId: card.id,
          target: ordinary,
          scope: { description: "Open", companionIds: [] },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await server.request("POST", `/api/kanban/cards/${card.id}/start`, {
          isolation: "new",
          decision,
        })
      ).status,
    ).toBe(400);
    await json(await approve(legacy.id));
    await settled();
    expect(grants.status(cards.get(card.id).workspaceId as string)).toBeUndefined();
    expect((await approve(decision.snapshot.approvalId)).status).toBe(409);
  });
});

const RunStart = Type.Intersect([StartCardResponse, Type.Object({ run: Run })]);
const startRun = async (id: string, request: Record<string, unknown> = {}) =>
  parse(
    RunStart,
    await json(
      await server.request("POST", `/api/kanban/cards/${id}/start`, { run: true, ...request }),
      201,
    ),
    "start",
  );

describe("starting a run from a card", () => {
  it("creates the run, links its workspace, moves the card, and briefs the coordinator", async () => {
    const game = await addGitProject("game");
    const card = await addCard({ title: "Build crafting", column: "ready", projectId: game.id });

    const result = await startRun(card.id);
    const runs = (await json(await server.request("GET", `/api/runs?projectId=${game.id}`))) as {
      runs: Run[];
    };
    expect(runs.runs.map((run) => run.id)).toEqual([result.run.id]);
    expect(result.card).toMatchObject({
      column: "in-progress",
      workspaceId: result.run.workspaceId,
    });
    expect(result.workspace.id).toBe(result.run.workspaceId);
    expect(result.chatId).toBe(result.run.coordinatorAgentId);
    const brief = cardBrief(result.card, "The user started it here.");
    await until(() => userMessages(result.chatId).includes(brief));
    expect((await getCard(card.id)).history.at(-1)).toMatchObject({
      from: "ready",
      to: "in-progress",
      reason: "run-started",
    });
  });

  it("moves the card to Review on a PR and to Done when the run workspace is archived", async () => {
    const game = await addGitProject("game");
    const card = await addCard({ title: "Build crafting", projectId: game.id });
    const { run, chatId } = await startRun(card.id);
    await until(() => userMessages(chatId).some((text) => text.includes(`(card ${card.id})`)));

    cards.workChanged(run.workspaceId, "review", "pr-opened");
    expect((await getCard(card.id)).card.column).toBe("review");

    await workspaceStep(run.workspaceId, "archive");
    expect((await getCard(card.id)).card.column).toBe("done");
  });

  it("refuses a project without runs and leaves the card where it was", async () => {
    const folder = await addProject("folder");
    const card = await addCard({ title: "Nope", column: "ready", projectId: folder.id });
    expect(
      await errorCode(
        await server.request("POST", `/api/kanban/cards/${card.id}/start`, { run: true }),
        422,
      ),
    ).toBe("not_supported");
    expect((await getCard(card.id)).card).toMatchObject({ column: "ready" });
    expect((await getCard(card.id)).card.workspaceId).toBeUndefined();
  });

  it("starts the coordinator chat on the model of the request", async () => {
    const game = await addGitProject("game");
    const card = await addCard({ title: "Use mine", projectId: game.id, model: "fake/card-model" });
    const { chatId } = await startRun(card.id, { model: "fake/start-model" });
    await until(() => userMessages(chatId).some((text) => text.includes(`(card ${card.id})`)));
    expect(launchModels()).toEqual(["fake/start-model high"]);
  });
});

describe("the model of a new chat", () => {
  it("stores a card's model, checks its shape, and clears it", async () => {
    const card = await addCard({ title: "Pick a model", model: "fake/card-model" });
    expect(card.model).toBe("fake/card-model");
    expect((await cardCall("PATCH", card.id, { title: "Renamed" })).model).toBe("fake/card-model");
    expect((await cardCall("PATCH", card.id, { model: "fake/other" })).model).toBe("fake/other");
    expect((await cardCall("PATCH", card.id, { model: null })).model).toBeUndefined();
    for (const model of ["no-slash", "/id", "provider/", "a b/c"]) {
      expect(
        (await server.request("PATCH", `/api/kanban/cards/${card.id}`, { model })).status,
      ).toBe(400);
    }
    expect(
      (await server.request("POST", "/api/kanban/cards", { title: "x", model: "x" })).status,
    ).toBe(400);
  });

  it("starts the chat on the card's model, with the thinking of the role", async () => {
    const game = await addProject("game");
    const card = await addCard({ title: "Use mine", projectId: game.id, model: "fake/card-model" });
    await startCard(card.id, { isolation: "in-place" });
    expect(launchModels()).toEqual(["fake/card-model high"]);
  });

  it("prefers the model of the start over the card's", async () => {
    const game = await addProject("game");
    const card = await addCard({ title: "Use mine", projectId: game.id, model: "fake/card-model" });
    await startCard(card.id, { isolation: "in-place", model: "fake/start-model" });
    expect(launchModels()).toEqual(["fake/start-model high"]);
  });

  it("uses the orchestrator default when neither names a model", async () => {
    const game = await addProject("game");
    const card = await addCard({ title: "Default", projectId: game.id });
    await startCard(card.id, { isolation: "in-place" });
    expect(launchModels()).toEqual(["fake/orchestrator-1 high"]);
  });

  it("refuses a model for an existing workspace and starts nothing", async () => {
    const game = await addProject("game");
    const workspace = await addWorkspace(game.id, "Crafting");
    const card = await addCard({ title: "Too late", projectId: game.id });
    const response = await server.request("POST", `/api/kanban/cards/${card.id}/start`, {
      workspaceId: workspace.id,
      model: "fake/start-model",
    });
    expect(await errorCode(response, 400)).toBe("model_needs_new_workspace");
    expect((await getCard(card.id)).card).toMatchObject({ column: "backlog" });
  });

  it("starts an approved card on the model the user changed it to", async () => {
    const game = await addProject("game");
    const asking = await addWorkspace(game.id, "Planner");
    const { agent } = parse(
      Type.Object({ agent: Type.Object({ id: Type.String() }) }),
      await json(await server.request("POST", "/api/agents", { workspaceId: asking.id }), 201),
      "agent",
    );
    const card = await addCard({
      title: "Approve me",
      projectId: game.id,
      model: "fake/card-model",
    });
    const target = { kind: "new", isolation: "in-place" };
    const approval = cards.requestStart({ agentId: agent.id, workspaceId: asking.id }, card.id, {
      target: { kind: "new", isolation: "in-place" },
      reason: "Next",
    });

    await json(
      await server.request("POST", `/api/attention/approvals/${approval.id}/approve`, {
        subject: { cardId: card.id, target, model: "fake/changed-model" },
      }),
    );
    // Wait for both deliveries (the brief and the decision) so none outlives the test.
    await until(
      async () =>
        userMessages(agent.id).some((text) => text.includes("approved your request")) &&
        launchModels().includes("fake/changed-model high"),
    );
    expect(launchModels()).not.toContain("fake/card-model high");
  });

  it("re-checks the model of a changed approval", async () => {
    const game = await addProject("game");
    const asking = await addWorkspace(game.id, "Planner");
    const { agent } = parse(
      Type.Object({ agent: Type.Object({ id: Type.String() }) }),
      await json(await server.request("POST", "/api/agents", { workspaceId: asking.id }), 201),
      "agent",
    );
    const card = await addCard({ title: "Approve me", projectId: game.id });
    const approval = cards.requestStart({ agentId: agent.id, workspaceId: asking.id }, card.id, {
      target: { kind: "new", isolation: "in-place" },
      reason: "Next",
    });
    const response = await server.request(
      "POST",
      `/api/attention/approvals/${approval.id}/approve`,
      {
        subject: { cardId: card.id, target: { kind: "new", isolation: "in-place" }, model: "bad" },
      },
    );
    expect(response.status).toBe(400);
  });
});

describe("starting work in an existing workspace", () => {
  it("links the card, moves it, and sends the brief to the active worker chat", async () => {
    const game = await addProject("game");
    const workspace = await addWorkspace(game.id, "Crafting");
    const { agent } = parse(
      Type.Object({ agent: Type.Object({ id: Type.String() }) }),
      await json(await server.request("POST", "/api/agents", { workspaceId: workspace.id }), 201),
      "agent",
    );
    const blocker = await addCard({ title: "Design first", projectId: game.id, column: "done" });
    const card = await addCard({
      title: "Polish the crafting UI",
      body: "Make the buttons bigger.",
      projectId: game.id,
      labels: ["plan:craft"],
      blockedBy: [{ kind: "card", id: blocker.id }],
    });

    const result = await startCard(card.id, { workspaceId: workspace.id });
    expect(result.created).toBeUndefined();
    expect(result.chatId).toBe(agent.id);
    expect(result.card).toMatchObject({ column: "in-progress", workspaceId: workspace.id });
    const brief = cardBrief(result.card, "The user started it here.");
    expect(brief).toBe(
      [
        "Work on this card from the pi-spore board. The user started it here.",
        "",
        `Card: Polish the crafting UI (card ${card.id})`,
        "Labels: plan:craft",
        "Blocked by:",
        `- card "Design first" (${blocker.id}), Done`,
        "",
        "Make the buttons bigger.",
      ].join("\n"),
    );
    expect(userMessages(agent.id)[0]).toContain(brief);
    expect((await getCard(card.id)).history.at(-1)).toMatchObject({
      to: "in-progress",
      reason: "workspace-started",
    });
  });

  it("queues the brief as a follow-up when the worker is busy", async () => {
    const game = await addProject("game");
    const workspace = await addWorkspace(game.id, "Busy");
    const { agent } = parse(
      Type.Object({ agent: Type.Object({ id: Type.String() }) }),
      await json(await server.request("POST", "/api/agents", { workspaceId: workspace.id }), 201),
      "agent",
    );
    const card = await addCard({ title: "Next thing", projectId: game.id });
    const pasted = cardBrief(card, "The user started it here.");
    const prompt = (message: string) =>
      server.request("POST", `/api/agents/${agent.id}/prompt`, { message });
    await json(await prompt(pasted));
    await until(
      () =>
        userMessages(agent.id).length === 1 && agents.manager().view(agent.id).status === "idle",
    );
    expect(agents.manager().view(agent.id).title).toMatch(/^Work on this card/);
    const hold = join(workspace.path, ".fake-pi-hold-settle");
    writeFileSync(hold, "");
    await json(await prompt("turns:1"));
    await until(() => agents.manager().view(agent.id).status === "busy");
    await json(await server.request("POST", `/api/agents/${agent.id}/title`, { title: "My chat" }));
    const result = parse(
      StartCardResponse,
      await json(
        await server.request("POST", `/api/kanban/cards/${card.id}/start`, {
          workspaceId: workspace.id,
        }),
        201,
      ),
      "start",
    );
    const brief = cardBrief(result.card, "The user started it here.");
    // The busy run is not cut off: the brief waits in Pi's follow-up queue, not as a steer.
    await until(() =>
      queued(agent.id).some((update) => update.followUp?.some((text) => text.startsWith(brief))),
    );
    rmSync(hold);
    expect(queued(agent.id).every((update) => (update.steering ?? []).length === 0)).toBe(true);
    expect(agents.manager().view(agent.id).title).toBe("My chat");
  });

  it("creates the worker chat when the workspace has none", async () => {
    const game = await addProject("game");
    const workspace = await addWorkspace(game.id, "Empty");
    const card = await addCard({ title: "Start here", projectId: game.id });
    const result = await startCard(card.id, { workspaceId: workspace.id });
    expect(agents.manager().view(result.chatId)).toMatchObject({
      workspaceId: workspace.id,
      kind: "worker",
      active: true,
    });
  });

  it("refuses a parked workspace and another project's workspace", async () => {
    const game = await addProject("game");
    const other = await addProject("other");
    const parked = await addWorkspace(game.id, "Parked");
    await workspaceStep(parked.id, "park");
    const elsewhere = await addWorkspace(other.id, "Elsewhere");
    const card = await addCard({ title: "Somewhere", projectId: game.id });
    const start = (workspaceId: string) =>
      server.request("POST", `/api/kanban/cards/${card.id}/start`, { workspaceId });
    expect(await errorCode(await start(parked.id), 409)).toBe("workspace_not_active");
    expect(await errorCode(await start(elsewhere.id), 422)).toBe("project_mismatch");
    expect(await errorCode(await start("nope"), 404)).toBe("workspace_not_found");
    expect((await getCard(card.id)).card).toMatchObject({ column: "backlog" });
    expect((await getCard(card.id)).card.workspaceId).toBeUndefined();
  });

  it("refuses the planner workspace, so work from a card never starts there", async () => {
    const game = await addProject("game");
    const planner = parse(
      Type.Object({ workspace: Workspace }),
      await json(await server.request("POST", "/api/workspaces/planner", { projectId: game.id })),
      "planner",
    ).workspace;
    const card = await addCard({ title: "Somewhere", projectId: game.id });

    expect(
      await errorCode(
        await server.request("POST", `/api/kanban/cards/${card.id}/start`, {
          workspaceId: planner.id,
        }),
        409,
      ),
    ).toBe("planner_workspace");
    expect((await getCard(card.id)).card).toMatchObject({ column: "backlog" });
    expect((await getCard(card.id)).card.workspaceId).toBeUndefined();
  });
});

describe("automatic moves", () => {
  it("moves the card to Done on archive, and a manual move wins until the next change", async () => {
    const game = await addProject("game");
    const card = await addCard({ title: "Ship it", projectId: game.id });
    const { workspace } = await startCard(card.id, { isolation: "in-place" });
    const workspaceId = workspace.id;

    // A manual move stays through changes that do not move cards.
    await cardCall("POST", `${card.id}/move`, { column: "review" });
    await workspaceStep(workspaceId, "park");
    await workspaceStep(workspaceId, "resume");
    expect((await getCard(card.id)).card.column).toBe("review");

    await workspaceStep(workspaceId, "archive");
    const { card: done, history } = await getCard(card.id);
    expect(done.column).toBe("done");
    expect(history.at(-1)).toMatchObject({
      from: "review",
      to: "done",
      reason: "workspace-archived",
    });

    await cardCall("POST", `${card.id}/move`, { column: "backlog" });
    expect((await getCard(card.id)).card.column).toBe("backlog");
  });

  it("clears the archived mark when a card leaves Done", async () => {
    const card = await addCard({ title: "Old work", column: "done" });
    server.store.run("UPDATE kanban_cards SET archived_at = ? WHERE id = ?", 5, card.id);
    expect((await getCard(card.id)).card.archivedAt).toBe(5);

    await cardCall("POST", `${card.id}/move`, { column: "ready" });
    const { card: moved } = await getCard(card.id);
    expect(moved.column).toBe("ready");
    expect(moved.archivedAt).toBeUndefined();
  });

  it("lets other modules move the cards of a workspace", async () => {
    const game = await addProject("game");
    const card = await addCard({ title: "Review me", projectId: game.id });
    const { workspace } = await startCard(card.id, { isolation: "in-place" });

    cards.workChanged(workspace.id, "review", "pipeline-passed");
    cards.workChanged(workspace.id, "review", "pr-opened");
    const { card: moved, history } = await getCard(card.id);
    expect(moved.column).toBe("review");
    expect(history.map((move) => move.reason)).toEqual([
      "created",
      "workspace-started",
      "pipeline-passed",
    ]);
  });
});

describe("live board", () => {
  it("sends the board on subscribe and after every change", async () => {
    const [snapshot] = (await server.events.snapshot("kanban:board")) as BoardEvent[];
    expect(snapshot).toEqual({ type: "board", cards: [] });

    const card = await addCard({ title: "Live" });
    await cardCall("POST", `${card.id}/move`, { column: "ready" });
    const events = server.events.eventsOf("kanban:board") as BoardEvent[];
    expect(events.map((event) => event.cards.map((found) => found.column))).toEqual([
      ["backlog"],
      ["ready"],
    ]);
  });
});
