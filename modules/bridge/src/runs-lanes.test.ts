import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COORDINATOR_TOOLS } from "@pi-spore/mod-runs/server";
import type { BridgeCaller, JobView } from "@pi-spore/module-api";
import { SqliteStore } from "@pi-spore/server-core";
import { createTestServer, TEST_TOKEN, type TestServer } from "@pi-spore/server-core/testing";
import type { Lane, PipelineRun, Run } from "@pi-spore/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentApi,
  artifacts,
  createRun,
  deliveredWith,
  gateConfig,
  getRun,
  git,
  IMPLEMENT,
  LINT_PIPELINE,
  laneChanges,
  laneJob,
  laneOf,
  laneWithWorker,
  laneWorker,
  launchOf,
  newWorkerChat,
  openApprovals,
  passLane,
  project,
  runs,
  scratch,
  servers,
  setUp,
  start,
  startLane,
  tearDown,
  untilDelivered,
  workspaceOf,
} from "./runs-testing.js";
import { asAgent, chat, json, until } from "./testing.js";

beforeEach(setUp);
afterEach(tearDown);

/**
 * The workspace labels the agents module published last on `agents:working`, which the workspace list row shows
 * while a pipeline run works in that workspace.
 */
const workspaceLabels = (server: TestServer): Record<string, string> =>
  (server.events.eventsOf("agents:working") as { workspaces?: Record<string, string> }[]).at(-1)
    ?.workspaces ?? {};

it("preserves lane evidence and launch notices when upgrading either runs schema", async () => {
  const migrate = vi.spyOn(SqliteStore.prototype, "migrate");
  await start();
  const migrations = migrate.mock.calls.find(([id]) => id === "runs")?.[1];
  migrate.mockRestore();
  if (!migrations) throw new Error("Missing runs migrations");

  for (const task of [false, true]) {
    const home = join(scratch, task ? "task" : "launch");
    const seed = await createTestServer([], { home });
    seed.store.migrate("runs", [
      ...migrations.slice(0, 12),
      task
        ? `ALTER TABLE runs_lanes ADD COLUMN task_plan TEXT;
           ALTER TABLE runs_lanes ADD COLUMN task_merge TEXT;`
        : "ALTER TABLE runs_lanes ADD COLUMN launch_notice TEXT",
    ]);
    seed.store.run(`INSERT INTO runs_lanes
      (id, run_id, name, wave, depends_on, brief, pipeline, state, created_at,
       ${task ? "task_plan, task_merge" : "launch_notice"})
      VALUES ('lane', 'run', 'Map', 1, '[]', 'brief', 'p', 'merged', 1,
       ${task ? "'plan', 'commit'" : "'notice'"})`);
    const applied = seed.store.migrationAppliedAt("runs", 13);
    seed.close();

    const { store } = await start({ home });
    expect(store.migrationAppliedAt("runs", 13)).toBe(applied);
    expect(store.migrationAppliedAt("runs", 14)).toBeDefined();
    expect(
      store.get("SELECT task_plan, task_merge, launch_notice FROM runs_lanes WHERE id = 'lane'"),
    ).toEqual({
      task_plan: task ? "plan" : null,
      task_merge: task ? "commit" : null,
      launch_notice: task ? null : "notice",
    });
  }
});

describe("creating a run", () => {
  it("makes run/<slug>-<short> at the base, a run workspace on it, and a coordinator chat", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "create");
    const before = git(folder, "rev-parse", "main");

    const { run } = await createRun(server, projectId, "Big Feature");

    expect(run.line).toMatch(/^run\/big-feature-[0-9a-z]{6}$/);
    expect(run).toMatchObject({ base: "main", gates: ["check", "test"], lanes: [] });
    expect(git(folder, "rev-parse", run.line)).toBe(before);
    expect(git(folder, "rev-parse", "main")).toBe(before);
    expect(await workspaceOf(server, run.workspaceId)).toMatchObject({
      isolation: "existing",
      line: run.line,
      base: "main",
    });
    const { agent } = await json<{ agent: { kind: string; workspaceId: string } }>(
      await server.request("GET", `/api/agents/${run.coordinatorAgentId}`),
    );
    expect(agent).toMatchObject({ kind: "worker", workspaceId: run.workspaceId });
    const listed = await json<{ runs: Run[] }>(
      await server.request("GET", `/api/runs?projectId=${projectId}`),
    );
    expect(listed.runs.map((entry) => entry.id)).toEqual([run.id]);
  });

  it("gives its settings override to the run workspace and every lane workspace", async () => {
    const server = await start();
    const { projectId } = await project(server, "override");
    const created = await json<{ run: Run }>(
      await server.request("POST", "/api/runs", {
        projectId,
        name: "Over",
        settings: { worktree: { branch_prefix: "lane" } },
      }),
      201,
    );
    const run = created.run;
    const coordinator: BridgeCaller = {
      agentId: run.coordinatorAgentId,
      workspaceId: run.workspaceId,
    };
    const prefixOf = async (workspaceId: string) =>
      (
        await json<{ settings: { key: string; value: unknown; source: string }[] }>(
          await server.request("GET", `/api/workspaces/${workspaceId}/settings`),
          200,
        )
      ).settings.find((entry) => entry.key === "worktree.branch_prefix");

    expect(await prefixOf(run.workspaceId)).toMatchObject({ value: "lane", source: "run" });
    const lane = await startLane(run, coordinator, "feature");
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const started = await laneOf(server, run.id, lane.id);
    expect((await workspaceOf(server, started.workspaceId as string)).line).toMatch(/^lane\//);
    expect(await prefixOf(started.workspaceId as string)).toMatchObject({
      value: "lane",
      source: "run",
    });
  });

  it("answers 422 bad_override for a bad settings override and makes no run", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "bad-override");

    const response = await server.request("POST", "/api/runs", {
      projectId,
      name: "Bad",
      settings: { retention: { days: 1 } },
    });

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "bad_override" } });
    const listed = await json<{ runs: Run[] }>(
      await server.request("GET", `/api/runs?projectId=${projectId}`),
    );
    expect(listed.runs).toEqual([]);
    expect(git(folder, "branch", "--list", "run/*")).toBe("");
  });

  it("answers 422 not_supported for a project without a provider that integrates", async () => {
    const server = await start();
    const folder = join(scratch, "plain");
    mkdirSync(folder);
    const { project: plain } = await json<{ project: { id: string } }>(
      await server.request("POST", "/api/projects", { path: folder }),
      201,
    );

    const response = await server.request("POST", "/api/runs", { projectId: plain.id, name: "x" });

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "not_supported" } });
  });
});

