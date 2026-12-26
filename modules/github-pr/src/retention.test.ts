import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { actionsModule } from "@pi-spore/mod-actions/server";
import { createAgentsModule } from "@pi-spore/mod-agents/server";
import { artifactsModule } from "@pi-spore/mod-artifacts/server";
import { attentionModule } from "@pi-spore/mod-attention/server";
import { bridgeModule } from "@pi-spore/mod-bridge/server";
import { kanbanModule } from "@pi-spore/mod-kanban/server";
import { memoryModule } from "@pi-spore/mod-memory/server";
import { pipelinesModule } from "@pi-spore/mod-pipelines/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { runsModule } from "@pi-spore/mod-runs/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import type { ServerModule } from "@pi-spore/module-api";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGithubPrModule } from "./server.js";
import { inspectionPackets } from "./task-proposals.js";

const FAKE_PI = fileURLToPath(new URL("../../agents/test-fixtures/fake-pi.mjs", import.meta.url));

const DAY = 86_400_000;
const START = 1_700_000_000_000;
// The test clock ticks once per call, so a restart time is a little past a whole number of days.
const SLACK = 10_000;

let home: string;
let scratch: string;
let servers: TestServer[];
let agentModules: ReturnType<typeof createAgentsModule>[];

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-github-pr-retention-home-")));
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-github-pr-retention-repos-")));
  servers = [];
  agentModules = [];
  writeFileSync(join(home, "settings.json"), JSON.stringify({ retention: { days: 30 } }));
});
afterEach(async () => {
  for (const server of servers) server.services.jobs.stop();
  for (const agents of agentModules) await agents.manager().stopAll();
  for (const server of servers) server.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

async function start(
  startAt: number,
  firstId = 0,
  extra: ServerModule[] = [],
): Promise<TestServer> {
  const agents = createAgentsModule({
    pi: { command: process.execPath, args: [FAKE_PI] },
    resourceArgs: async () => ["--no-extensions"],
    roleDefaults: async () => ({}),
    baseEnv: { PATH: process.env.PATH },
  });
  agentModules.push(agents);
  const server = await createTestServer(
    [
      projectsModule,
      vcsGitModule,
      vcsFolderModule,
      workspacesModule,
      agents,
      attentionModule,
      actionsModule,
      artifactsModule,
      pipelinesModule,
      runsModule,
      memoryModule,
      bridgeModule,
      kanbanModule,
      createGithubPrModule({ gh: { command: process.execPath, args: ["unused"] } }),
      ...extra,
    ],
    { home, startAt, firstId },
  );
  servers.push(server);
  return server;
}

const stop = async (): Promise<void> => {
  servers.at(-1)?.services.jobs.stop();
  await agentModules.pop()?.manager().stopAll();
  servers.pop()?.close();
};

async function ok<T>(response: Response, status = 200): Promise<T> {
  const body = (await response.json()) as T;
  if (response.status !== status)
    throw new Error(`Expected ${status}, got ${response.status}: ${JSON.stringify(body)}`);
  return body;
}

async function makeWorkspace(server: TestServer, name: string) {
  const folder = join(scratch, name);
  mkdirSync(folder);
  const { project } = await ok<{ project: { id: string } }>(
    await server.request("POST", "/api/projects", { path: folder }),
    201,
  );
  const { workspace } = await ok<{ workspace: { id: string } }>(
    await server.request("POST", "/api/workspaces", {
      projectId: project.id,
      name,
      isolation: "in-place",
    }),
    201,
  );
  return { workspaceId: workspace.id, projectId: project.id };
}

const archive = async (server: TestServer, id: string) =>
  ok(await server.request("POST", `/api/workspaces/${id}/archive`, {}));

const TABLES = [
  "github_pr_prs",
  "github_pr_sent",
  "github_pr_tries",
  "github_pr_proposals",
  "github_pr_task_sends",
];

const rows = (server: TestServer, workspaceId: string): number[] =>
  TABLES.map(
    (table) =>
      server.store.all(`SELECT 1 FROM ${table} WHERE workspace_id = ?`, workspaceId).length,
  );

const liveWatchJobs = (server: TestServer): number =>
  server.store.all(
    "SELECT 1 FROM core_jobs WHERE kind = 'github-pr.watch' AND state NOT IN ('done', 'cancelled')",
  ).length;

/** An archived workspace with a watched PR, a sent item, and a try, then a restart `days` later. */
async function archivedThenRestarted(days: number) {
  const first = await start(START);
  const { workspaceId } = await makeWorkspace(first, "pr");
  first.store.run(
    `INSERT INTO github_pr_proposals (approval_id, workspace_id, requester_id, planner_id, version, state, at)
     VALUES ('approval', ?, 'requester', 'planner', 'version', 'manual', ?)`,
    workspaceId,
    START,
  );
  first.store.run(
    `INSERT INTO github_pr_task_sends(approval_id, workspace_id, repository, line, version, decision, phase, at, detail)
    VALUES ('approval', ?, 'example/repo', 'work', 'version', 'open', 'opened', ?, '')`,
    workspaceId,
    START,
  );
  first.store.run(
    `INSERT INTO github_pr_prs (workspace_id, number, url, view, watch_state, tries, interval_ms, created_at)
     VALUES (?, 1, 'https://example.invalid/pr/1', '{}', 'watching', 0, 60000, ?)`,
    workspaceId,
    START,
  );
  first.store.run(
    "INSERT INTO github_pr_sent (workspace_id, item) VALUES (?, 'comment-1')",
    workspaceId,
  );
  first.store.run(
    "INSERT INTO github_pr_tries (id, workspace_id, at, head_id, summary) VALUES ('try-1', ?, ?, 'abc', 'fixed')",
    workspaceId,
    START,
  );
  await archive(first, workspaceId);
  await stop();
  return { server: await start(START + days * DAY + SLACK, 1000), workspaceId };
}

it("recovers both task proposals when cancelling failed planner deliveries during restart", async () => {
  const first = await start(START);
  const worker = async (workspaceId: string) => {
    const { agent } = await ok<{ agent: { id: string } }>(
      await first.request("POST", "/api/agents", { workspaceId }),
      201,
    );
    return agent.id;
  };
  const tasks = [];
  for (const name of ["first", "second"]) {
    const { workspaceId, projectId } = await makeWorkspace(first, name);
    const { workspace } = await ok<{ workspace: { id: string } }>(
      await first.request("POST", "/api/workspaces/planner", { projectId }),
    );
    tasks.push({
      workspaceId,
      requester: await worker(workspaceId),
      planner: await worker(workspace.id),
    });
  }
  first.services.jobs.stop();
  for (const { workspaceId, requester, planner } of tasks) {
    first.store.run(
      `INSERT INTO agents_deliveries (id, agent_id, message, state, error, created_at)
       VALUES (?, ?, 'Inspect proposal', 'pending', 'Failed delivery', ?)`,
      planner,
      planner,
      START,
    );
    first.store.run(
      `INSERT INTO github_pr_proposals (approval_id, workspace_id, requester_id, planner_id, version, delivery_id, state, at)
       VALUES (?, ?, ?, ?, 'version', ?, 'pending', ?)`,
      workspaceId,
      workspaceId,
      requester,
      planner,
      planner,
      START,
    );
  }
  await stop();
  const restarted = await start(START + DAY, 1000);
  expect(restarted.store.all("SELECT state FROM github_pr_proposals")).toEqual([
    { state: "manual" },
    { state: "manual" },
  ]);
});

describe("github-pr retention", () => {
  it("drops populated inspection packets for deleted workspaces and planner chats", async () => {
    const first = await start(START);
    const { workspaceId } = await makeWorkspace(first, "old");
    const planner = await makeWorkspace(first, "planner");
    const { agent } = await ok<{ agent: { id: string } }>(
      await first.request("POST", "/api/agents", { workspaceId: planner.workspaceId }),
      201,
    );
    first.store.run(
      "UPDATE agents_agents SET active = 0, closed = 1, closed_at = ? WHERE id = ?",
      START,
      agent.id,
    );
    await archive(first, workspaceId);
    await stop();

    let packets!: ReturnType<typeof inspectionPackets>;
    const read = (version: string, value: string) =>
      packets.read(
        {
          version,
          workspace_id: version === "workspace" ? workspaceId : "active",
          requester_id: "requester",
          planner_id: version === "chat" ? agent.id : "other",
        },
        planner.workspaceId,
        async () => value,
      );
    await start(START + 31 * DAY, 1000, [
      {
        id: "packet-probe",
        requires: ["agents", "workspaces"],
        core: false,
        async setup(host) {
          packets = inspectionPackets(host);
          for (const id of ["workspace", "chat", "unrelated"]) await read(id, "cached");
        },
      },
    ]);
    expect(await read("workspace", "fresh")).toBe("fresh");
    expect(await read("chat", "fresh")).toBe("fresh");
    expect(await read("unrelated", "fresh")).toBe("cached");
  });

  it("deletes the PR records of an archived workspace past the limit", async () => {
    const { server, workspaceId } = await archivedThenRestarted(31);

    expect(rows(server, workspaceId)).toEqual([0, 0, 0, 0, 0]);
    expect(liveWatchJobs(server)).toBe(0);
  });
});
