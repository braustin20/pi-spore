import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineInterface, type Logger, type ServerModule } from "@pi-spore/module-api";
import { HealthResponse, parse } from "@pi-spore/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentTokenStore } from "./agent-tokens.js";
import { CORE_MIGRATIONS } from "./app.js";
import { exec as realExec } from "./exec.js";
import { ensureHome, resolveHome } from "./home.js";
import { createJobService, realTimer } from "./jobs.js";
import { SocketRouter } from "./sockets.js";
import { setupModules } from "./startup.js";
import { SqliteStore } from "./store.js";
import { createTestServer, MemoryHub, type TestServer } from "./testing.js";

let server: TestServer | undefined;
const homes: string[] = [];
afterEach(() => {
  server?.close();
  server = undefined;
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe("setupModules", () => {
  it("sets modules up in dependency order and passes interfaces between them", async () => {
    const Greeting = defineInterface<() => string>("base", "greeting");
    const calls: string[] = [];
    const base: ServerModule = {
      id: "base",
      requires: [],
      core: true,
      setup(host) {
        calls.push("base");
        host.provide(Greeting, () => "hello");
      },
    };
    const feature: ServerModule = {
      id: "feature",
      requires: ["base"],
      core: false,
      setup(host) {
        calls.push(`feature:${host.use(Greeting)()}`);
      },
    };

    server = await createTestServer([feature, base]);

    expect(calls).toEqual(["base", "feature:hello"]);
    const health = parse(
      HealthResponse,
      await (await server.request("GET", "/api/health")).json(),
      "health",
    );
    expect(health.modules).toEqual(["base", "feature"]);
  });

  it("runs no setup when the registry is invalid", async () => {
    const calls: string[] = [];
    const broken: ServerModule = {
      id: "broken",
      requires: ["missing"],
      core: false,
      setup: () => {
        calls.push("broken");
      },
    };

    await expect(createTestServer([broken])).rejects.toThrow(
      'Module "broken" requires "missing", which is not registered',
    );
    expect(calls).toEqual([]);
  });

  it("mounts each module's routes under /api/<id>/", async () => {
    const echo: ServerModule = {
      id: "echo",
      requires: [],
      core: false,
      setup(host) {
        host.routes.get("/ping", (c) => c.json({ pong: true }));
      },
    };
    server = await createTestServer([echo]);

    const response = await server.request("GET", "/api/echo/ping");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ pong: true });
  });

  it("retires legacy supervision state without dropping historical tables, and is idempotent", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-spore-retire-"));
    homes.push(home);
    const paths = resolveHome({ PI_SPORE_HOME: home });
    ensureHome(paths);
    const seed = new SqliteStore(paths.database);
    seed.migrate("core", CORE_MIGRATIONS);
    seed.migrate("legacy", [
      `CREATE TABLE supervision_versions (id TEXT PRIMARY KEY);
      CREATE TABLE supervision_dispatch_runs (runId TEXT PRIMARY KEY, grantHash TEXT NOT NULL);
      CREATE TABLE agents_deliveries (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, message TEXT NOT NULL,
        state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, error TEXT,
        created_at INTEGER NOT NULL, delivered_at INTEGER, job_id TEXT, options TEXT
      );
      CREATE TABLE attention_project_questions (
        id TEXT PRIMARY KEY, assignment TEXT, inquiry INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL, delivery_id TEXT
      );
      CREATE TABLE attention_approvals (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, state TEXT NOT NULL,
        outcome TEXT, decided_at INTEGER
      );
      CREATE TABLE attention_questions (id TEXT PRIMARY KEY, state TEXT NOT NULL);
      CREATE TABLE attention_supervised_decisions (
        project_id TEXT NOT NULL, version_id TEXT NOT NULL, card_id TEXT NOT NULL,
        issue_id TEXT NOT NULL, home_id TEXT NOT NULL, affected TEXT,
        linked INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE pipelines_runs (
        id TEXT PRIMARY KEY, state TEXT NOT NULL, paused_at INTEGER,
        return_id TEXT, return_error TEXT, round_action TEXT
      );
      CREATE TABLE github_pr_prs (
        workspace_id TEXT PRIMARY KEY, watch_state TEXT NOT NULL,
        merge_when_ready INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE github_pr_publications (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL);
      CREATE TABLE github_pr_holds (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL);`,
    ]);

    const insertJob = (id: string, kind: string, state: string, key: string | null = null) =>
      seed.run(
        `INSERT INTO core_jobs
           (id, kind, key, subject, state, step, run_at, started_at, attempts, created_at, updated_at)
         VALUES (?, ?, ?, '{}', ?, 'step', 999, 100, 0, 1, 1)`,
        id,
        kind,
        key,
        state,
      );
    insertJob("j-sup-run", "supervision.plan", "running");
    insertJob("j-disp-wait", "supervision-dispatch.run", "waiting");
    insertJob("j-ev-int", "supervision-evidence.check", "interrupted");
    insertJob("j-sup-done", "supervision.done", "done");
    insertJob("j-del-sup", "agents.delivery", "waiting");
    insertJob("j-del-inq", "agents.delivery", "waiting");
    insertJob("j-ordinary", "ordinary.work", "waiting");
    insertJob("j-pr-pub", "github-pr.watch", "waiting", "w-pub");
    insertJob("j-pr-hold", "github-pr.watch", "running", "w-hold");
    insertJob("j-pr-pub-done", "github-pr.watch", "done", "w-pub");
    insertJob("j-pr-ordinary", "github-pr.watch", "waiting", "w-ordinary");

    seed.run("INSERT INTO supervision_versions (id) VALUES ('v1')");
    seed.run(
      `INSERT INTO supervision_dispatch_runs (runId, grantHash)
       VALUES ('r-disp', 'g1'), ('r-done', 'g1')`,
    );
    const assignedOpts = JSON.stringify({ whileBusy: "followUp", assigned: true, images: [] });
    const insertDelivery = (
      id: string,
      agentId: string,
      jobId: string | null,
      opts: string | null,
    ) =>
      seed.run(
        `INSERT INTO agents_deliveries (id, agent_id, message, state, created_at, job_id, options)
         VALUES (?, ?, 'm', 'pending', 1, ?, ?)`,
        id,
        agentId,
        jobId,
        opts,
      );
    insertDelivery("d-sup", "a1", "j-del-sup", assignedOpts);
    insertDelivery("d-inq", "a2", "j-del-inq", assignedOpts);
    insertDelivery("d-reg", "a3", null, null);

    seed.run(
      `INSERT INTO attention_project_questions (id, assignment, inquiry, state, delivery_id)
       VALUES ('pq-sup', '{"versionId":"v1"}', 0, 'pending', 'd-sup'),
              ('pq-inq', NULL, 1, 'pending', 'd-inq')`,
    );
    seed.run(
      `INSERT INTO attention_approvals (id, kind, state)
       VALUES ('ap-plan', 'supervision-plan', 'open'),
              ('ap-nc', 'non-code-result', 'open'),
              ('ap-pr', 'workspace-pr', 'open'),
              ('ap-old', 'supervision-plan', 'approved')`,
    );
    seed.run(
      `INSERT INTO attention_questions (id, state)
       VALUES ('q-sup', 'open'), ('q-linked', 'open'), ('q-ordinary', 'open')`,
    );
    seed.run(
      `INSERT INTO attention_supervised_decisions
         (project_id, version_id, card_id, issue_id, home_id, affected, linked)
       VALUES ('p', 'v1', 'c1', 'i1', 'q-sup', '["c1"]', 0),
              ('p', 'v1', 'c2', 'i2', 'q-linked', '["c2"]', 1),
              ('p', 'v1', 'c3', 'i3', 'q-linked', NULL, 0)`,
    );
    seed.run(
      `INSERT INTO pipelines_runs (id, state, paused_at, return_id, return_error, round_action)
       VALUES ('r-disp', 'running', NULL, NULL, NULL, NULL),
              ('r-held', 'waiting_user', 500, 'ret-1', 'waiting', 'fix'),
              ('r-ordinary', 'running', NULL, NULL, NULL, NULL),
              ('r-done', 'passed', NULL, NULL, NULL, NULL)`,
    );
    seed.run(`INSERT INTO github_pr_publications (id, workspace_id) VALUES ('pub-1', 'w-pub')`);
    seed.run(`INSERT INTO github_pr_holds (id, workspace_id) VALUES ('hold-1', 'w-hold')`);
    seed.run(
      `INSERT INTO github_pr_prs (workspace_id, watch_state, merge_when_ready)
       VALUES ('w-pub', 'watching', 1),
              ('w-hold', 'off', 1),
              ('w-ordinary', 'watching', 1)`,
    );
    seed.close();

    const firstLogs: { message: string; fields?: Record<string, unknown> }[] = [];
    const recordLog = (target: typeof firstLogs): Logger => ({
      info: (message, fields) => target.push({ message, ...(fields ? { fields } : {}) }),
      warn: () => {},
      error: () => {},
    });

    server = await createTestServer([], { home, startAt: 2_000, log: recordLog(firstLogs) });
    const { store } = server;

    expect(
      store.all<{ id: string; state: string }>("SELECT id, state FROM core_jobs ORDER BY id"),
    ).toEqual([
      { id: "j-del-inq", state: "waiting" },
      { id: "j-del-sup", state: "cancelled" },
      { id: "j-disp-wait", state: "cancelled" },
      { id: "j-ev-int", state: "cancelled" },
      { id: "j-ordinary", state: "waiting" },
      { id: "j-pr-hold", state: "cancelled" },
      { id: "j-pr-ordinary", state: "waiting" },
      { id: "j-pr-pub", state: "cancelled" },
      { id: "j-pr-pub-done", state: "done" },
      { id: "j-sup-done", state: "done" },
      { id: "j-sup-run", state: "cancelled" },
    ]);
    expect(
      store.all<{ workspace_id: string; watch_state: string; merge_when_ready: number }>(
        "SELECT workspace_id, watch_state, merge_when_ready FROM github_pr_prs ORDER BY workspace_id",
      ),
    ).toEqual([
      { workspace_id: "w-hold", watch_state: "off", merge_when_ready: 0 },
      { workspace_id: "w-ordinary", watch_state: "watching", merge_when_ready: 1 },
      { workspace_id: "w-pub", watch_state: "off", merge_when_ready: 0 },
    ]);
    expect(
      store.all<{ id: string }>("SELECT id FROM agents_deliveries ORDER BY id").map((r) => r.id),
    ).toEqual(["d-inq", "d-reg"]);
    expect(
      store.all<{ id: string; delivery_id: string | null }>(
        "SELECT id, delivery_id FROM attention_project_questions ORDER BY id",
      ),
    ).toEqual([
      { id: "pq-inq", delivery_id: "d-inq" },
      { id: "pq-sup", delivery_id: null },
    ]);
    expect(
      store.all<{ id: string; state: string; outcome: string | null }>(
        "SELECT id, state, outcome FROM attention_approvals ORDER BY id",
      ),
    ).toEqual([
      { id: "ap-nc", state: "declined", outcome: "Supervision was removed from pi-spore." },
      { id: "ap-old", state: "approved", outcome: null },
      { id: "ap-plan", state: "declined", outcome: "Supervision was removed from pi-spore." },
      { id: "ap-pr", state: "open", outcome: null },
    ]);
    expect(
      store.all<{ id: string; state: string }>(
        "SELECT id, state FROM attention_questions ORDER BY id",
      ),
    ).toEqual([
      { id: "q-linked", state: "open" },
      { id: "q-ordinary", state: "open" },
      { id: "q-sup", state: "closed" },
    ]);
    expect(
      store.all(
        `SELECT id, state, paused_at, return_id, return_error, round_action
         FROM pipelines_runs ORDER BY id`,
      ),
    ).toEqual([
      {
        id: "r-disp",
        state: "running",
        paused_at: 2_000,
        return_id: null,
        return_error: null,
        round_action: null,
      },
      {
        id: "r-done",
        state: "passed",
        paused_at: null,
        return_id: null,
        return_error: null,
        round_action: null,
      },
      {
        id: "r-held",
        state: "waiting_user",
        paused_at: 500,
        return_id: null,
        return_error: null,
        round_action: null,
      },
      {
        id: "r-ordinary",
        state: "running",
        paused_at: null,
        return_id: null,
        return_error: null,
        round_action: null,
      },
    ]);
    // Historical tables stay intact.
    expect(store.get("SELECT id FROM supervision_versions WHERE id = 'v1'")).toEqual({ id: "v1" });
    expect(
      store.get(
        "SELECT module, version, applied_at FROM core_migrations WHERE module = 'supervision-retired' AND version = 1",
      ),
    ).toEqual({ module: "supervision-retired", version: 1, applied_at: 2_000 });
    expect(firstLogs).toEqual([
      {
        message: "Retired legacy supervision state",
        fields: {
          jobsCancelled: 3,
          deliveryJobsCancelled: 1,
          deliveriesRemoved: 1,
          assignedQuestionsCleared: 1,
          approvalsDeclined: 2,
          questionsClosed: 1,
          runsPaused: 2,
          prWatchesNeutralized: 2,
          prWatchJobsCancelled: 2,
        },
      },
    ]);

    // A watch re-enabled after retirement survives later boots even while historical rows remain.
    store.run(
      "UPDATE github_pr_prs SET watch_state = 'watching', merge_when_ready = 1 WHERE workspace_id = 'w-pub'",
    );
    store.run(
      `INSERT INTO core_jobs
         (id, kind, key, subject, state, step, run_at, started_at, attempts, created_at, updated_at)
       VALUES ('j-pr-pub-new', 'github-pr.watch', 'w-pub', '{}', 'waiting', 'poll', 999, NULL, 0, 2_500, 2_500)`,
    );

    server.close();
    server = undefined;

    const secondLogs: typeof firstLogs = [];
    server = await createTestServer([], {
      home,
      startAt: 3_000,
      firstId: 1_000,
      log: recordLog(secondLogs),
    });
    expect(secondLogs).toEqual([]);
    expect(
      server.store.get("SELECT id FROM github_pr_publications WHERE workspace_id = 'w-pub'"),
    ).toEqual({ id: "pub-1" });
    expect(
      server.store.get("SELECT id FROM github_pr_holds WHERE workspace_id = 'w-hold'"),
    ).toEqual({ id: "hold-1" });
    expect(
      server.store.get(
        "SELECT watch_state, merge_when_ready FROM github_pr_prs WHERE workspace_id = 'w-pub'",
      ),
    ).toEqual({ watch_state: "watching", merge_when_ready: 1 });
    expect(server.store.get("SELECT state FROM core_jobs WHERE id = 'j-pr-pub-new'")).toEqual({
      state: "waiting",
    });
  });

  it("rolls back supervision retirement atomically and skips job resume on failure", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-spore-retire-atomic-"));
    homes.push(home);
    const paths = resolveHome({ PI_SPORE_HOME: home });
    ensureHome(paths);
    const store = new SqliteStore(paths.database);
    try {
      store.migrate("core", CORE_MIGRATIONS);
      store.migrate("legacy", [
        `CREATE TABLE supervision_dispatch_runs (runId TEXT PRIMARY KEY);
        CREATE TABLE agents_deliveries (
          id TEXT PRIMARY KEY, state TEXT NOT NULL, job_id TEXT, options TEXT
        );
        CREATE TABLE attention_approvals (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL, state TEXT NOT NULL,
          outcome TEXT, decided_at INTEGER
        );
        CREATE TABLE attention_questions (id TEXT PRIMARY KEY, state TEXT NOT NULL);
        CREATE TABLE attention_supervised_decisions (home_id TEXT PRIMARY KEY, linked INTEGER NOT NULL);
        CREATE TABLE pipelines_runs (id TEXT PRIMARY KEY, state TEXT NOT NULL, paused_at INTEGER);
        CREATE TABLE github_pr_prs (
          workspace_id TEXT PRIMARY KEY, watch_state TEXT NOT NULL,
          merge_when_ready INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE github_pr_publications (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL);
        CREATE TRIGGER crash_pipelines BEFORE UPDATE ON pipelines_runs
        BEGIN SELECT RAISE(ABORT, 'simulated crash'); END;`,
      ]);
      store.run(
        `INSERT INTO core_jobs
           (id, kind, key, subject, state, step, run_at, started_at, attempts, created_at, updated_at)
         VALUES ('j-sup', 'supervision.plan', NULL, '{}', 'running', 'step', 100, 10, 0, 1, 1),
                ('j-del', 'agents.delivery', NULL, '{}', 'waiting', 'step', 100, 10, 0, 1, 1),
                ('j-pr', 'github-pr.watch', 'w-pub', '{}', 'waiting', 'step', 100, 10, 0, 1, 1),
                ('j-probe', 'probe.work', NULL, '{}', 'waiting', 'run', 100, NULL, 0, 1, 1)`,
      );
      store.run(
        `INSERT INTO agents_deliveries (id, state, job_id, options)
         VALUES ('d-sup', 'pending', 'j-del', '{"assigned":true}')`,
      );
      store.run(
        `INSERT INTO attention_approvals (id, kind, state) VALUES ('ap-1', 'supervision-plan', 'open')`,
      );
      store.run(`INSERT INTO attention_questions (id, state) VALUES ('q-1', 'open')`);
      store.run(`INSERT INTO attention_supervised_decisions (home_id, linked) VALUES ('q-1', 0)`);
      store.run(`INSERT INTO supervision_dispatch_runs (runId) VALUES ('r-1')`);
      store.run(
        `INSERT INTO pipelines_runs (id, state, paused_at) VALUES ('r-1', 'running', NULL)`,
      );
      store.run(`INSERT INTO github_pr_publications (id, workspace_id) VALUES ('pub-1', 'w-pub')`);
      store.run(
        `INSERT INTO github_pr_prs (workspace_id, watch_state, merge_when_ready)
         VALUES ('w-pub', 'watching', 1)`,
      );

      let probeRuns = 0;
      const probe: ServerModule = {
        id: "probe",
        requires: [],
        core: false,
        setup(host) {
          host.jobs.define("probe.work", [
            {
              name: "run",
              run: async () => {
                probeRuns++;
                return {};
              },
            },
          ]);
        },
      };
      const logs: Record<string, unknown>[] = [];
      const log: Logger = {
        info: (_msg, fields) => {
          if (fields) logs.push(fields);
        },
        warn: () => {},
        error: () => {},
      };
      const makeServices = () => {
        const jobs = createJobService({
          store,
          log,
          now: () => 2_000,
          newId: () => "id",
          timer: realTimer,
        });
        return {
          jobs,
          services: {
            events: new MemoryHub(),
            log,
            store,
            home: paths,
            exec: realExec,
            now: () => 2_000,
            newId: () => "id",
            url: "http://127.0.0.1:7420",
            agentTokens: new AgentTokenStore(),
            sockets: new SocketRouter(log),
            jobs,
          },
        };
      };

      const first = makeServices();
      const resumeSpy = vi.spyOn(first.jobs, "resume");
      await expect(setupModules([probe], [], first.services)).rejects.toThrow("simulated crash");
      expect(resumeSpy).not.toHaveBeenCalled();
      expect(probeRuns).toBe(0);
      expect(
        store.all<{ id: string; state: string }>("SELECT id, state FROM core_jobs ORDER BY id"),
      ).toEqual([
        { id: "j-del", state: "waiting" },
        { id: "j-pr", state: "waiting" },
        { id: "j-probe", state: "waiting" },
        { id: "j-sup", state: "running" },
      ]);
      expect(store.get("SELECT id FROM agents_deliveries WHERE id = 'd-sup'")).toEqual({
        id: "d-sup",
      });
      expect(store.get("SELECT state FROM attention_approvals WHERE id = 'ap-1'")).toEqual({
        state: "open",
      });
      expect(store.get("SELECT state FROM attention_questions WHERE id = 'q-1'")).toEqual({
        state: "open",
      });
      expect(
        store.get(
          "SELECT watch_state, merge_when_ready FROM github_pr_prs WHERE workspace_id = 'w-pub'",
        ),
      ).toEqual({ watch_state: "watching", merge_when_ready: 1 });
      expect(
        store.get(
          "SELECT 1 FROM core_migrations WHERE module = 'supervision-retired' AND version = 1",
        ),
      ).toBeUndefined();
      first.jobs.stop();

      store.run("DROP TRIGGER crash_pipelines");
      const second = makeServices();
      await setupModules([probe], [], second.services);
      await vi.waitFor(() => expect(probeRuns).toBe(1));
      expect(
        store.all<{ id: string; state: string }>("SELECT id, state FROM core_jobs ORDER BY id"),
      ).toEqual([
        { id: "j-del", state: "cancelled" },
        { id: "j-pr", state: "cancelled" },
        { id: "j-probe", state: "done" },
        { id: "j-sup", state: "cancelled" },
      ]);
      expect(store.get("SELECT id FROM agents_deliveries WHERE id = 'd-sup'")).toBeUndefined();
      expect(store.get("SELECT state FROM attention_approvals WHERE id = 'ap-1'")).toEqual({
        state: "declined",
      });
      expect(store.get("SELECT state FROM attention_questions WHERE id = 'q-1'")).toEqual({
        state: "closed",
      });
      expect(
        store.get(
          "SELECT watch_state, merge_when_ready FROM github_pr_prs WHERE workspace_id = 'w-pub'",
        ),
      ).toEqual({ watch_state: "off", merge_when_ready: 0 });
      expect(store.get("SELECT paused_at FROM pipelines_runs WHERE id = 'r-1'")).toEqual({
        paused_at: 2_000,
      });
      expect(
        store.get(
          "SELECT module, version, applied_at FROM core_migrations WHERE module = 'supervision-retired' AND version = 1",
        ),
      ).toEqual({ module: "supervision-retired", version: 1, applied_at: 2_000 });
      expect(logs).toHaveLength(1);
      second.jobs.stop();

      const third = makeServices();
      await setupModules([probe], [], third.services);
      expect(logs).toHaveLength(1);
      third.jobs.stop();
    } finally {
      store.close();
    }
  });
});