describe("launch context", () => {
  it("launches the coordinator read-only and a lane's stage agent as a lane", async () => {
    const server = await start();
    const { projectId } = await project(server, "context");
    const { run, coordinator } = await createRun(server, projectId, "ctx");
    await json(
      await server.request("POST", `/api/agents/${run.coordinatorAgentId}/prompt`, {
        message: "hello",
      }),
    );
    await until(() => launchOf(run.coordinatorAgentId) !== undefined);

    const lane = await startLane(run, coordinator, "one");
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const worker = await laneWorker(server, await laneOf(server, run.id, lane.id));
    await until(() => launchOf(worker.agentId) !== undefined);

    const coordinatorLaunch = launchOf(run.coordinatorAgentId);
    const { argv, env } = coordinatorLaunch as NonNullable<typeof coordinatorLaunch>;
    expect(env).toMatchObject({ PI_SPORE_RUN_ID: run.id, PI_SPORE_RUN_ROLE: "coordinator" });
    expect(argv[argv.indexOf("--tools") + 1]).toBe(COORDINATOR_TOOLS.join(","));
    expect(COORDINATOR_TOOLS).toEqual(
      expect.arrayContaining(["kanban_list_cards", "kanban_read_card", "kanban_add_card"]),
    );
    expect(COORDINATOR_TOOLS).not.toContain("kanban_update_card");
    expect(COORDINATOR_TOOLS).not.toContain("kanban_start_card");
    // A coordinator starts read-only helpers; the raw `subagent` tool could start a worker.
    expect(COORDINATOR_TOOLS).toContain("start_helper");
    expect(COORDINATOR_TOOLS).not.toContain("subagent");
    expect(launchOf(worker.agentId)?.env).toMatchObject({
      PI_SPORE_RUN_ID: run.id,
      PI_SPORE_RUN_ROLE: "lane",
    });
    expect(launchOf(worker.agentId)?.argv).not.toContain("--tools");
  });
});

describe("coordinator role", () => {
  const withSettings = (overrides: Record<string, unknown>) => {
    const agentDir = join(scratch, "pi-agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ subagents: { agentOverrides: overrides } }),
    );
    return agentDir;
  };
  /** The value after each model flag in an agent's first launch. */
  const modelFlags = async (server: TestServer, agentId: string) => {
    await json(await server.request("POST", `/api/agents/${agentId}/prompt`, { message: "hi" }));
    await until(() => launchOf(agentId) !== undefined);
    const argv = launchOf(agentId)?.argv ?? [];
    const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
    return { provider: flag("--provider"), model: flag("--model"), thinking: flag("--thinking") };
  };

  it("starts the coordinator on the model set with PUT /api/agents/role-models/coordinator", async () => {
    const server = await start({
      agentDir: withSettings({ orchestrator: { model: "fake/weak" } }),
    });
    await json(
      await server.request("PUT", "/api/agents/role-models/coordinator", { model: "fake/strong" }),
    );
    const { projectId } = await project(server, "put");
    const { run } = await createRun(server, projectId, "put");

    expect(await modelFlags(server, run.coordinatorAgentId)).toMatchObject({
      provider: "fake",
      model: "strong",
    });
  });

  it("gives the coordinator its own model and thinking, and a lane's worker chat the orchestrator's", async () => {
    const server = await start({
      agentDir: withSettings({
        orchestrator: { model: "fake/weak", thinking: "low" },
        coordinator: { model: "fake/strong", thinking: "high" },
      }),
    });
    const { projectId } = await project(server, "own");
    const { run, coordinator } = await createRun(server, projectId, "own");
    const [shown] = (await server.events.snapshot(`agent:${run.coordinatorAgentId}`)) as {
      model?: unknown;
      thinkingLevel?: string;
    }[];
    expect(shown).toMatchObject({
      model: { provider: "fake", id: "strong" },
      thinkingLevel: "high",
    });
    expect(await modelFlags(server, run.coordinatorAgentId)).toEqual({
      provider: "fake",
      model: "strong",
      thinking: "high",
    });

    const lane = await startLane(run, coordinator, "one");
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const { workspaceId } = await laneOf(server, run.id, lane.id);
    const { agent } = await json<{ agent: { id: string } }>(
      await server.request("POST", "/api/agents", { workspaceId }),
      201,
    );
    expect(await modelFlags(server, agent.id)).toEqual({
      provider: "fake",
      model: "weak",
      thinking: "low",
    });
  });

  it("starts the coordinator on the orchestrator model and thinking when it has no entry", async () => {
    const server = await start({
      agentDir: withSettings({ orchestrator: { model: "fake/one", thinking: "medium" } }),
    });
    const { projectId } = await project(server, "fallback");
    const { run } = await createRun(server, projectId, "fallback");

    expect(await modelFlags(server, run.coordinatorAgentId)).toEqual({
      provider: "fake",
      model: "one",
      thinking: "medium",
    });
  });
});

