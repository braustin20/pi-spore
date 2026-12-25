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
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { type AgentEvent, createAgentsModule } from "@pi-spore/mod-agents/server";
import { createGithubPrModule } from "@pi-spore/mod-github-pr/server";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import type {
  Agent,
  Approval,
  Card,
  ChatState,
  HealthResponse,
  Inbox,
  JobList,
  PrStatus,
  Question,
  Workspace,
} from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { serverModules } from "./modules.js";

const FAKE_PI = fileURLToPath(
  new URL("../../../modules/agents/test-fixtures/fake-pi.mjs", import.meta.url),
);
const FAKE_GH = fileURLToPath(
  new URL("../../../modules/github-pr/test-fixtures/fake-gh.mjs", import.meta.url),
);

const SUPERVISION_TABLES = [
  "supervision_plans",
  "supervision_plan_versions",
  "supervision_plan_events",
  "supervision_evidence_receipts",
  "supervision_dispatch_grants",
  "supervision_dispatch_claims",
  "supervision_dispatch_leases",
  "supervision_dispatch_assignments",
  "supervision_dispatch_deliveries",
  "supervision_dispatch_escalations",
  "supervision_dispatch_inquiries",
  "supervision_dispatch_runs",
  "supervision_dispatch_publications",
  "supervision_dispatch_receipts",
] as const;

interface LaunchRecord {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  pid: number;
}

let scratch: string;
let running: { server: TestServer; agents: ReturnType<typeof createAgentsModule> } | undefined;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-supervision-upgrade-")));
  running = undefined;
});

async function stopServer(): Promise<void> {
  if (!running) return;
  const current = running;
  running = undefined;
  current.server.services.jobs.stop();
  await current.agents.manager().stopAll();
  current.server.close();
}

