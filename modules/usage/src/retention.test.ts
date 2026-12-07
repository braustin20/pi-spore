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
import { agentsModule } from "@pi-spore/mod-agents/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fakeAttention } from "./fake-attention.js";
import { fakePipelines } from "./fake-pipelines.js";
import { createUsageModule } from "./server.js";

const DAY = 86_400_000;
const START = 1_700_000_000_000;
// The test clock ticks once per call, so a restart time is a little past a whole number of days.
const SLACK = 10_000;

let home: string;
let server: TestServer | undefined;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-usage-retention-home-")));
  writeFileSync(join(home, "settings.json"), JSON.stringify({ retention: { days: 30 } }));
});
afterEach(() => {
  server?.close();
  rmSync(home, { recursive: true, force: true });
});

const routingFile = (): string => join(home, "usage", "routing.jsonl");
const line = (at: number): string =>
  `${JSON.stringify({ at, kind: "initial", route: "cloud", reasons: [] })}\n`;
const UNREADABLE = "not json\n";

/** A routing log with a line at START, one 20 days later, and an unreadable one; the server starts `days` after START. */
async function startWithLog(days: number): Promise<void> {
  mkdirSync(join(home, "usage"), { recursive: true });
  writeFileSync(routingFile(), line(START) + line(START + 20 * DAY) + UNREADABLE);
  server = await createTestServer(
    [
      fakePipelines().module,
      projectsModule,
      vcsGitModule,
      vcsFolderModule,
      workspacesModule,
      agentsModule,
      fakeAttention,
      createUsageModule(),
    ],
    { home, startAt: START + days * DAY + SLACK },
  );
}

const outcomeIds = (): string[] =>
  (server as TestServer).store
    .all<{ run_id: string }>("SELECT run_id FROM usage_outcomes ORDER BY run_id")
    .map((row) => row.run_id);

/** Two ended runs, at START and 20 days later, stored by a first server; a second one starts `days` after START. */
async function startWithOutcomes(days: number): Promise<void> {
  const first = fakePipelines();
  const before = await createTestServer(
    [
      first.module,
      projectsModule,
      vcsGitModule,
      vcsFolderModule,
      workspacesModule,
      agentsModule,
      fakeAttention,
      createUsageModule(),
    ],
    { home, startAt: START },
  );
  first.end({
    id: "old",
    agentId: "a",
    endedAt: START,
    turns: [{ kind: "review", verdict: "approve" }],
  });
  first.end({ id: "new", agentId: "a", endedAt: START + 20 * DAY });
  before.close();
  const second = fakePipelines();
  server = await createTestServer(
    [
      second.module,
      projectsModule,
      vcsGitModule,
      vcsFolderModule,
      workspacesModule,
      agentsModule,
      fakeAttention,
      createUsageModule(),
    ],
    { home, startAt: START + days * DAY + SLACK },
  );
}

describe("usage retention", () => {
  it("deletes routing lines older than the limit and keeps newer and unreadable ones", async () => {
    await startWithLog(31);
    expect(readFileSync(routingFile(), "utf8")).toBe(line(START + 20 * DAY) + UNREADABLE);
  });

  it("keeps every routing line inside the limit", async () => {
    await startWithLog(29);
    expect(readFileSync(routingFile(), "utf8")).toBe(
      line(START) + line(START + 20 * DAY) + UNREADABLE,
    );
  });

  it("deletes outcome rows older than the limit and keeps newer ones", async () => {
    await startWithOutcomes(31);
    expect(outcomeIds()).toEqual(["new"]);
  });

  it("keeps every outcome row inside the limit", async () => {
    await startWithOutcomes(29);
    expect(outcomeIds()).toEqual(["new", "old"]);
  });
});

/** A server on this home, with the usage module and the retention listeners of the real modules. */
async function startServer(at: number): Promise<TestServer> {
  return createTestServer(
    [
      fakePipelines().module,
      projectsModule,
      vcsGitModule,
      vcsFolderModule,
      workspacesModule,
      agentsModule,
      fakeAttention,
      createUsageModule(),
    ],
    { home, startAt: at },
  );
}

const post = async <T>(server: TestServer, path: string, body: unknown): Promise<T> =>
  (await (await server.request("POST", path, body)).json()) as T;

/** A chat with a session file whose one reply cost 0.02, and a model-call row of it that has no cost. */
async function chatWithUnpricedRow(server: TestServer, at: number): Promise<string> {
  const folder = join(home, "project");
  mkdirSync(folder);
  const { project } = await post<{ project: { id: string } }>(server, "/api/projects", {
    path: folder,
  });
  const { workspace } = await post<{ workspace: { id: string } }>(server, "/api/workspaces", {
    projectId: project.id,
    name: "W",
    isolation: "in-place",
  });
  const { agent } = await post<{ agent: { id: string } }>(server, "/api/agents", {
    workspaceId: workspace.id,
  });
  const dir = join(home, "sessions", workspace.id);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "a.jsonl");
  const entry = (message: unknown, wroteAt: number): string =>
    JSON.stringify({ type: "message", timestamp: new Date(wroteAt).toISOString(), message });
  writeFileSync(
    path,
    `${[
      JSON.stringify({
        type: "session",
        id: "s",
        timestamp: new Date(at - 60_000).toISOString(),
        cwd: folder,
      }),
      entry(
        {
          role: "assistant",
          provider: "anthropic",
          model: "sonnet",
          timestamp: at,
          stopReason: "stop",
          durationMs: 1000,
          content: [{ type: "text", text: "ok" }],
          usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 2, cost: { total: 0.02 } },
        },
        at + 1000,
      ),
    ].join("\n")}\n`,
  );
  server.store.run(
    `INSERT INTO usage_model_calls (id, agent_id, workspace_id, session_file, provider, model, started_at,
      ended_at, duration_ms, input, cache_read, cache_write, output, reasoning, stop_reason, local)
     VALUES ('c1', ?, ?, ?, 'anthropic', 'sonnet', ?, ?, 1000, 10, 100, 2, 5, 0, 'stop', 0)`,
    agent.id,
    workspace.id,
    path,
    at,
    at + 1000,
  );
  server.store.run(
    "UPDATE agents_agents SET closed = 1, closed_at = ?, session_file = ? WHERE id = ?",
    at - 40 * DAY,
    path,
    agent.id,
  );
  return path;
}

const costs = (): (number | null)[] =>
  (server as TestServer).store
    .all<{ cost: number | null }>("SELECT cost FROM usage_model_calls ORDER BY started_at")
    .map((row) => row.cost);

describe("model call cost and retention", () => {
  it("prices a chat's rows before retention deletes its session file", async () => {
    const T = START + 60_000;
    const first = await startServer(START);
    const path = await chatWithUnpricedRow(first, T);
    // The mark of a server that finished the first backfill: its pass fills costs and adds no row.
    first.store.run("UPDATE usage_state SET key = 'model-calls-backfill'");
    first.close();

    // The chat closed 40 days ago, so this start's sweep forgets it: the price has to come off the file first.
    server = await startServer(START + DAY);
    expect(existsSync(path)).toBe(false);
    expect(costs()).toEqual([0.02]);
  });
});