describe("a lane", () => {
  it("starts at once in wave 1 from the run line, passes, and tells the coordinator where its diff is", async () => {
    const server = await start();
    const { projectId } = await project(server, "lane");
    const { run, coordinator } = await createRun(server, projectId, "lane");

    const lane = await startLane(run, coordinator, "feature");
    expect(lane.state).toBe("waiting");
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const started = await laneOf(server, run.id, lane.id);
    const workspace = await workspaceOf(server, started.workspaceId as string);
    expect(workspace.base).toBe(run.line);
    writeFileSync(join(workspace.path, "feature.txt"), "lane change\n");
    git(workspace.path, "add", ".");
    git(workspace.path, "commit", "-q", "-m", "lane work");
    await passLane(server, run.id, lane.id);

    const diffPath = `runs/${run.id}/lanes/${lane.id}.diff`;
    await until(async () =>
      (await chat(server, run.coordinatorAgentId)).some((message) => message.includes(diffPath)),
    );
    const message = (await chat(server, run.coordinatorAgentId)).find((entry) =>
      entry.includes(diffPath),
    );
    expect(message).toContain(`"feature" (${lane.id}) passed`);
    expect(message).toContain("merge_lane");
    expect(message).toContain("revise_lane");
    const diff = await artifacts.read({ scope: "workspace", id: run.workspaceId }, diffPath);
    expect(diff.bytes.toString("utf8")).toContain("+lane change");
    expect(runs.laneOf(started.workspaceId as string)).toEqual({ runId: run.id, laneId: lane.id });
    expect(runs.runOf(run.workspaceId)?.id).toBe(run.id);
  });

  it("names the lane's pipeline run after the lane", async () => {
    const server = await start();
    const { projectId } = await project(server, "lanename");
    const { run, coordinator } = await createRun(server, projectId, "lanename");

    const lane = await startLane(run, coordinator, "feature");
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const started = await laneOf(server, run.id, lane.id);
    await laneWorker(server, started);

    const { runs: pipelineRuns } = await json<{ runs: PipelineRun[] }>(
      await server.request("GET", `/api/pipelines/workspaces/${started.workspaceId}/runs`),
    );
    expect(pipelineRuns.map((entry) => entry.name)).toEqual(["feature"]);
  });

  it("labels the lane's workspace as working while its run works", async () => {
    const server = await start();
    const { projectId } = await project(server, "lanelabel");
    const { run, coordinator } = await createRun(server, projectId, "lanelabel");
    const { lane } = await laneWithWorker(server, run, coordinator);
    const workingFor = async (agentId: string) =>
      (
        await json<{ agent: { workingFor?: string } }>(
          await server.request("GET", `/api/agents/${agentId}`),
        )
      ).agent.workingFor;
    await until(async () => (await workingFor(run.coordinatorAgentId)) === "Pipeline: implement");

    // A lane's workspace has no worker chat of its own, so its row reads the workspace label.
    expect(workspaceLabels(server)[lane.workspaceId as string]).toBe("Pipeline: implement");
    // The coordinator keeps its chat label, unchanged by the workspace label.
    expect(await workingFor(run.coordinatorAgentId)).toBe("Pipeline: implement");
  });

  it("sends the coordinator no pipelines end message for its lane's run", async () => {
    const server = await start();
    const { projectId } = await project(server, "laneend");
    const { run, coordinator } = await createRun(server, projectId, "laneend");

    const lane = await startLane(run, coordinator, "feature");
    await passLane(server, run.id, lane.id);
    await untilDelivered(server, run.coordinatorAgentId, `"feature" (${lane.id}) passed`);

    const messages = await chat(server, run.coordinatorAgentId);
    expect(messages.filter((message) => message.includes("ended passed"))).toEqual([]);
  });

  it("does not report a lane as passed while its pipeline run is paused", async () => {
    const server = await start();
    const { projectId } = await project(server, "lanepause");
    const { run, coordinator } = await createRun(server, projectId, "lanepause");
    const started = await startLane(run, coordinator, "feature");
    await until(async () => (await laneOf(server, run.id, started.id)).state === "running");
    const lane = await laneOf(server, run.id, started.id);
    const { agentId, turnId } = await laneWorker(server, lane);
    const { runs: pipelineRuns } = await json<{ runs: PipelineRun[] }>(
      await server.request("GET", `/api/pipelines/workspaces/${lane.workspaceId}/runs`),
    );
    const pipelineRunId = (pipelineRuns[0] as PipelineRun).id;
    const stageJob = () =>
      server.services.jobs
        .list({ kind: "pipelines.stage", key: lane.workspaceId as string })
        .at(-1) as JobView;
    await json(await server.request("POST", `/api/pipelines/runs/${pipelineRunId}/pause`));
    const before = stageJob().updatedAt;

    await json(
      await asAgent(server, agentId, lane.workspaceId as string)("POST", "reports", {
        turn: turnId,
        summary: "Done",
      }),
    );
    await until(() => stageJob().state === "waiting" && stageJob().updatedAt > before);

    expect((await laneOf(server, run.id, lane.id)).state).toBe("running");
    const messages = await chat(server, run.coordinatorAgentId);
    expect(messages.filter((message) => message.includes("its pipeline"))).toEqual([]);

    await json(await server.request("POST", `/api/pipelines/runs/${pipelineRunId}/resume`));
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "passed");
  });

  function rollBackNotice() {
    const deliver = agentApi.deliver;
    vi.spyOn(agentApi, "deliver").mockImplementationOnce((...args) => {
      deliver(...args);
      throw new Error("rollback");
    });
  }

  it.each(["handover", "retry"])(
    "recovers a rolled-back launch notice on %s without restarting",
    async (trigger) => {
      const server = await start();
      const { projectId } = await project(server, "recovery");
      const { run, coordinator } = await createRun(server, projectId, "recovery");
      rollBackNotice();
      const { id } = await startLane(run, coordinator, "feature", { pipeline: "later" });
      const job = () => laneJob(server, id);
      await until(() => job().state === "waiting");
      const deliveries = (key: string) =>
        server.services.jobs.list({ kind: "agents.delivery", key });
      expect(deliveries(coordinator.agentId)).toHaveLength(0);
      let target = coordinator.agentId;
      if (trigger === "handover") {
        target = await newWorkerChat(server, run.workspaceId);
        expect(deliveries(target)).toHaveLength(2);
        expect(job()).toMatchObject({ state: "waiting", attempts: 1 });
      }
      writeFileSync(
        join(server.paths.root, "pipelines", "later.toml"),
        IMPLEMENT.replace('id = "p"', 'id = "later"'),
      );
      await json(await server.request("POST", `/api/jobs/${job().id}/retry`));
      expect(deliveries(target)).toHaveLength(trigger === "handover" ? 2 : 1);
      expect(await deliveredWith(server, target, "Launch blocked")).toContain(id);
      await until(async () => (await laneOf(server, run.id, id)).state === "running");
    },
  );

  it("reconciles an unnotified blocked revision once across restarts without launching it", async () => {
    const home = join(scratch, "home");
    let server = await start({ home });
    const restart = async (firstId: number) => {
      const entry = servers.pop();
      server.services.jobs.stop();
      await entry?.agents.manager().stopAll();
      server.close();
      server = await start({ home, firstId });
    };
    const { projectId } = await project(server, "revision");
    const { run, coordinator } = await createRun(server, projectId, "revision");
    const lane = await startLane(run, coordinator, "feature");
    await passLane(server, run.id, lane.id);
    await untilDelivered(server, coordinator.agentId, "passed its pipeline");
    const deliveries = () =>
      server.services.jobs.list({ kind: "agents.delivery", key: coordinator.agentId });
    const before = deliveries().length;
    await runs.reviseLane(coordinator, { laneId: lane.id, brief: lane.brief });
    vi.spyOn(artifacts, "read").mockRejectedValueOnce(new Error("private diagnostic"));
    rollBackNotice();
    const job = () => server.services.jobs.list({ kind: "runs.lane", key: lane.id }).at(-1);
    await until(() => job()?.error === "private diagnostic");
    expect(deliveries()).toHaveLength(before);
    await restart(1000);
    expect(job()).toMatchObject({ state: "waiting", step: "launch", attempts: 1 });
    const blocked = await laneOf(server, run.id, lane.id);
    expect(blocked.blocked).toContain("Retry");
    expect(blocked.blocked).not.toContain("private diagnostic");
    expect(runs.status(coordinator, run.id).lanes).toEqual([
      {
        id: lane.id,
        name: lane.name,
        state: "starting",
        wave: 1,
        workspace: lane.name,
        blocked: blocked.blocked,
      },
    ]);
    const notice = await deliveredWith(server, coordinator.agentId, "Launch blocked");
    expect(notice).toContain(blocked.blocked);
    expect(notice).not.toContain("private diagnostic");
    await restart(2000);
    server.services.jobs.wake("runs.lane", lane.id);
    expect(job()).toMatchObject({ state: "waiting", attempts: 1 });
    expect(deliveries()).toHaveLength(before + 1);
    await json(await server.request("POST", `/api/runs/${run.id}/cancel`));
    expect(job()?.state).toBe("cancelled");
    expect((await laneOf(server, run.id, lane.id)).blocked).toBeUndefined();
  });

  it("tells the coordinator once when the lane's pipeline blocks on a missing gate action, and passes after the fix", async () => {
    const server = await start();
    writeFileSync(
      join(server.paths.root, "pipelines", "gated.toml"),
      `${IMPLEMENT.replace('id = "p"', 'id = "gated"')}\n[[stage]]\nname = "gates"\ngates = ["check", "test"]\n`,
    );
    const { projectId, folder } = await project(server, "blocked-gate", { test: "pass" });
    const { run, coordinator } = await createRun(server, projectId, "blocked-gate");
    const lane = await startLane(run, coordinator, "feature", { pipeline: "gated" });
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const started = await laneOf(server, run.id, lane.id);
    const worker = await laneWorker(server, started);
    await json(
      await asAgent(server, worker.agentId, started.workspaceId as string)("POST", "reports", {
        turn: worker.turnId,
        summary: "Done",
      }),
    );

    const first = await deliveredWith(server, run.coordinatorAgentId, "is blocked at stage");
    expect(first).toContain('"feature"');
    expect(first).toContain(lane.id);
    expect(first).toContain('stage "gates"');
    expect(first).toContain('"check"');
    expect(first).toContain(join(folder, ".pi-spore", "config.toml"));
    expect(first).toContain("/retry");
    const stageJob = () =>
      server.services.jobs.list({
        kind: "pipelines.stage",
        key: started.workspaceId as string,
        states: ["running", "waiting"],
      })[0] as JobView;
    const pipelineRunId = (stageJob().subject as { runId: string }).runId;
    const blockedMessages = async () =>
      (await chat(server, run.coordinatorAgentId)).filter(
        (line) => line.startsWith("user: ") && line.includes("is blocked at stage"),
      );
    expect(await blockedMessages()).toHaveLength(1);

    // The same error again sends nothing.
    const attempts = stageJob().attempts;
    await json(await server.request("POST", `/api/pipelines/runs/${pipelineRunId}/retry`));
    await until(() => stageJob().attempts > attempts && stageJob().state === "waiting");
    expect(await blockedMessages()).toHaveLength(1);

    writeFileSync(
      join(folder, ".pi-spore", "config.toml"),
      gateConfig({ check: "pass", test: "pass" }),
    );
    await json(await server.request("POST", `/api/pipelines/runs/${pipelineRunId}/retry`));
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "passed");
    await untilDelivered(server, run.coordinatorAgentId, `"feature" (${lane.id}) passed`);
    expect(await blockedMessages()).toHaveLength(1);
  });

  it("keeps a wave-2 lane waiting, with no workspace, until the wave-1 lane is merged", async () => {
    const server = await start();
    const { projectId } = await project(server, "waves");
    const { run, coordinator } = await createRun(server, projectId, "waves");
    const first = await startLane(run, coordinator, "first");
    const second = await startLane(run, coordinator, "second", { wave: 2 });
    await until(() => laneJob(server, second.id).state === "waiting");
    expect(await laneOf(server, run.id, second.id)).toMatchObject({ state: "waiting" });

    await passLane(server, run.id, first.id);
    await until(() => laneJob(server, first.id).state === "done");

    const waiting = await laneOf(server, run.id, second.id);
    expect(waiting.state).toBe("waiting");
    expect(waiting.workspaceId).toBeUndefined();
    expect(laneJob(server, second.id).state).toBe("waiting");
  });

  it("refuses a missing brief with 404 and a dependsOn that is not a lane of the run with 400", async () => {
    const server = await start();
    const { projectId } = await project(server, "refuse");
    const { run, coordinator } = await createRun(server, projectId, "refuse");

    await expect(
      runs.startLane(coordinator, { name: "x", brief: "briefs/none.md", wave: 1 }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(startLane(run, coordinator, "y", { dependsOn: ["nope"] })).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      runs.startLane({ agentId: "a", workspaceId: "w" }, { name: "x", brief: "b.md", wave: 1 }),
    ).rejects.toMatchObject({ status: 403, code: "not_coordinator" });
  });
});