afterEach(async () => {
  await stopServer();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

async function json<T = Record<string, unknown>>(response: Response, status = 200): Promise<T> {
  const body = (await response.json()) as T;
  if (response.status !== status) {
    throw new Error(`Expected ${status}, got ${response.status}: ${JSON.stringify(body)}`);
  }
  return body;
}

async function until(check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function chatMessages(server: TestServer, agentId: string): Promise<string[]> {
  const [snapshot] = (await server.events.snapshot(`agent:${agentId}`)) as AgentEvent[];
  if (snapshot?.type !== "snapshot") throw new Error(`No snapshot for ${agentId}`);
  return (snapshot.chat as ChatState).messages.map((message) =>
    typeof message.content === "string"
      ? `${message.role}: ${message.content}`
      : `${message.role}: ${(message.content as { text?: string }[]).map((block) => block.text).join("")}`,
  );
}

const readLaunches = (logPath: string): LaunchRecord[] =>
  existsSync(logPath)
    ? readFileSync(logPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as LaunchRecord)
    : [];

async function bootServer(
  home: string,
  ghState: string,
  launchLog: string,
  firstId: number,
): Promise<TestServer> {
  const agents = createAgentsModule({
    pi: { command: process.execPath, args: [FAKE_PI] },
    agentDir: join(home, "pi"),
    resourceArgs: async () => ["--no-extensions"],
    baseEnv: { PATH: process.env.PATH, FAKE_PI_RECORD: launchLog },
    idleStopMs: 60_000,
    startTimeoutMs: 5_000,
  });
  const modules = serverModules
    .filter((module) => module.id !== "usage")
    .map((module) => {
      if (module.id === "agents") return agents;
      if (module.id === "github-pr") {
        return createGithubPrModule({
          gh: { command: process.execPath, args: [FAKE_GH, ghState] },
        });
      }
      return module;
    });
  const server = await createTestServer(modules, { home, firstId, listen: true });
  running = { server, agents };
  return server;
}

it("retires legacy supervision state cleanly across repeated restarts while preserving historical tables and ordinary work", {
  timeout: 20_000,
}, async () => {
  const home = join(scratch, "home");
  const ghState = join(scratch, "gh.json");
  const launchLog = join(scratch, "launches.jsonl");
  mkdirSync(join(home, "pi"), { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("PI_CODING_AGENT_DIR", join(home, "pi"));
  const fetchSpy = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchSpy);

  // Prepare a real Git project with a remote origin.
  const repo = join(scratch, "repo");
  const origin = join(scratch, "origin.git");
  git(scratch, "init", "-q", "--bare", origin);
  git(scratch, "init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, "app.txt"), "base\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  writeFileSync(ghState, JSON.stringify({ prs: [], calls: [] }));

  // Boot 0: populate ordinary workbench state through real APIs.
  const seed = await bootServer(home, ghState, launchLog, 1);
  const { project } = await json<{ project: { id: string } }>(
    await seed.request("POST", "/api/projects", { path: repo }),
    201,
  );
  const { workspace: workWs } = await json<{ workspace: Workspace }>(
    await seed.request("POST", "/api/workspaces", {
      projectId: project.id,
      name: "ordinary-feature",
      isolation: "new",
    }),
    201,
  );
  writeFileSync(join(workWs.path, "app.txt"), "changed\n");
  git(workWs.path, "commit", "-qam", "feature commit");
  const workLine = workWs.line as string;
  git(workWs.path, "push", "-q", "origin", workLine);
  const headId = git(workWs.path, "rev-parse", "HEAD");

  const { workspace: ordWs } = await json<{ workspace: Workspace }>(
    await seed.request("POST", "/api/workspaces", {
      projectId: project.id,
      name: "ordinary-watched",
      isolation: "new",
    }),
    201,
  );
  writeFileSync(join(ordWs.path, "app.txt"), "ordinary\n");
  git(ordWs.path, "commit", "-qam", "ordinary commit");
  const ordLine = ordWs.line as string;
  git(ordWs.path, "push", "-q", "origin", ordLine);
  const ordHeadId = git(ordWs.path, "rev-parse", "HEAD");

  const { workspace: plannerWs } = await json<{ workspace: Workspace }>(
    await seed.request("POST", "/api/workspaces/planner", { projectId: project.id }),
  );
  const { agent: planner } = await json<{ agent: Agent }>(
    await seed.request("POST", "/api/agents", { workspaceId: plannerWs.id }),
    201,
  );
  const { agent: worker } = await json<{ agent: Agent }>(
    await seed.request("POST", "/api/agents", { workspaceId: workWs.id }),
    201,
  );
  const { card } = await json<{ card: Card }>(
    await seed.request("POST", "/api/kanban/cards", {
      projectId: project.id,
      title: "Keep ordinary card",
      body: "Still in progress.",
    }),
    201,
  );

  const workerToken = seed.agentTokens.issue({ agentId: worker.id, workspaceId: workWs.id });
  const plannerToken = seed.agentTokens.issue({
    agentId: planner.id,
    workspaceId: plannerWs.id,
    readApi: true,
  });
  const auth = (token: string) => ({
    "x-pi-spore-token": "",
    authorization: `Bearer ${token}`,
  });

  await json(
    await seed.request(
      "POST",
      "/api/bridge/artifacts",
      { scope: "workspace", path: "notes/plan.md", content: "Ordinary artifact" },
      auth(workerToken),
    ),
  );
  const { approval: ordinaryApproval } = await json<{ approval: Approval }>(
    await seed.request(
      "POST",
      `/api/bridge/cards/${card.id}/start`,
      { target: { kind: "new", isolation: "new" }, reason: "Ordinary pending approval" },
      auth(plannerToken),
    ),
    201,
  );
  const { question: ordinaryQuestion } = await json<{ question: Question }>(
    await seed.request(
      "POST",
      "/api/bridge/questions",
      { question: "Should we keep this ordinary question open?" },
      auth(workerToken),
    ),
    201,
  );
  const { question: supOnlyQuestion } = await json<{ question: Question }>(
    await seed.request(
      "POST",
      "/api/bridge/questions",
      { question: "Legacy standalone supervision question" },
      auth(workerToken),
    ),
    201,
  );

  const openPr = {
    number: 42,
    url: "https://github.com/owner/repo/pull/42",
    title: "Formerly supervised PR",
    state: "open",
    draft: false,
    head: workLine,
    base: "main",
    headId,
    mergeable: "mergeable",
    review: "approved",
    checks: [],
  };
  const ordPr = {
    number: 43,
    url: "https://github.com/owner/repo/pull/43",
    title: "Ordinary watched PR",
    state: "open",
    draft: false,
    head: ordLine,
    base: "main",
    headId: ordHeadId,
    mergeable: "mergeable",
    review: "approved",
    checks: [{ name: "ci", state: "pending", conclusion: null, url: null }],
  };
  const farFuture = seed.services.now() + 3_600_000;
  seed.store.run(
    `INSERT INTO github_pr_prs
         (workspace_id, number, url, view, watch_state, tries, interval_ms, created_at, next_poll_at, merge_when_ready)
       VALUES (?, ?, ?, ?, 'watching', 0, 30000, 1000, ?, 1),
              (?, ?, ?, ?, 'watching', 0, 30000, 1000, ?, 1)`,
    workWs.id,
    openPr.number,
    openPr.url,
    JSON.stringify(openPr),
    farFuture,
    ordWs.id,
    ordPr.number,
    ordPr.url,
    JSON.stringify(ordPr),
    farFuture,
  );
  seed.store.run(
    `INSERT INTO core_jobs
         (id, kind, key, subject, state, step, checkpoint, run_at, started_at, attempts, error, created_at, updated_at)
       VALUES
         ('job-sup-pr-watch', 'github-pr.watch', ?, ?, 'waiting', 'poll', NULL, ?, NULL, 0, NULL, 1000, 1000),
         ('job-ord-pr-watch', 'github-pr.watch', ?, ?, 'waiting', 'poll', NULL, ?, NULL, 0, NULL, 1000, 1000)`,
    workWs.id,
    JSON.stringify({ workspaceId: workWs.id }),
    farFuture,
    ordWs.id,
    JSON.stringify({ workspaceId: ordWs.id }),
    farFuture,
  );
  const dbPath = seed.paths.database;
  await stopServer();

  // Inject pre-upgrade supervision tables, legacy schema artifacts, pending jobs, notices, and deliveries.
  const db = new DatabaseSync(dbPath);
  const migrationCount = (module: string) =>
    (
      db.prepare("SELECT COUNT(*) AS count FROM core_migrations WHERE module = ?").get(module) as {
        count: number;
      }
    ).count;
  expect(migrationCount("attention")).toBe(13);
  expect(migrationCount("github-pr")).toBe(18);
  expect(migrationCount("pipelines")).toBe(34);

  db.exec(`
      DELETE FROM core_migrations WHERE module = 'supervision-retired';
      INSERT INTO core_migrations (module, version, applied_at) VALUES
        ('supervision', 1, 100), ('supervision', 2, 100),
        ('supervision-evidence', 1, 100),
        ('supervision-dispatch', 1, 100), ('supervision-dispatch', 14, 100);

      CREATE TABLE supervision_plans (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, state TEXT NOT NULL);
      INSERT INTO supervision_plans VALUES
        ('plan-ended', '${project.id}', 'ended'),
        ('plan-active', '${project.id}', 'active');

      CREATE TABLE supervision_plan_versions (id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, version INTEGER NOT NULL);
      INSERT INTO supervision_plan_versions VALUES ('ver-1', 'plan-ended', 1), ('ver-2', 'plan-active', 1);

      CREATE TABLE supervision_plan_events (id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, kind TEXT NOT NULL);
      INSERT INTO supervision_plan_events VALUES ('evt-1', 'plan-ended', 'ended'), ('evt-2', 'plan-active', 'approved');

      CREATE TABLE supervision_evidence_receipts (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL);
      INSERT INTO supervision_evidence_receipts VALUES ('ev-1', '${workWs.id}');

      CREATE TABLE supervision_dispatch_grants (id TEXT PRIMARY KEY, plan_id TEXT NOT NULL);
      INSERT INTO supervision_dispatch_grants VALUES ('grant-1', 'plan-active');

      CREATE TABLE supervision_dispatch_claims (id TEXT PRIMARY KEY, grant_id TEXT NOT NULL);
      INSERT INTO supervision_dispatch_claims VALUES ('claim-1', 'grant-1');

      CREATE TABLE supervision_dispatch_leases (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL);
      INSERT INTO supervision_dispatch_leases VALUES ('lease-1', '${workWs.id}');

      CREATE TABLE supervision_dispatch_assignments (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, state TEXT NOT NULL);
      INSERT INTO supervision_dispatch_assignments VALUES ('assign-1', '${workWs.id}', 'running');

      CREATE TABLE supervision_dispatch_deliveries (id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL);
      INSERT INTO supervision_dispatch_deliveries VALUES ('sdel-1', 'assign-1');

      CREATE TABLE supervision_dispatch_escalations (id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL);
      INSERT INTO supervision_dispatch_escalations VALUES ('sesc-1', 'assign-1');

      CREATE TABLE supervision_dispatch_inquiries (id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL);
      INSERT INTO supervision_dispatch_inquiries VALUES ('sinq-1', 'assign-1');

      CREATE TABLE supervision_dispatch_runs (id TEXT PRIMARY KEY, runId TEXT NOT NULL);
      INSERT INTO supervision_dispatch_runs VALUES ('srun-1', 'sup-run-1');

      CREATE TABLE supervision_dispatch_publications (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, submitted_at INTEGER);
      INSERT INTO supervision_dispatch_publications VALUES ('spub-1', '${workWs.id}', 0);

      CREATE TABLE supervision_dispatch_receipts (id TEXT PRIMARY KEY, publication_id TEXT NOT NULL);
      INSERT INTO supervision_dispatch_receipts VALUES ('srec-1', 'spub-1');

      CREATE TABLE github_pr_publications (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        phase TEXT NOT NULL,
        submitted_at INTEGER,
        merge_submitted_at INTEGER,
        merge_oid TEXT
      );
      INSERT INTO github_pr_publications VALUES ('pub-1969', '${workWs.id}', 'creating', 0, 1000, NULL);

      CREATE TABLE github_pr_holds (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, evidence TEXT);
      INSERT INTO github_pr_holds VALUES
        ('hold-null', '${workWs.id}', NULL),
        ('hold-json', '${workWs.id}', '{"reason":"conflict"}');

      CREATE TABLE github_pr_calls (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL);
      INSERT INTO github_pr_calls VALUES ('call-1', '${workWs.id}');

      CREATE TABLE attention_supervised_decisions (home_id TEXT PRIMARY KEY, linked INTEGER NOT NULL, affected TEXT);
      INSERT INTO attention_supervised_decisions VALUES
        ('${supOnlyQuestion.id}', 0, '["slice-1"]'),
        ('${ordinaryQuestion.id}', 1, '["slice-1"]');

      CREATE TABLE attention_resolution_reports (id TEXT PRIMARY KEY, home_id TEXT NOT NULL);
      INSERT INTO attention_resolution_reports VALUES ('rep-1', '${supOnlyQuestion.id}');

      CREATE TABLE pipelines_stage_deliveries (id TEXT PRIMARY KEY, run_id TEXT NOT NULL);
      INSERT INTO pipelines_stage_deliveries VALUES ('psd-1', 'sup-run-1');

      ALTER TABLE pipelines_runs ADD COLUMN return_id TEXT;
      ALTER TABLE pipelines_runs ADD COLUMN return_error TEXT;
      ALTER TABLE pipelines_runs ADD COLUMN round_action TEXT;
      ALTER TABLE pipelines_runs ADD COLUMN committed_return_id TEXT;
    `);

  // Held supervised pipeline run with a waiting pipelines.stage job, plus an unrelated ordinary running run.
  db.prepare(
    `INSERT INTO pipelines_runs (
         id, workspace_id, pipeline_id, source, path, hash, stages, brief, asking_agent_id,
         worker_agent_id, state, stage_index, message, tests, created_at, ended_at, paused_at,
         return_id, return_error, round_action
       ) VALUES (
         'sup-run-1', ?, 'light', 'builtin', NULL, 'hash',
         '[{"name":"implement","role":"worker","tier":"route"}]',
         'Legacy supervised slice', ?, NULL, 'running', 0, NULL, '[]', 500, NULL, NULL,
         'ret-1', 'waiting on supervision', 'fix'
       ), (
         'ord-run-1', ?, 'light', 'builtin', NULL, 'hash',
         '[{"name":"implement","role":"worker","tier":"route"}]',
         'Ordinary running slice', ?, NULL, 'running', 0, NULL, '[]', 501, NULL, NULL,
         NULL, NULL, NULL
       )`,
  ).run(workWs.id, worker.id, ordWs.id, worker.id);
  db.prepare(
    `INSERT INTO core_jobs
         (id, kind, key, subject, state, step, checkpoint, run_at, started_at, attempts, error, created_at, updated_at)
       VALUES
         ('job-sup-stage-1', 'pipelines.stage', ?, '{"runId":"sup-run-1","stageIndex":0}', 'waiting', 'advance', NULL, NULL, NULL, 0, NULL, 500, 500)`,
  ).run(workWs.id);

  // Open supervision approvals that must be declined on startup.
  db.prepare(
    `INSERT INTO attention_approvals
         (id, kind, agent_id, workspace_id, title, reason, subject, state, outcome, created_at, decided_at)
       VALUES
         ('app-sup-plan', 'supervision-plan', ?, ?, 'Legacy plan', 'Old', '{}', 'open', NULL, 600, NULL),
         ('app-non-code', 'non-code-result', ?, ?, 'Legacy result', 'Old', '{}', 'open', NULL, 601, NULL)`,
  ).run(planner.id, plannerWs.id, worker.id, workWs.id);

  // Historical supervised project questions (failed + pending) and an active ordinary workspace inquiry.
  const ordinaryInquiryReq = JSON.stringify({ workspaceId: workWs.id, kind: "status" });
  db.prepare(
    `INSERT INTO attention_project_questions
         (id, project_id, workspace_id, agent_id, planner_id, request, ask_key, ask_hash, state,
          delivery_id, failure, updated_at, assignment, inquiry, outbound)
       VALUES
         ('pq-sup-failed', ?, ?, ?, ?, '{}', 'k-sup-f', 'h', 'failed', NULL, 'Old supervision failure', 0, 'assign-1', 1, NULL),
         ('pq-sup-pending', ?, ?, ?, ?, '{}', 'k-sup-p', 'h', 'pending', 'sup-del-1', NULL, 700, 'assign-1', 1, NULL),
         ('pq-ord-inq', ?, ?, ?, ?, ?, 'k-ord-i', 'h', 'pending', 'ord-inq-del-1', NULL, 701, NULL, 1, 'Ordinary inquiry status check')`,
  ).run(
    project.id,
    workWs.id,
    worker.id,
    planner.id,
    project.id,
    workWs.id,
    worker.id,
    planner.id,
    project.id,
    workWs.id,
    worker.id,
    planner.id,
    ordinaryInquiryReq,
  );

  // Removed supervision jobs across waiting, running, and interrupted states.
  db.exec(`
      INSERT INTO core_jobs
        (id, kind, key, subject, state, step, checkpoint, run_at, started_at, attempts, error, created_at, updated_at)
      VALUES
        ('job-sup-reconcile', 'supervision-dispatch.reconcile', 'all', '{}', 'waiting', 'tick', NULL, NULL, NULL, 0, NULL, 800, 800),
        ('job-sup-clarify', 'supervision-dispatch.clarify', 'a1', '{}', 'running', 'send', NULL, NULL, 801, 1, NULL, 801, 801),
        ('job-sup-pr-poll', 'supervision-dispatch.pr-poll', 'p1', '{}', 'interrupted', 'poll', NULL, NULL, 802, 2, 'stopped', 802, 802);
    `);

  // Queued supervision delivery ahead of an active ordinary workspace inquiry on the same worker chat.
  const assignedOptions = JSON.stringify({
    whileBusy: "followUp",
    images: [],
    assigned: true,
  });
  db.prepare(
    `INSERT INTO agents_deliveries
         (id, agent_id, message, state, attempts, error, created_at, delivered_at, job_id, options)
       VALUES
         ('sup-del-1', ?, 'LEGACY SUPERVISION ASSIGNMENT MUST NOT DELIVER', 'pending', 0, NULL, 1, NULL, 'job-sup-del-1', ?),
         ('ord-inq-del-1', ?, 'Ordinary inquiry status check', 'pending', 0, NULL, 2, NULL, 'job-ord-inq-1', ?)`,
  ).run(worker.id, assignedOptions, worker.id, assignedOptions);
  db.prepare(
    `INSERT INTO core_jobs
         (id, kind, key, subject, state, step, checkpoint, run_at, started_at, attempts, error, created_at, updated_at)
       VALUES
         ('job-sup-del-1', 'agents.delivery', ?, '{"deliveryId":"sup-del-1"}', 'waiting', 'send', NULL, NULL, NULL, 0, NULL, 1, 1),
         ('job-ord-inq-1', 'agents.delivery', ?, '{"deliveryId":"ord-inq-del-1"}', 'waiting', 'send', NULL, NULL, NULL, 0, NULL, 2, 2)`,
  ).run(worker.id, worker.id);

  const expectedCounts = Object.fromEntries(
    SUPERVISION_TABLES.map((table) => [
      table,
      (db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count,
    ]),
  );
  db.close();

  // Reset external fakes and record origin branch tip before upgraded boots.
  rmSync(launchLog, { force: true });
  writeFileSync(
    ghState,
    JSON.stringify({
      prs: [
        {
          number: 42,
          url: openPr.url,
          title: openPr.title,
          state: "OPEN",
          isDraft: false,
          headRefName: workLine,
          baseRefName: "main",
          headRefOid: headId,
          reviewDecision: "APPROVED",
          mergeable: "MERGEABLE",
          statusCheckRollup: [],
        },
        {
          number: 43,
          url: ordPr.url,
          title: ordPr.title,
          state: "OPEN",
          isDraft: false,
          headRefName: ordLine,
          baseRefName: "main",
          headRefOid: ordHeadId,
          reviewDecision: "APPROVED",
          mergeable: "MERGEABLE",
          statusCheckRollup: [{ name: "ci", status: "IN_PROGRESS", conclusion: "" }],
        },
      ],
      calls: [],
    }),
  );
  const originTipBefore = git(origin, "rev-parse", workLine);
  fetchSpy.mockClear();

  const verifyUpgraded = async (server: TestServer, rewatchedJobId?: string) => {
    const health = await json<HealthResponse>(await server.request("GET", "/api/health"));
    expect(health.modules.some((id) => id.startsWith("supervision"))).toBe(false);

    const bridgePlanner = server.agentTokens.issue({
      agentId: planner.id,
      workspaceId: plannerWs.id,
      readApi: true,
    });
    const bridgeWorker = server.agentTokens.issue({
      agentId: worker.id,
      workspaceId: workWs.id,
    });
    for (const [method, path, headers] of [
      ["GET", "/api/supervision/plans", undefined],
      ["GET", "/api/supervision-dispatch/status", undefined],
      ["GET", "/api/supervision-evidence/receipts", undefined],
      [
        "POST",
        "/api/bridge/supervision/plans",
        { "x-pi-spore-token": "", authorization: `Bearer ${bridgePlanner}` },
      ],
      [
        "GET",
        "/api/bridge/supervision/coverage",
        { "x-pi-spore-token": "", authorization: `Bearer ${bridgeWorker}` },
      ],
    ] as const) {
      expect((await server.request(method, path, undefined, headers)).status).toBe(404);
    }

    // All 14 historical supervision tables and rows remain untouched.
    for (const table of SUPERVISION_TABLES) {
      const count = (
        server.store.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`) as {
          count: number;
        }
      ).count;
      expect(count).toBe(expectedCounts[table]);
    }

    // Removed supervision jobs are settled, omitted from active views, and rejected on retry.
    expect(
      server.store.all(
        "SELECT id FROM core_jobs WHERE kind GLOB 'supervision*.*' AND state NOT IN ('done', 'cancelled')",
      ),
    ).toEqual([]);
    const jobs = await json<JobList>(await server.request("GET", "/api/jobs"));
    expect(jobs.jobs.some((job) => job.kind.startsWith("supervision"))).toBe(false);
    expect(
      await json(await server.request("POST", "/api/jobs/job-sup-pr-poll/retry"), 409),
    ).toMatchObject({ error: { code: "job_not_retryable" } });

    // Home inbox has no supervision notices, no invalid timestamps, and keeps ordinary open items.
    const inbox = await json<Inbox>(await server.request("GET", "/api/attention/inbox"));
    expect(inbox.interrupted.some((job) => job.kind.startsWith("supervision"))).toBe(false);
    for (const item of inbox.items) {
      expect(item.at).toBeGreaterThan(0);
      expect(item.kind === "notice" ? item.source : item.kind).not.toMatch(/^supervision/);
    }
    expect(inbox.items.some((item) => item.kind === "notice" && item.id === "pq-sup-failed")).toBe(
      false,
    );
    expect(
      inbox.items.some((item) => item.kind === "approval" && item.approval.id === "app-sup-plan"),
    ).toBe(false);
    expect(
      inbox.items.some((item) => item.kind === "approval" && item.approval.id === "app-non-code"),
    ).toBe(false);
    expect(
      inbox.items.some(
        (item) => item.kind === "question" && item.question.id === supOnlyQuestion.id,
      ),
    ).toBe(false);
    expect(
      inbox.items.some(
        (item) => item.kind === "question" && item.question.id === ordinaryQuestion.id,
      ),
    ).toBe(true);
    expect(
      inbox.items.some(
        (item) => item.kind === "approval" && item.approval.id === ordinaryApproval.id,
      ),
    ).toBe(true);

    expect(
      server.store.all<{ id: string; state: string }>(
        "SELECT id, state FROM attention_approvals WHERE id IN ('app-sup-plan', 'app-non-code') ORDER BY id",
      ),
    ).toEqual([
      { id: "app-non-code", state: "declined" },
      { id: "app-sup-plan", state: "declined" },
    ]);
    expect(
      server.store.get<{ state: string }>(
        "SELECT state FROM attention_questions WHERE id = ?",
        supOnlyQuestion.id,
      )?.state,
    ).toBe("closed");

    // Held supervised pipeline run stays paused while unrelated ordinary run stays running.
    const supRun = server.store.get<{
      paused_at: number | null;
      return_id: string | null;
      return_error: string | null;
      round_action: string | null;
    }>(
      "SELECT paused_at, return_id, return_error, round_action FROM pipelines_runs WHERE id = 'sup-run-1'",
    );
    expect(supRun?.paused_at).not.toBeNull();
    expect(supRun?.return_id).toBeNull();
    expect(supRun?.return_error).toBeNull();
    expect(supRun?.round_action).toBeNull();
    const ordRun = server.store.get<{ state: string; paused_at: number | null }>(
      "SELECT state, paused_at FROM pipelines_runs WHERE id = 'ord-run-1'",
    );
    expect(ordRun).toEqual({ state: "running", paused_at: null });
    expect(
      readLaunches(launchLog).filter((entry) => entry.env.PI_SPORE_CHAT_KIND === "stage"),
    ).toHaveLength(0);

    // Legacy supervision delivery is purged; supervised inquiry delivery_id cleared.
    expect(
      server.store.get("SELECT id FROM agents_deliveries WHERE id = 'sup-del-1'"),
    ).toBeUndefined();
    expect(
      server.store.get<{ state: string }>("SELECT state FROM core_jobs WHERE id = 'job-sup-del-1'")
        ?.state,
    ).toBe("cancelled");
    expect(
      server.store.get<{ delivery_id: string | null }>(
        "SELECT delivery_id FROM attention_project_questions WHERE id = 'pq-sup-pending'",
      )?.delivery_id,
    ).toBeNull();

    // Ordinary project, workspace, card, chats, artifact, and PR survive without supervised lock.
    const projects = await json<{ projects: { id: string }[] }>(
      await server.request("GET", "/api/projects"),
    );
    expect(projects.projects.map((p) => p.id)).toContain(project.id);
    await json(await server.request("GET", `/api/workspaces/${workWs.id}`));
    const cards = await json<{ cards: Card[] }>(
      await server.request("GET", `/api/kanban/cards?projectId=${project.id}`),
    );
    expect(cards.cards.map((c) => c.id)).toContain(card.id);
    const artifact = await json<{ content: string }>(
      await server.request(
        "GET",
        `/api/bridge/artifacts/file?scope=workspace&path=notes/plan.md`,
        undefined,
        { "x-pi-spore-token": "", authorization: `Bearer ${bridgeWorker}` },
      ),
    );
    expect(artifact.content).toBe("Ordinary artifact");

    const prStatus = await json<PrStatus>(
      await server.request("GET", `/api/github-pr/workspaces/${workWs.id}`),
    );
    expect(prStatus.pr?.number).toBe(42);
    expect(prStatus.mergeWhenReady).toBe(false);
    expect("supervised" in prStatus).toBe(false);
    expect(
      server.store.get<{ state: string }>(
        "SELECT state FROM core_jobs WHERE id = 'job-sup-pr-watch'",
      )?.state,
    ).toBe("cancelled");
    if (rewatchedJobId) {
      expect(prStatus.watch.state).toBe("watching");
      expect(["waiting", "running"]).toContain(
        server.store.get<{ state: string }>(
          "SELECT state FROM core_jobs WHERE id = ?",
          rewatchedJobId,
        )?.state,
      );
      expect(server.store.all("SELECT id FROM github_pr_publications ORDER BY id")).toEqual([
        { id: "pub-1969" },
      ]);
      expect(server.store.all("SELECT id FROM github_pr_holds ORDER BY id")).toEqual([
        { id: "hold-json" },
        { id: "hold-null" },
      ]);
    } else {
      expect(prStatus.mergeBlocked).toBeUndefined();
      expect(prStatus.watch.state).toBe("off");
    }

    const ordPrStatus = await json<PrStatus>(
      await server.request("GET", `/api/github-pr/workspaces/${ordWs.id}`),
    );
    expect(ordPrStatus.pr?.number).toBe(43);
    expect(ordPrStatus.mergeWhenReady).toBe(true);
    expect(ordPrStatus.watch.state).toBe("watching");
    expect(
      server.store.get<{ state: string }>(
        "SELECT state FROM core_jobs WHERE id = 'job-ord-pr-watch'",
      )?.state,
    ).toBe("running");

    // Zero external writes, merges, pushes, or network fetches across boots.
    const calls = (JSON.parse(readFileSync(ghState, "utf8")) as { calls?: string[][] }).calls ?? [];
    expect(
      calls.filter((call) => call[0] === "pr" && (call[1] === "create" || call[1] === "merge")),
    ).toEqual([]);
    expect(git(origin, "rev-parse", workLine)).toBe(originTipBefore);
    expect(fetchSpy).not.toHaveBeenCalled();
  };

  // Restart 1: verify retirement, ordinary inquiry delivery, and unblocked new prompt.
  const restart1 = await bootServer(home, ghState, launchLog, 1000);
  await until(async () =>
    (await chatMessages(restart1, worker.id)).some((line) =>
      line.includes("Ordinary inquiry status check"),
    ),
  );
  await json(
    await restart1.request("POST", `/api/agents/${worker.id}/prompt`, {
      message: "Fresh prompt after upgrade",
    }),
  );
  await until(async () =>
    (await chatMessages(restart1, worker.id)).some((line) =>
      line.includes("assistant: echo: Fresh prompt after upgrade"),
    ),
  );
  const workerHistory = await chatMessages(restart1, worker.id);
  expect(
    workerHistory.some((line) => line.includes("LEGACY SUPERVISION ASSIGNMENT MUST NOT DELIVER")),
  ).toBe(false);
  await verifyUpgraded(restart1);

  // Enable an ordinary PR watch on the formerly supervised workspace with checks pending.
  const ghJson = JSON.parse(readFileSync(ghState, "utf8")) as {
    prs: { number: number; statusCheckRollup: unknown[] }[];
    calls: string[][];
  };
  for (const pr of ghJson.prs) {
    if (pr.number === 42) {
      pr.statusCheckRollup = [{ name: "ci", status: "IN_PROGRESS", conclusion: "" }];
    }
  }
  writeFileSync(ghState, JSON.stringify(ghJson));
  const rewatched = await json<PrStatus>(
    await restart1.request("POST", `/api/github-pr/workspaces/${workWs.id}/watch`, { on: true }),
  );
  expect(rewatched.watch.state).toBe("watching");
  expect(rewatched.mergeWhenReady).toBe(false);
  const rewatchedJob = restart1.store.get<{ id: string }>(
    `SELECT id FROM core_jobs
     WHERE kind = 'github-pr.watch' AND key = ? AND id != 'job-sup-pr-watch'
       AND state NOT IN ('done', 'cancelled')`,
    workWs.id,
  );
  expect(rewatchedJob).toBeDefined();
  await stopServer();

  // Restart 2: verify the one-time marker leaves the newly enabled watch and historical rows intact.
  const restart2 = await bootServer(home, ghState, launchLog, 2000);
  await verifyUpgraded(restart2, rewatchedJob?.id);
  await stopServer();
});