describe("the review round limit of a lane", () => {
  it("names the workspace, the lane, and the run in the approval", async () => {
    const server = await start({
      script: {
        worker: [{ summary: "Done" }],
        reviewer: [{ summary: "Still wrong", verdict: "revise", findings: [] }],
      },
    });
    writeFileSync(
      join(server.paths.root, "pipelines", "limit.toml"),
      `${IMPLEMENT.replace('id = "p"', 'id = "limit"')}\n[[stage]]\nname = "review"\nrole = "reviewer"\nrounds = 1\n`,
    );
    const { projectId } = await project(server, "roundlimit");
    const { run, coordinator } = await createRun(server, projectId, "roundlimit");
    const lane = await startLane(run, coordinator, "feature", { pipeline: "limit" });

    await until(async () =>
      (await openApprovals(server)).some((entry) => entry.kind === "pipeline-round-limit"),
    );

    const approval = (await openApprovals(server)).find(
      (entry) => entry.kind === "pipeline-round-limit",
    );
    expect(approval?.title).toBe(
      `Review round limit in workspace "feature", lane "feature" (${lane.id}) of run "roundlimit": stage "review" of pipeline limit`,
    );
  });
});

describe("the lane model approval", () => {
  it("files a lane-model approval for a tier above the worker default; approve starts the lane", async () => {
    const server = await start();
    const { projectId } = await project(server, "approve");
    const { run, coordinator } = await createRun(server, projectId, "approve");

    const weak = await startLane(run, coordinator, "weak", { model: "fake/weak" });
    const strong = await startLane(run, coordinator, "strong", { model: "fake/strong" });

    expect(weak.state).toBe("waiting");
    expect(strong.state).toBe("approval");
    const [approval] = await openApprovals(server);
    expect(approval).toMatchObject({
      kind: "lane-model",
      subject: { laneId: strong.id },
      agentId: run.coordinatorAgentId,
    });
    expect(approval?.reason).toContain("R4.8");
    expect(approval?.reason).toContain("fake/strong is tier heavy");
    expect(approval?.reason).toContain("fake/mid is tier medium");
    await until(async () => (await laneOf(server, run.id, weak.id)).state === "running");
    expect((await laneOf(server, run.id, strong.id)).workspaceId).toBeUndefined();

    await json(
      await server.request("POST", `/api/attention/approvals/${approval?.id}/approve`, {}),
    );

    await until(async () => (await laneOf(server, run.id, strong.id)).state === "running");
  });

  it("refuses a lane model Pi cannot run, and names the model Pi has with that id", async () => {
    const server = await start();
    const { projectId } = await project(server, "unknown");
    const { run, coordinator } = await createRun(server, projectId, "unknown");

    await expect(
      startLane(run, coordinator, "other", { model: "other/one" }),
    ).rejects.toMatchObject({
      status: 400,
      code: "unknown_model",
      message: expect.stringMatching(/other\/one[\s\S]*fake\/one/),
    });
    await expect(
      startLane(run, coordinator, "none", { model: "other/none" }),
    ).rejects.toMatchObject({
      status: 400,
      code: "unknown_model",
      message: expect.stringContaining("other/none"),
    });

    expect((await getRun(server, run.id)).lanes).toEqual([]);
    expect((await startLane(run, coordinator, "listed", { model: "fake/one" })).state).toBe(
      "waiting",
    );
  });

  it("makes a declined lane declined, and a lane of a later wave no longer waits for it", async () => {
    const server = await start();
    const { projectId } = await project(server, "decline");
    const { run, coordinator } = await createRun(server, projectId, "decline");
    const strong = await startLane(run, coordinator, "strong", { model: "fake/strong" });
    const next = await startLane(run, coordinator, "next", { wave: 2 });
    await until(() => laneJob(server, next.id).state === "waiting");
    const [approval] = await openApprovals(server);

    await json(
      await server.request("POST", `/api/attention/approvals/${approval?.id}/decline`, {}),
    );

    expect((await laneOf(server, run.id, strong.id)).state).toBe("declined");
    await until(async () => (await laneOf(server, run.id, next.id)).state === "running");
  });
});

describe("decline_lane", () => {
  const GREEN = { check: "pass", test: "pass" };
  /** The `lint` gate fails, so a lane on the `lint` pipeline ends `failed`. */
  const RED_LINT = { ...GREEN, lint: "fail" };

  /** A lane on a pipeline with a red gate, reported by its worker, so it is `failed`. */
  async function failedLane(
    server: TestServer,
    run: Run,
    coordinator: BridgeCaller,
    name: string,
  ): Promise<Lane> {
    writeFileSync(join(server.paths.root, "pipelines", "lint.toml"), LINT_PIPELINE);
    const lane = await startLane(run, coordinator, name, { pipeline: "lint" });
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const running = await laneOf(server, run.id, lane.id);
    const worker = await laneWorker(server, running);
    await json(
      await asAgent(server, worker.agentId, running.workspaceId as string)("POST", "reports", {
        turn: worker.turnId,
        summary: "Done",
      }),
    );
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "failed");
    return running;
  }

  /** A run with one merged lane and one failed lane, so only a decline can finish it. */
  async function mergedAndFailed(name: string) {
    const server = await start();
    const { projectId } = await project(server, name, RED_LINT);
    const { run, coordinator } = await createRun(server, projectId, name);
    const kept = await startLane(run, coordinator, "kept");
    await laneChanges(server, run, kept.id, "feature.txt", "x\n");
    // The failed lane exists before the merge, so the merge does not ask for the run's PR.
    const dropped = await failedLane(server, run, coordinator, "dropped");
    await runs.mergeLane(coordinator, { laneId: kept.id });
    await until(async () => (await laneOf(server, run.id, kept.id)).state === "merged");
    return { server, run, coordinator, dropped };
  }

  it("opens the way to the run PR when a failed lane is declined, and names it on the approval", async () => {
    const { server, coordinator, dropped } = await mergedAndFailed("decline-pr");

    await expect(runs.requestPr(coordinator, { title: "Ship it", body: "" })).rejects.toThrow(
      expect.objectContaining({
        status: 409,
        code: "run_not_finished",
        message: expect.stringContaining(`"dropped" (${dropped.id}) is failed`),
      }),
    );

    const declined = runs.declineLane(coordinator, {
      laneId: dropped.id,
      reason: "redone in the kept lane",
    });

    expect(declined).toMatchObject({
      id: dropped.id,
      state: "declined",
      message: "redone in the kept lane",
    });
    const filed = await runs.requestPr(coordinator, { title: "Ship it", body: "" });
    const [approval] = await openApprovals(server);
    expect(approval?.id).toBe(filed.id);
    expect(approval?.reason).toContain('Declined lane "dropped": redone in the kept lane.');
  });

  it("refuses a lane that is not waiting, passed, or failed with 409, and a stranger lane with 404", async () => {
    const server = await start();
    const { projectId } = await project(server, "decline-refuse");
    const { run, coordinator } = await createRun(server, projectId, "decline-refuse");
    const lane = await startLane(run, coordinator, "busy");
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const other = await createRun(server, projectId, "other");
    const stranger = await startLane(other.run, other.coordinator, "elsewhere");

    expect(() => runs.declineLane(coordinator, { laneId: lane.id, reason: "no" })).toThrow(
      expect.objectContaining({
        status: 409,
        code: "lane_not_declinable",
        message: expect.stringContaining("is running"),
      }),
    );
    expect(() => runs.declineLane(coordinator, { laneId: stranger.id, reason: "no" })).toThrow(
      expect.objectContaining({
        status: 404,
        code: "lane_not_found",
        message: expect.stringContaining(stranger.id),
      }),
    );
    expect(() => runs.declineLane(coordinator, { laneId: "nope", reason: "no" })).toThrow(
      expect.objectContaining({ status: 404, code: "lane_not_found" }),
    );

    expect(await laneOf(server, run.id, lane.id)).toMatchObject({ state: "running" });
  });

  it("tells the coordinator to call open_run_pr when a decline leaves only merged and declined lanes", async () => {
    const { server, run, coordinator, dropped } = await mergedAndFailed("decline-last");
    const merged = await deliveredWith(server, run.coordinatorAgentId, "is merged into");
    expect(merged).not.toContain("Call open_run_pr");

    runs.declineLane(coordinator, { laneId: dropped.id, reason: "not needed" });

    const delivery = await deliveredWith(server, run.coordinatorAgentId, "Call open_run_pr");
    expect(delivery).toContain("All lanes of the run are merged or declined");
    expect(delivery).not.toContain("The user declined");
  });

  it("declines a lane for the user over HTTP with its reason, and tells the coordinator", async () => {
    const server = await start();
    const { projectId } = await project(server, "decline-route");
    const { run, coordinator } = await createRun(server, projectId, "decline-route");
    const first = await startLane(run, coordinator, "first");
    const later = await startLane(run, coordinator, "later", { wave: 2 });
    await until(() => laneJob(server, later.id).state === "waiting");

    const response = await server.request("POST", `/api/runs/${run.id}/lanes/${later.id}/decline`, {
      reason: "the user replaced it",
    });

    expect(response.status).toBe(200);
    const { lane } = await json<{ lane: Lane }>(response);
    expect(lane).toMatchObject({
      id: later.id,
      state: "declined",
      message: "the user replaced it",
    });
    const delivery = await deliveredWith(server, run.coordinatorAgentId, "The user declined");
    expect(delivery).toContain(`"${later.name}" (${later.id})`);
    expect(delivery).toContain("the user replaced it");

    const broken = await fetch(`${server.url}/api/runs/${run.id}/lanes/${first.id}/decline`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pi-spore-token": TEST_TOKEN },
      body: '{ reason: "unquoted"',
    });
    expect(broken.status).toBe(400);
    expect(((await broken.json()) as { error: { message: string } }).error.message).toContain(
      "not valid JSON",
    );
    expect(await laneOf(server, run.id, first.id)).toMatchObject({ state: "running" });

    // A cancelled run refuses a decline from anyone.
    await json(await server.request("POST", `/api/runs/${run.id}/cancel`));
    const refused = await server.request("POST", `/api/runs/${run.id}/lanes/${first.id}/decline`, {
      reason: "too late",
    });

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "run_cancelled" } });
  });

  it("declines a lane over the bridge route, and refuses a read-only chat", async () => {
    const server = await start();
    const { projectId } = await project(server, "decline-bridge");
    const { run, coordinator } = await createRun(server, projectId, "decline-bridge");
    const lane = await startLane(run, coordinator, "extra");
    await laneChanges(server, run, lane.id, "feature.txt", "x\n");

    const declined = await json<{ lane: Lane }>(
      await asAgent(server, coordinator.agentId, run.workspaceId)("POST", "lanes/decline", {
        laneId: lane.id,
        reason: "not needed after all",
      }),
    );

    expect(declined.lane).toMatchObject({
      id: lane.id,
      state: "declined",
      message: "not needed after all",
    });

    const token = server.agentTokens.issue({
      agentId: coordinator.agentId,
      workspaceId: run.workspaceId,
      readOnly: true,
    });
    const refused = await server.request(
      "POST",
      "/api/bridge/lanes/decline",
      { laneId: lane.id, reason: "once more" },
      { "x-pi-spore-token": "", authorization: `Bearer ${token}` },
    );

    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "read_only_chat" } });
    expect(await laneOf(server, run.id, lane.id)).toMatchObject({ state: "declined" });
  });

  it("starts a wave-2 lane once the failed wave-1 lane it waited on is declined", async () => {
    const server = await start();
    const { projectId } = await project(server, "decline-wave", RED_LINT);
    const { run, coordinator } = await createRun(server, projectId, "decline-wave");
    const dropped = await failedLane(server, run, coordinator, "wave1");
    const next = await startLane(run, coordinator, "wave2", { wave: 2 });
    await until(() => laneJob(server, next.id).state === "waiting");

    runs.declineLane(coordinator, { laneId: dropped.id, reason: "redone by hand" });

    await until(async () => (await laneOf(server, run.id, next.id)).state === "running");
    // A coordinator's own decline with lanes still open sends it nothing.
    const said = await chat(server, run.coordinatorAgentId);
    expect(said.filter((message) => message.includes("Call open_run_pr"))).toEqual([]);
    expect(said.filter((message) => message.includes("The user declined"))).toEqual([]);
  });

  it("cancels a waiting lane's job, so a declined lane never gets a workspace", async () => {
    const server = await start();
    const { projectId } = await project(server, "decline-waiting", GREEN);
    const { run, coordinator } = await createRun(server, projectId, "decline-waiting");
    const first = await startLane(run, coordinator, "first");
    const later = await startLane(run, coordinator, "later", { wave: 2 });
    await until(() => laneJob(server, later.id).state === "waiting");

    const declined = runs.declineLane(coordinator, { laneId: later.id, reason: "not needed" });

    expect(declined.state).toBe("declined");
    expect(laneJob(server, later.id).state).toBe("cancelled");
    // The merged wave-1 lane wakes waiting lanes; a cancelled job stays down.
    await laneChanges(server, run, first.id, "feature.txt", "x\n");
    await runs.mergeLane(coordinator, { laneId: first.id });
    await until(async () => (await laneOf(server, run.id, first.id)).state === "merged");

    const settled = await laneOf(server, run.id, later.id);
    expect(settled.state).toBe("declined");
    expect(settled.workspaceId).toBeUndefined();
    expect(laneJob(server, later.id).state).toBe("cancelled");
  });

  it("refuses a user decline of a lane that a cancel never saw", async () => {
    const server = await start();
    const { projectId } = await project(server, "decline-after-cancel");
    const { run, coordinator } = await createRun(server, projectId, "decline-after-cancel");
    await startLane(run, coordinator, "first");
    const later = await startLane(run, coordinator, "later", { wave: 2 });
    await until(() => laneJob(server, later.id).state === "waiting");
    // `startLane` checks the run before it reads the brief, so a start still in flight when the user cancels
    // lands a lane that the cancel never saw: `waiting`, in a cancelled run. The cancel knows only
    // the lanes it read, so the row is put back by hand rather than raced.
    await json(await server.request("POST", `/api/runs/${run.id}/cancel`));
    server.store.run(
      "UPDATE runs_lanes SET state = 'waiting', message = NULL WHERE id = ?",
      later.id,
    );

    const response = await server.request("POST", `/api/runs/${run.id}/lanes/${later.id}/decline`, {
      reason: "dropped",
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "run_cancelled" } });
    const kept = await laneOf(server, run.id, later.id);
    expect(kept.state).toBe("waiting");
    expect(kept.message).toBeUndefined();
    // A cancelled run's coordinator is told nothing: its pending deliveries went with the cancel.
    expect(
      server.store.all(
        "SELECT 1 FROM agents_deliveries WHERE agent_id = ? AND message LIKE ?",
        run.coordinatorAgentId,
        "%declined lane%",
      ),
    ).toEqual([]);
  });

  it("refuses a revise whose brief was read before the lane was declined, and keeps it declined", async () => {
    const server = await start();
    const { projectId } = await project(server, "decline-revise");
    const { run, coordinator } = await createRun(server, projectId, "decline-revise");
    const lane = await startLane(run, coordinator, "twice");
    await laneChanges(server, run, lane.id, "feature.txt", "x\n");
    await artifacts.write({ scope: "workspace", id: run.workspaceId }, "briefs/fix.md", "Fix it");

    // A revise reads the brief first, so a decline can land in that read. The decline is the
    // later word on the lane, and the revise must lose.
    const revising = runs.reviseLane(coordinator, { laneId: lane.id, brief: "briefs/fix.md" });
    const declined = runs.declineLane(coordinator, {
      laneId: lane.id,
      reason: "dropped instead",
    });

    expect(declined.state).toBe("declined");
    await expect(revising).rejects.toMatchObject({
      status: 409,
      code: "lane_not_revisable",
      message: expect.stringContaining("is declined"),
    });
    expect(await laneOf(server, run.id, lane.id)).toMatchObject({
      brief: `briefs/${lane.name}.md`,
      state: "declined",
      message: "dropped instead",
    });
    // No new lane job: the revise never took the lane.
    expect(server.services.jobs.list({ kind: "runs.lane", key: lane.id })).toHaveLength(1);
  });

  it("wakes a retried build that yields to the lane it waits for", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "decline-retry-wake");
    const { run, coordinator } = await createRun(server, projectId, "decline-retry-wake");
    writeFileSync(join(folder, ".pi-spore", "config.toml"), "[actions\n");
    const later = await startLane(run, coordinator, "later", { wave: 2 });
    await until(() => {
      const job = laneJob(server, later.id);
      return job.state === "waiting" && job.error !== null;
    });
    writeFileSync(join(folder, ".pi-spore", "config.toml"), "");
    // A wave-1 lane appears after the build failed, so the retry now yields to it.
    const first = await startLane(run, coordinator, "first", { wave: 1 });
    await until(async () => (await laneOf(server, run.id, first.id)).state === "running");

    server.services.jobs.retry(laneJob(server, later.id).id);

    // The build yielded: the job is parked again, with its error cleared.
    await until(() => {
      const job = laneJob(server, later.id);
      return job.state === "waiting" && job.error === null;
    });

    // The wave-1 lane's work is then dropped, and that wake must reach the build that yielded.
    await laneChanges(server, run, first.id, "feature.txt", "x\n");
    runs.declineLane(coordinator, { laneId: first.id, reason: "not needed" });

    await until(async () => (await laneOf(server, run.id, later.id)).state === "running");
    expect((await laneOf(server, run.id, later.id)).workspaceId).toBeDefined();
  });

  it("refuses a decline while the lane's workspace build is under way, and builds it once the cause is fixed", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "decline-building");
    const { run, coordinator } = await createRun(server, projectId, "decline-building");
    // A lane's `ready` step builds its workspace, which needs the project config. Break it, so the build
    // stops with the lane taken for building: the state a decline must not accept, since a decline that
    // landed during a build would leave a workspace on a lane that has none.
    writeFileSync(join(folder, ".pi-spore", "config.toml"), "[actions\n");

    const lane = await startLane(run, coordinator, "builder");

    await until(() => {
      const job = laneJob(server, lane.id);
      return job.state === "waiting" && job.error !== null && job.step === "ready";
    });

    expect(() => runs.declineLane(coordinator, { laneId: lane.id, reason: "give up" })).toThrow(
      expect.objectContaining({
        status: 409,
        code: "lane_not_declinable",
        message: expect.stringContaining("is starting"),
      }),
    );
    const stuck = await laneOf(server, run.id, lane.id);
    expect(stuck.state).toBe("starting");
    expect(stuck.workspaceId).toBeUndefined();

    // The lane is not wedged: fix the cause, retry the job, and the build finishes.
    writeFileSync(join(folder, ".pi-spore", "config.toml"), "");
    server.services.jobs.retry(laneJob(server, lane.id).id);

    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    expect((await laneOf(server, run.id, lane.id)).workspaceId).toBeDefined();
  });
});
