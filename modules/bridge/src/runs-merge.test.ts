import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COORDINATOR_TOOLS } from "@pi-spore/mod-runs/server";
import type { TestServer } from "@pi-spore/server-core/testing";
import type { Lane, PipelineRun, PipelineTurn, Run, RunEvent, RunStatus } from "@pi-spore/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  artifacts,
  counterLines,
  createRun,
  deliveredWith,
  getRun,
  git,
  IMPLEMENT,
  laneChanges,
  laneJob,
  laneOf,
  laneWithWorker,
  laneWorker,
  launchOf,
  newWorkerChat,
  PI_DOWN,
  passLane,
  project,
  runs,
  scratch,
  servers,
  setUp,
  start,
  startLane,
  stopped,
  tearDown,
  untilDelivered,
  workspaceOf,
} from "./runs-testing.js";
import { asAgent, chat, json, until } from "./testing.js";

beforeEach(setUp);
afterEach(tearDown);

describe("merging a lane", () => {
  const GREEN = { check: "pass", test: "pass" };

  it("merges a passed lane into the run line after its gates pass, then starts the next wave from it", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "merge", GREEN);
    const main = git(folder, "rev-parse", "main");
    const { run, coordinator } = await createRun(server, projectId, "merge");
    const first = await startLane(run, coordinator, "first");
    const second = await startLane(run, coordinator, "second", { wave: 2 });
    await laneChanges(server, run, first.id, "feature.txt", "lane change\n");
    const before = git(folder, "rev-parse", run.line);

    const merging = await runs.mergeLane(coordinator, { laneId: first.id });

    expect(merging.state).toBe("merging");
    await until(async () => (await laneOf(server, run.id, first.id)).state === "merged");
    expect(git(folder, "rev-parse", `${run.line}^1`)).toBe(before);
    expect(git(folder, "log", "-1", "--format=%s", run.line)).toBe(
      `Merge lane first (${first.id})`,
    );
    expect(git(folder, "show", `${run.line}:feature.txt`)).toBe("lane change");
    const delivery = await deliveredWith(server, run.coordinatorAgentId, "is merged into");
    expect(delivery).toContain("gates passed");
    expect(delivery).not.toContain("All lanes");
    await until(async () => (await laneOf(server, run.id, second.id)).state === "running");
    const next = await workspaceOf(
      server,
      (await laneOf(server, run.id, second.id)).workspaceId as string,
    );
    expect(readFileSync(join(next.path, "feature.txt"), "utf8")).toBe("lane change\n");
    expect(git(folder, "rev-parse", "main")).toBe(main);
  });

  it("puts a conflicting lane back to passed, names the files, and leaves the run line alone", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "conflict", GREEN);
    const main = git(folder, "rev-parse", "main");
    const { run, coordinator } = await createRun(server, projectId, "conflict");
    const lane = await startLane(run, coordinator, "clash");
    await laneChanges(server, run, lane.id, "a.txt", "lane\n");
    const runWorkspace = await workspaceOf(server, run.workspaceId);
    writeFileSync(join(runWorkspace.path, "a.txt"), "run\n");
    git(runWorkspace.path, "add", ".");
    git(runWorkspace.path, "commit", "-q", "-m", "run change");
    const before = git(folder, "rev-parse", run.line);

    await runs.mergeLane(coordinator, { laneId: lane.id });

    await untilDelivered(server, run.coordinatorAgentId, "conflicts with");
    const delivery = await deliveredWith(server, run.coordinatorAgentId, "conflicts with");
    expect(delivery).toContain("a.txt");
    expect(delivery).toContain("revise_lane");
    expect(delivery).toContain(`merge ${run.line} into its branch`);
    expect(await laneOf(server, run.id, lane.id)).toMatchObject({
      state: "passed",
      message: "merge conflict in a.txt",
    });
    expect(git(folder, "rev-parse", run.line)).toBe(before);
    expect(git(runWorkspace.path, "status", "--porcelain")).toBe("");
    expect(existsSync(join(git(runWorkspace.path, "rev-parse", "--git-dir"), "MERGE_HEAD"))).toBe(
      false,
    );
    expect(git(folder, "rev-parse", "main")).toBe(main);
  });

  it("puts a lane with no commits back to passed, tells the coordinator, and leaves the run line alone", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "empty", GREEN);
    const main = git(folder, "rev-parse", "main");
    const { run, coordinator } = await createRun(server, projectId, "empty");
    const lane = await startLane(run, coordinator, "idle");
    await passLane(server, run.id, lane.id);
    const laneWorkspace = await workspaceOf(
      server,
      (await laneOf(server, run.id, lane.id)).workspaceId as string,
    );
    writeFileSync(join(laneWorkspace.path, "left.txt"), "never committed\n");
    const before = git(folder, "rev-parse", run.line);

    await runs.mergeLane(coordinator, { laneId: lane.id });

    const delivery = await deliveredWith(server, run.coordinatorAgentId, "adds no commits");
    expect(delivery).toContain(`Lane "idle" (${lane.id}) adds no commits to ${run.line}`);
    expect(delivery).toContain("revise_lane");
    expect(await laneOf(server, run.id, lane.id)).toMatchObject({
      state: "passed",
      message: "empty lane: its branch adds no commits",
    });
    expect(git(folder, "rev-parse", run.line)).toBe(before);
    expect(() => git(folder, "show", `${run.line}:left.txt`)).toThrow();
    expect(git(folder, "rev-parse", "main")).toBe(main);
  });

  it("still ends merged when a restart finds the merge commit already made", async () => {
    const home = join(scratch, "home");
    const first = await start({ home });
    const { projectId, folder } = await project(first, "committed", {
      check: "hang-first",
      test: "pass",
    });
    const { run, coordinator } = await createRun(first, projectId, "committed");
    const lane = await startLane(run, coordinator, "work");
    await laneChanges(first, run, lane.id, "feature.txt", "lane change\n");
    await runs.mergeLane(coordinator, { laneId: lane.id });
    // The first gate hangs with the merge in the run worktree. The commit lands, and then the server stops.
    await until(() => existsSync(join(scratch, "counter.txt")));
    const runWorkspace = await workspaceOf(first, run.workspaceId);
    git(runWorkspace.path, "commit", "-q", "--no-edit");
    const entry = servers.pop();
    entry?.server.services.jobs.stop();
    // End the hung gate process, so none outlives the first server. A real restart marks the cut-off run
    // interrupted, so the test sets that by hand once the process is gone.
    const { runs: gateRuns } = await json<{ runs: { id: string; status: string }[] }>(
      await first.request("GET", `/api/actions/workspaces/${run.workspaceId}/runs`),
    );
    const hung = gateRuns[0] as { id: string };
    await json(await first.request("POST", `/api/actions/runs/${hung.id}/cancel`));
    await until(async () => {
      const { runs: ended } = await json<{ runs: { id: string; status: string }[] }>(
        await first.request("GET", `/api/actions/workspaces/${run.workspaceId}/runs`),
      );
      return ended.find((found) => found.id === hung.id)?.status === "cancelled";
    });
    first.store.run("UPDATE actions_runs SET status = 'interrupted' WHERE id = ?", hung.id);
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const restarted = await start({ home, firstId: 1_000 });

    await until(async () => (await laneOf(restarted, run.id, lane.id)).state === "merged");
    expect(git(folder, "show", `${run.line}:feature.txt`)).toBe("lane change");
    expect(
      (await chat(restarted, run.coordinatorAgentId)).some((message) =>
        message.includes("adds no commits"),
      ),
    ).toBe(false);
  });

  it("aborts the merge when a gate fails on the merged tree, and tells the coordinator the diff and the log", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "red", { check: "pass", test: "fail" });
    const main = git(folder, "rev-parse", "main");
    const { run, coordinator } = await createRun(server, projectId, "red");
    const lane = await startLane(run, coordinator, "bad");
    await laneChanges(server, run, lane.id, "feature.txt", "broken\n");
    const before = git(folder, "rev-parse", run.line);

    await runs.mergeLane(coordinator, { laneId: lane.id });

    await untilDelivered(server, run.coordinatorAgentId, "gate test failed");
    const diffPath = `runs/${run.id}/lanes/${lane.id}-gates.diff`;
    const delivery = await deliveredWith(server, run.coordinatorAgentId, "gate test failed");
    expect(delivery).toContain(diffPath);
    expect(delivery).toContain("gate output: boom");
    expect(delivery).toContain("revise_lane");
    expect(await laneOf(server, run.id, lane.id)).toMatchObject({
      state: "passed",
      message: "gate test failed",
    });
    const diff = await artifacts.read({ scope: "workspace", id: run.workspaceId }, diffPath);
    expect(diff.bytes.toString("utf8")).toContain("+broken");
    const runWorkspace = await workspaceOf(server, run.workspaceId);
    expect(git(folder, "rev-parse", run.line)).toBe(before);
    expect(git(runWorkspace.path, "status", "--porcelain")).toBe("");
    expect(existsSync(join(runWorkspace.path, "feature.txt"))).toBe(false);
    expect(git(folder, "rev-parse", "main")).toBe(main);
  });

  it("runs setup before the gates when the merge changes a dependency file", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "merge-setup", {
      setup: "pass",
      check: "pass",
      test: "pass",
    });
    const { run, coordinator } = await createRun(server, projectId, "merge-setup");
    const lane = await startLane(run, coordinator, "deps");
    await laneChanges(server, run, lane.id, "package-lock.json", '{"lockfileVersion": 3}\n');
    // The worktrees ran `setup` when they were made: count only the runs this merge adds.
    const before = counterLines().length;

    await runs.mergeLane(coordinator, { laneId: lane.id });

    await until(async () => (await laneOf(server, run.id, lane.id)).state === "merged");
    expect(counterLines().slice(before)).toEqual(["setup", "check", "test"]);
    expect(git(folder, "show", `${run.line}:package-lock.json`)).toBe('{"lockfileVersion": 3}');
  });

  it.each([
    {
      when: "the merge changes no dependency file",
      gates: { setup: "pass", check: "pass", test: "pass" },
      file: "feature.txt",
      content: "lane change\n",
    },
    {
      when: "the project has no setup action",
      gates: GREEN,
      file: "package.json",
      content: '{"name": "app"}\n',
    },
  ])("runs no setup when $when", async (testCase) => {
    const server = await start();
    const { projectId } = await project(server, "no-setup", testCase.gates);
    const { run, coordinator } = await createRun(server, projectId, "no-setup");
    const lane = await startLane(run, coordinator, "deps");
    await laneChanges(server, run, lane.id, testCase.file, testCase.content);
    const before = counterLines().length;

    await runs.mergeLane(coordinator, { laneId: lane.id });

    // Neither row needs setup: no dependency file changed, or there is no setup action a merge could start.
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "merged");
    expect(counterLines().slice(before)).toEqual(["check", "test"]);
  });

  it("ends the merge like a red gate when setup fails on the merged tree", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "merge-setup-red", {
      setup: "fail",
      check: "pass",
      test: "pass",
    });
    const main = git(folder, "rev-parse", "main");
    const { run, coordinator } = await createRun(server, projectId, "merge-setup-red");
    const lane = await startLane(run, coordinator, "nested-deps");
    await laneChanges(server, run, lane.id, "packages/x/package.json", '{"name": "x"}\n');
    const before = git(folder, "rev-parse", run.line);
    const counterBefore = counterLines().length;

    await runs.mergeLane(coordinator, { laneId: lane.id });

    await untilDelivered(server, run.coordinatorAgentId, "gate setup failed");
    const delivery = await deliveredWith(server, run.coordinatorAgentId, "gate setup failed");
    expect(delivery).toContain("gate output: boom");
    expect(await laneOf(server, run.id, lane.id)).toMatchObject({
      state: "passed",
      message: "gate setup failed",
    });
    expect(counterLines().slice(counterBefore)).toEqual(["setup"]);
    expect(git(folder, "rev-parse", run.line)).toBe(before);
    const runWorkspace = await workspaceOf(server, run.workspaceId);
    expect(git(runWorkspace.path, "status", "--porcelain")).toBe("");
    expect(git(folder, "rev-parse", "main")).toBe(main);
  });

  it("runs setup when the merge renames a dependency file away", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "merge-setup-rename", {
      setup: "pass",
      check: "pass",
      test: "pass",
    });
    writeFileSync(join(folder, "package.json"), '{"name": "app"}\n');
    git(folder, "add", "package.json");
    git(folder, "commit", "-q", "-m", "add package.json");
    const { run, coordinator } = await createRun(server, projectId, "merge-setup-rename");
    const lane = await startLane(run, coordinator, "rename");
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const laneWorkspace = await workspaceOf(
      server,
      (await laneOf(server, run.id, lane.id)).workspaceId as string,
    );
    // Only the file's old name shows a dependency file here: the merge renames it to `deps.json`.
    git(laneWorkspace.path, "mv", "package.json", "deps.json");
    git(laneWorkspace.path, "commit", "-q", "-m", "rename package.json");
    await passLane(server, run.id, lane.id);
    const before = counterLines().length;

    await runs.mergeLane(coordinator, { laneId: lane.id });

    await until(async () => (await laneOf(server, run.id, lane.id)).state === "merged");
    expect(counterLines().slice(before)).toEqual(["setup", "check", "test"]);
    expect(git(folder, "show", `${run.line}:deps.json`)).toBe('{"name": "app"}');
    expect(() => git(folder, "show", `${run.line}:package.json`)).toThrow();
  });

  it("keeps setup's place in the gates when a restart cuts a gate off", async () => {
    const home = join(scratch, "home");
    const first = await start({ home });
    const { projectId, folder } = await project(first, "merge-setup-restart", {
      setup: "pass",
      check: "hang-first",
      test: "pass",
    });
    const { run, coordinator } = await createRun(first, projectId, "merge-setup-restart");
    const lane = await startLane(run, coordinator, "deps");
    await laneChanges(first, run, lane.id, "package-lock.json", '{"lockfileVersion": 3}\n');
    const before = counterLines().length;

    await runs.mergeLane(coordinator, { laneId: lane.id });

    // setup passed and the next gate hangs with the merge in the run worktree. Then the server stops.
    await until(() => counterLines().length >= before + 2);
    const entry = servers.pop();
    entry?.server.services.jobs.stop();
    // End the hung gate process, so none outlives the first server. A real restart marks the cut-off run
    // interrupted, so the test sets that by hand once the process is gone.
    const { runs: gateRuns } = await json<{
      runs: { id: string; action: string; status: string }[];
    }>(await first.request("GET", `/api/actions/workspaces/${run.workspaceId}/runs`));
    const hung = gateRuns.find((found) => found.action === "check") as { id: string };
    await json(await first.request("POST", `/api/actions/runs/${hung.id}/cancel`));
    await until(async () => {
      const { runs: ended } = await json<{ runs: { id: string; status: string }[] }>(
        await first.request("GET", `/api/actions/workspaces/${run.workspaceId}/runs`),
      );
      return ended.find((found) => found.id === hung.id)?.status === "cancelled";
    });
    first.store.run("UPDATE actions_runs SET status = 'interrupted' WHERE id = ?", hung.id);
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const restarted = await start({ home, firstId: 1_000 });

    // The resumed gate takes the interrupted run back, retries it, and goes on to the last gate: never setup again.
    await until(async () => (await laneOf(restarted, run.id, lane.id)).state === "merged");
    expect(counterLines().slice(before)).toEqual(["setup", "check", "check", "test"]);
    expect(git(folder, "show", `${run.line}:package-lock.json`)).toBe('{"lockfileVersion": 3}');
  });

  it("tells the coordinator to call open_run_pr when the last lane is merged", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "last", GREEN);
    const main = git(folder, "rev-parse", "main");
    const { run, coordinator } = await createRun(server, projectId, "last");
    const lane = await startLane(run, coordinator, "only");
    await laneChanges(server, run, lane.id, "feature.txt", "x\n");

    await runs.mergeLane(coordinator, { laneId: lane.id });

    await untilDelivered(server, run.coordinatorAgentId, "All lanes of the run are merged");
    const delivery = await deliveredWith(server, run.coordinatorAgentId, "All lanes");
    expect(delivery).toContain("open_run_pr");
    expect(git(folder, "rev-parse", "main")).toBe(main);
  });

  describe("working label while a lane merges", () => {
    const workingFor = async (server: TestServer, agentId: string) =>
      (
        await json<{ agent: { workingFor?: string } }>(
          await server.request("GET", `/api/agents/${agentId}`),
        )
      ).agent.workingFor;
    /** Ends the hung gate: the gate run is cancelled, so the merge ends as a failed gate. */
    const cancelGate = async (server: TestServer, run: Run) => {
      // The gate publishes its step before its action starts; the counter file shows the action runs.
      await until(() => existsSync(join(scratch, "counter.txt")));
      const { runs: gateRuns } = await json<{ runs: { id: string; action: string }[] }>(
        await server.request("GET", `/api/actions/workspaces/${run.workspaceId}/runs`),
      );
      const gate = gateRuns.find((entry) => entry.action === "check") as { id: string };
      await server.request("POST", `/api/actions/runs/${gate.id}/cancel`);
    };

    it("names the lane and the gate on the coordinator and the lane while the gate runs, and clears both when the gate fails", async () => {
      const server = await start();
      const { projectId } = await project(server, "merge-label", {
        check: "hang-first",
        test: "pass",
      });
      const { run, coordinator } = await createRun(server, projectId, "merge-label");
      const lane = await startLane(run, coordinator, "work");
      await laneChanges(server, run, lane.id, "feature.txt", "x\n");

      await runs.mergeLane(coordinator, { laneId: lane.id });

      await until(
        async () =>
          (await workingFor(server, run.coordinatorAgentId)) === 'Merging lane "work": gate check',
      );
      expect((await laneOf(server, run.id, lane.id)).mergeStep).toBe("gate check");

      await cancelGate(server, run);

      await until(async () => (await laneOf(server, run.id, lane.id)).state === "passed");
      expect(await workingFor(server, run.coordinatorAgentId)).toBeUndefined();
      expect((await laneOf(server, run.id, lane.id)).mergeStep).toBeUndefined();
    });

    it("labels the merge the job works on, not a lane queued behind it, and clears the label when the queued lane is merged", async () => {
      const server = await start();
      const { projectId } = await project(server, "merge-label-queue", {
        check: "hang-first",
        test: "pass",
      });
      const { run, coordinator } = await createRun(server, projectId, "merge-label-queue");
      const first = await startLane(run, coordinator, "first");
      const second = await startLane(run, coordinator, "second");
      await laneChanges(server, run, first.id, "one.txt", "1\n");
      await laneChanges(server, run, second.id, "two.txt", "2\n");

      await runs.mergeLane(coordinator, { laneId: first.id });
      await until(
        async () =>
          (await workingFor(server, run.coordinatorAgentId)) === 'Merging lane "first": gate check',
      );
      await runs.mergeLane(coordinator, { laneId: second.id });

      // The second lane is `merging` too, but it waits for the first one's job.
      expect((await laneOf(server, run.id, second.id)).state).toBe("merging");
      expect((await laneOf(server, run.id, second.id)).mergeStep).toBeUndefined();
      expect(await workingFor(server, run.coordinatorAgentId)).toBe(
        'Merging lane "first": gate check',
      );

      await cancelGate(server, run);

      await until(async () => (await laneOf(server, run.id, second.id)).state === "merged");
      expect((await laneOf(server, run.id, first.id)).state).toBe("passed");
      expect(await workingFor(server, run.coordinatorAgentId)).toBeUndefined();
      expect((await laneOf(server, run.id, second.id)).mergeStep).toBeUndefined();
    });

    it("clears the label and the step when the run is cancelled during the gate", async () => {
      const server = await start();
      const { projectId } = await project(server, "merge-label-cancel", {
        check: "hang-first",
        test: "pass",
      });
      const { run, coordinator } = await createRun(server, projectId, "merge-label-cancel");
      const lane = await startLane(run, coordinator, "work");
      await laneChanges(server, run, lane.id, "feature.txt", "x\n");
      await runs.mergeLane(coordinator, { laneId: lane.id });
      await until(
        async () =>
          (await workingFor(server, run.coordinatorAgentId)) === 'Merging lane "work": gate check',
      );

      await json(await server.request("POST", `/api/runs/${run.id}/cancel`));

      expect(await workingFor(server, run.coordinatorAgentId)).toBeUndefined();
      expect((await laneOf(server, run.id, lane.id)).mergeStep).toBeUndefined();
    });

    it("joins the merge label with the pipeline label of a lane that runs at the same time", async () => {
      const server = await start();
      const { projectId } = await project(server, "merge-label-both", {
        check: "hang-first",
        test: "pass",
      });
      const { run, coordinator } = await createRun(server, projectId, "merge-label-both");
      const first = await startLane(run, coordinator, "work");
      await laneChanges(server, run, first.id, "feature.txt", "x\n");
      await startLane(run, coordinator, "other");
      await until(
        async () => (await workingFor(server, run.coordinatorAgentId)) === "Pipeline: implement",
      );

      await runs.mergeLane(coordinator, { laneId: first.id });

      await until(
        async () =>
          (await workingFor(server, run.coordinatorAgentId)) ===
          'Pipeline: implement; Merging lane "work": gate check',
      );

      await cancelGate(server, run);

      await until(
        async () => (await workingFor(server, run.coordinatorAgentId)) === "Pipeline: implement",
      );
    });
  });

  it("refuses a lane that is not passed with 409 lane_not_mergeable, and a stranger lane with 404", async () => {
    const server = await start();
    const { projectId } = await project(server, "refuse-merge", GREEN);
    const { run, coordinator } = await createRun(server, projectId, "refuse-merge");
    const lane = await startLane(run, coordinator, "early");

    await expect(runs.mergeLane(coordinator, { laneId: lane.id })).rejects.toMatchObject({
      status: 409,
      code: "lane_not_mergeable",
    });
    await expect(runs.mergeLane(coordinator, { laneId: "nope" })).rejects.toMatchObject({
      status: 404,
      code: "lane_not_found",
    });
    await expect(
      runs.mergeLane({ agentId: "a", workspaceId: "w" }, { laneId: lane.id }),
    ).rejects.toMatchObject({ status: 403, code: "not_coordinator" });
  });
});

describe("a restart", () => {
  it("keeps a lane that waits for its wave waiting", async () => {
    const home = join(scratch, "home");
    const first = await start({ home });
    const { projectId } = await project(first, "restart");
    const { run, coordinator } = await createRun(first, projectId, "restart");
    await startLane(run, coordinator, "one");
    const second = await startLane(run, coordinator, "two", { wave: 2 });
    await until(() => laneJob(first, second.id).state === "waiting");
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const restarted = await start({ home, firstId: 1_000 });

    await until(() => laneJob(restarted, second.id).state === "waiting");
    const lane = await laneOf(restarted, run.id, second.id);
    expect(lane.state).toBe("waiting");
    expect(lane.workspaceId).toBeUndefined();
  });
});

describe("bridge routes for a run", () => {
  it("lets the coordinator start a lane, and refuses a lane agent with 403 not_coordinator", async () => {
    const server = await start();
    const { projectId } = await project(server, "route-start");
    const { run, coordinator } = await createRun(server, projectId, "route-start");
    await artifacts.write(
      { scope: "workspace", id: run.workspaceId },
      "briefs/one.md",
      "Build one",
    );
    const body = { name: "one", brief: "briefs/one.md", wave: 1, pipeline: "p" };

    const started = await json<{ lane: Lane }>(
      await asAgent(server, coordinator.agentId, run.workspaceId)("POST", "lanes", body),
      201,
    );

    expect(started.lane).toMatchObject({ name: "one", runId: run.id, state: "waiting" });
    const { asWorker } = await laneWithWorker(server, run, coordinator);
    const refused = await asWorker("POST", "lanes", body);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "not_coordinator" } });
  });

  it("refuses ask_hermes in a lane chat, so Hermes is no side channel between lanes", async () => {
    const server = await start();
    const { projectId } = await project(server, "lane-hermes");
    const { run, coordinator } = await createRun(server, projectId, "lane-hermes");
    await artifacts.write(
      { scope: "workspace", id: run.workspaceId },
      "briefs/one.md",
      "Build one",
    );
    await json(
      await asAgent(server, coordinator.agentId, run.workspaceId)("POST", "lanes", {
        name: "one",
        brief: "briefs/one.md",
        wave: 1,
        pipeline: "p",
      }),
      201,
    );
    const { asWorker, asCoordinator } = await laneWithWorker(server, run, coordinator);
    const ask = { kind: "question", text: "ping?" };
    const refused = await asWorker("POST", "hermes/asks", ask);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "hermes_refused" } });
    // The coordinator is no lane chat: it passes, and only the missing hermes module stops it here.
    const coordinatorAsk = await asCoordinator("POST", "hermes/asks", ask);
    expect(await coordinatorAsk.json()).toMatchObject({ error: { code: "not_supported" } });
  });

  it("refuses propose_provider in a lane chat, so a provider proposal is no side channel", async () => {
    const server = await start();
    const { projectId } = await project(server, "lane-provider");
    const { run, coordinator } = await createRun(server, projectId, "lane-provider");
    await artifacts.write(
      { scope: "workspace", id: run.workspaceId },
      "briefs/one.md",
      "Build one",
    );
    await json(
      await asAgent(server, coordinator.agentId, run.workspaceId)("POST", "lanes", {
        name: "one",
        brief: "briefs/one.md",
        wave: 1,
        pipeline: "p",
      }),
      201,
    );
    const { asWorker, asCoordinator } = await laneWithWorker(server, run, coordinator);
    const proposal = { manifest: "providers/strata.json", reason: "Use the home GPU" };
    const refused = await asWorker("POST", "providers/proposals", proposal);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "provider_refused" } });
    // The coordinator is no lane chat: it passes, and only the missing providers module stops it here.
    const coordinatorProposal = await asCoordinator("POST", "providers/proposals", proposal);
    expect(await coordinatorProposal.json()).toMatchObject({ error: { code: "not_supported" } });
  });
});

describe("questions up the chain", () => {
  it("delivers a lane agent's question to the coordinator's chat with no call from the coordinator", async () => {
    const server = await start();
    const { projectId } = await project(server, "ask");
    const { run, coordinator } = await createRun(server, projectId, "ask");
    const { lane, asWorker } = await laneWithWorker(server, run, coordinator);

    const { question } = await json<{ question: { id: string; state: string } }>(
      await asWorker("POST", "coordinator/questions", { question: "Which hash?" }),
      201,
    );

    expect(question.state).toBe("open");
    await untilDelivered(server, run.coordinatorAgentId, question.id);
    const message = await deliveredWith(server, run.coordinatorAgentId, question.id);
    expect(message).toContain(`"asker" (${lane.id})`);
    expect(message).toContain("Which hash?");
    expect(message).toContain("answer_lane");
    expect(message).toContain("request_human_input");
  });

  it("keeps a question across a restart and delivers it when the coordinator can take it", async () => {
    const home = join(scratch, "home");
    const first = await start({ home });
    const { projectId } = await project(first, "ask-restart");
    const { run, coordinator } = await createRun(first, projectId, "ask-restart");
    const { asWorker } = await laneWithWorker(first, run, coordinator);
    await json(await first.request("POST", `/api/workspaces/${run.workspaceId}/park`));
    const { question } = await json<{ question: { id: string } }>(
      await asWorker("POST", "coordinator/questions", { question: "Still there?" }),
      201,
    );
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const restarted = await start({ home, firstId: 1_000 });
    await json(await restarted.request("POST", `/api/workspaces/${run.workspaceId}/resume`));

    await untilDelivered(restarted, run.coordinatorAgentId, question.id);
    expect(await deliveredWith(restarted, run.coordinatorAgentId, question.id)).toContain(
      "Still there?",
    );
  });

  it("delivers the coordinator's answer to the asking agent, and refuses a second answer with 409", async () => {
    // The worker's turn must end, so the answer arrives as a new prompt, not a follow-up queued behind an open run.
    const server = await start({ script: { worker: ["silent", "silent", "silent"] } });
    const { projectId } = await project(server, "answer");
    const { run, coordinator } = await createRun(server, projectId, "answer");
    const { worker, asWorker, asCoordinator } = await laneWithWorker(server, run, coordinator);
    const { question } = await json<{ question: { id: string } }>(
      await asWorker("POST", "coordinator/questions", { question: "Which hash?" }),
      201,
    );

    const refused = await asWorker("POST", "coordinator/answers", {
      questionId: question.id,
      answer: "sha256",
    });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "not_coordinator" } });
    const answered = await json<{ question: { state: string; answer: string } }>(
      await asCoordinator("POST", "coordinator/answers", {
        questionId: question.id,
        answer: "sha256",
      }),
    );

    expect(answered.question).toMatchObject({ state: "answered", answer: "sha256" });
    await untilDelivered(server, worker, "Answer: sha256");
    const message = await deliveredWith(server, worker, "Answer: sha256");
    expect(message).toContain(question.id);
    expect(message).toContain("Which hash?");
    const second = await asCoordinator("POST", "coordinator/answers", {
      questionId: question.id,
      answer: "md5",
    });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: { code: "question_answered" } });
    const unknown = await asCoordinator("POST", "coordinator/answers", {
      questionId: "nope",
      answer: "x",
    });
    expect(unknown.status).toBe(404);
  });

  it("refuses request_human_input from a lane agent with 409 ask_coordinator, and still takes the coordinator's", async () => {
    const server = await start();
    const { projectId } = await project(server, "human");
    const { run, coordinator } = await createRun(server, projectId, "human");
    const { asWorker, asCoordinator } = await laneWithWorker(server, run, coordinator);

    const refused = await asWorker("POST", "questions", { question: "Which hash?" });

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "ask_coordinator" } });
    await json(await asCoordinator("POST", "questions", { question: "Which hash?" }), 201);
  });

  it("holds the lane's pipeline while its stage question is open, then reminds as before", async () => {
    const server = await start({
      script: { worker: [{ askCoordinator: "Which hash?" }, "silent", { summary: "Done" }] },
    });
    const { projectId } = await project(server, "lane-wait");
    const { run, coordinator } = await createRun(server, projectId, "lane-wait");
    const started = await startLane(run, coordinator, "asker");
    await until(async () => (await laneOf(server, run.id, started.id)).state === "running");
    const lane = await laneOf(server, run.id, started.id);
    const worker = await laneWorker(server, lane);
    const pipelineRun = async () =>
      (
        await json<{ runs: PipelineRun[] }>(
          await server.request("GET", `/api/pipelines/workspaces/${lane.workspaceId}/runs`),
        )
      ).runs[0] as PipelineRun;
    const reminder = `user: You ended your turn without calling report. Finish the work, then call report with this turn.\n\nTurn: ${worker.turnId}`;

    let question: PipelineTurn["question"];
    await until(async () => {
      question = (await pipelineRun()).turns[0]?.question;
      return question !== undefined;
    });
    const [asked] = (await getRun(server, run.id)).questions;
    expect(question).toEqual({
      id: asked?.id,
      question: "Which hash?",
      askedAgentId: run.coordinatorAgentId,
      askedWorkspaceId: run.workspaceId,
      askedTitle: expect.any(String),
    });
    await untilDelivered(server, worker.agentId, "assistant: asked:");
    await json(
      await asAgent(server, coordinator.agentId, coordinator.workspaceId)(
        "POST",
        "coordinator/answers",
        { questionId: asked?.id, answer: "sha256" },
      ),
    );
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "passed");

    // The worker ended its turn on the question and got no reminder. After the answer, its silent turn got one.
    const messages = await chat(server, worker.agentId);
    expect(messages.filter((message) => message === reminder)).toHaveLength(1);
    const answered = messages.findIndex((message) => message.includes("Answer: sha256"));
    expect(answered).toBeGreaterThan(-1);
    expect(messages.indexOf(reminder)).toBeGreaterThan(answered);
  });

  it("refuses a caller outside a lane with 403 not_in_lane", async () => {
    const server = await start();
    const { projectId } = await project(server, "no-lane");
    const { run, coordinator } = await createRun(server, projectId, "no-lane");

    const refused = await asAgent(server, coordinator.agentId, run.workspaceId)(
      "POST",
      "coordinator/questions",
      { question: "Who am I?" },
    );

    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "not_in_lane" } });
  });
});

describe("run status", () => {
  it("shows a blocked lane on the run, live, and run_status gives each lane to the run's agents only", async () => {
    const server = await start();
    writeFileSync(
      join(server.paths.root, "pipelines", "gated.toml"),
      `${IMPLEMENT.replace('id = "p"', 'id = "gated"')}\n[[stage]]\nname = "gates"\ngates = ["check"]\n`,
    );
    const { projectId } = await project(server, "status");
    const { run, coordinator } = await createRun(server, projectId, "status");
    const done = await startLane(run, coordinator, "done");
    await passLane(server, run.id, done.id);
    const stuck = await startLane(run, coordinator, "stuck", { pipeline: "gated" });
    await until(async () => (await laneOf(server, run.id, stuck.id)).state === "running");
    const started = await laneOf(server, run.id, stuck.id);
    const worker = await laneWorker(server, started);
    await json(
      await asAgent(server, worker.agentId, started.workspaceId as string)("POST", "reports", {
        turn: worker.turnId,
        summary: "Done",
      }),
    );
    await until(async () => (await laneOf(server, run.id, stuck.id)).blocked !== undefined);

    const blocked = await laneOf(server, run.id, stuck.id);
    expect(blocked.blocked).toContain('no action "check"');
    const pipelineRun = (
      await json<{ run: PipelineRun }>(
        await server.request("GET", `/api/pipelines/runs/${blocked.pipelineRunId}`),
      )
    ).run;
    expect(pipelineRun.workspaceId).toBe(started.workspaceId);
    expect(pipelineRun.blocked).toBe(blocked.blocked);
    await until(() =>
      (server.events.eventsOf("runs:list") as RunEvent[]).some((event) =>
        event.runs[0]?.lanes.some((lane) => lane.blocked !== undefined),
      ),
    );

    const { status } = await json<{ status: RunStatus }>(
      await asAgent(server, run.coordinatorAgentId, run.workspaceId)("GET", `run-status/${run.id}`),
    );
    const doneLane = await laneOf(server, run.id, done.id);
    expect(status).toEqual({
      runId: run.id,
      name: "status",
      state: "running",
      lanes: [
        {
          id: done.id,
          name: "done",
          wave: 1,
          state: "passed",
          workspace: (await workspaceOf(server, doneLane.workspaceId as string)).name,
          stage: "implement",
          round: 1,
          diff: `runs/${run.id}/lanes/${done.id}.diff`,
        },
        {
          id: stuck.id,
          name: "stuck",
          wave: 1,
          state: "running",
          workspace: (await workspaceOf(server, started.workspaceId as string)).name,
          stage: "gates",
          blocked: blocked.blocked,
        },
      ],
    });

    const asLane = await asAgent(
      server,
      worker.agentId,
      started.workspaceId as string,
    )("GET", `run-status/${run.id}`);
    expect((await json<{ status: RunStatus }>(asLane)).status.runId).toBe(run.id);

    const other = await createRun(server, projectId, "other");
    const refused = await asAgent(
      server,
      other.run.coordinatorAgentId,
      other.run.workspaceId,
    )("GET", `run-status/${run.id}`);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "not_in_run" } });
  });
});

describe("the runs:list topic", () => {
  it("gives every run on subscribe, and a new snapshot when a lane changes state", async () => {
    const server = await start();
    const { projectId } = await project(server, "topic");
    const { run, coordinator } = await createRun(server, projectId, "topic");

    const [snapshot] = (await server.events.snapshot("runs:list")) as RunEvent[];
    expect(snapshot?.runs.map((entry) => entry.id)).toEqual([run.id]);

    const lane = await startLane(run, coordinator, "one");
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const states = () =>
      (server.events.eventsOf("runs:list") as RunEvent[]).map(
        (event) => event.runs[0]?.lanes[0]?.state,
      );
    expect(states()).toContain("waiting");
    expect(states().at(-1)).toBe("running");
  });
});

describe("the runs onChange listener", () => {
  it("runs after a run is created and after a lane changes state", async () => {
    const server = await start();
    const before = server.events.eventsOf("runs:list").length;
    const published = () => server.events.eventsOf("runs:list").length - before;
    let calls = 0;
    runs.onChange(() => {
      calls += 1;
    });
    const { projectId } = await project(server, "listen");
    const { run, coordinator } = await createRun(server, projectId, "listen");
    expect(calls).toBeGreaterThan(0);

    const created = calls;
    const lane = await startLane(run, coordinator, "one");
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    // Every publish of runs:list calls the listener.
    await until(() => calls === published());
    expect(calls).toBeGreaterThan(created);
  });
});

describe("cancelling a run", () => {
  const NOT_ENDED = ["running", "waiting", "interrupted"] as const;
  const cancel = (server: TestServer, runId: string) =>
    server.request("POST", `/api/runs/${runId}/cancel`);
  const agentStatus = async (server: TestServer, agentId: string) =>
    (
      await json<{ agent: { status: string } }>(
        await server.request("GET", `/api/agents/${agentId}`),
      )
    ).agent.status;
  const notEnded = (server: TestServer, kind: string) =>
    server.services.jobs.list({ kind, states: NOT_ENDED });

  it("cancels the run and its lanes, stops their pipeline runs and agents, and deletes nothing", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "cancel");
    const { run, coordinator } = await createRun(server, projectId, "cancel");
    await json(
      await server.request("POST", `/api/agents/${run.coordinatorAgentId}/prompt`, {
        message: "hello",
      }),
    );
    await until(() => launchOf(run.coordinatorAgentId) !== undefined);
    const running = await startLane(run, coordinator, "running");
    const waiting = await startLane(run, coordinator, "waiting", { wave: 2 });
    await until(async () => (await laneOf(server, run.id, running.id)).state === "running");
    const started = await laneOf(server, run.id, running.id);
    const worker = await laneWorker(server, started);
    await until(() => launchOf(worker.agentId) !== undefined);
    const lineBefore = git(folder, "rev-parse", run.line);

    const response = await cancel(server, run.id);

    const { run: cancelled } = await json<{ run: Run }>(response);
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.lanes.map((lane) => lane.state)).toEqual(["cancelled", "cancelled"]);
    expect(cancelled.lanes[0]?.message).toBe("Cancelled with the run");
    const { runs: pipelineRuns } = await json<{ runs: PipelineRun[] }>(
      await server.request("GET", `/api/pipelines/workspaces/${started.workspaceId}/runs`),
    );
    expect(pipelineRuns.map((entry) => entry.state)).toEqual(["stopped"]);
    expect(await agentStatus(server, worker.agentId)).toBe("stopped");
    expect(await agentStatus(server, run.coordinatorAgentId)).toBe("stopped");
    expect(notEnded(server, "runs.lane")).toEqual([]);
    expect(waiting.id).toBeDefined();
    const laneLine = (await workspaceOf(server, started.workspaceId as string)).line as string;
    expect(git(folder, "branch", "--list", laneLine)).toContain(laneLine);
    expect(git(folder, "rev-parse", run.line)).toBe(lineBefore);
  });

  it("aborts a merge in progress and leaves the run worktree clean", async () => {
    const server = await start();
    const { projectId, folder } = await project(server, "cancel-merge", {
      check: "hang-first",
      test: "pass",
    });
    const { run, coordinator } = await createRun(server, projectId, "cancel-merge");
    const lane = await startLane(run, coordinator, "work");
    await laneChanges(server, run, lane.id, "feature.txt", "lane change\n");
    const lineBefore = git(folder, "rev-parse", run.line);
    await runs.mergeLane(coordinator, { laneId: lane.id });
    await until(() => existsSync(join(scratch, "counter.txt")));

    await json(await cancel(server, run.id));

    expect((await laneOf(server, run.id, lane.id)).state).toBe("cancelled");
    const runWorkspace = await workspaceOf(server, run.workspaceId);
    expect(git(runWorkspace.path, "status", "--porcelain")).toBe("");
    expect(() => git(runWorkspace.path, "rev-parse", "-q", "--verify", "MERGE_HEAD")).toThrow();
    expect(git(folder, "rev-parse", run.line)).toBe(lineBefore);
    expect(server.services.jobs.list({ kind: "runs.merge" }).map((job) => job.state)).toEqual([
      "cancelled",
    ]);
    const { runs: gateRuns } = await json<{ runs: { action: string; status: string }[] }>(
      await server.request("GET", `/api/actions/workspaces/${run.workspaceId}/runs`),
    );
    expect(
      gateRuns.filter((entry) => entry.action === "check").map((entry) => entry.status),
    ).toEqual(["cancelled"]);
  });

  it("keeps a merged lane merged", async () => {
    const server = await start();
    const { projectId } = await project(server, "cancel-merged", { check: "pass", test: "pass" });
    const { run, coordinator } = await createRun(server, projectId, "cancel-merged");
    const first = await startLane(run, coordinator, "first");
    await laneChanges(server, run, first.id, "feature.txt", "x\n");
    await runs.mergeLane(coordinator, { laneId: first.id });
    await until(async () => (await laneOf(server, run.id, first.id)).state === "merged");
    const second = await startLane(run, coordinator, "second");

    await json(await cancel(server, run.id));

    expect((await laneOf(server, run.id, first.id)).state).toBe("merged");
    expect((await laneOf(server, run.id, second.id)).state).toBe("cancelled");
  });

  it("refuses the run tools with 409 run_cancelled afterwards, and a second cancel answers 200", async () => {
    const server = await start();
    const { projectId } = await project(server, "cancel-tools");
    const { run, coordinator } = await createRun(server, projectId, "cancel-tools");
    const lane = await startLane(run, coordinator, "one");
    await json(await cancel(server, run.id));
    const refused = { status: 409, code: "run_cancelled" };

    await expect(startLane(run, coordinator, "two")).rejects.toMatchObject(refused);
    await expect(
      runs.reviseLane(coordinator, { laneId: lane.id, brief: "briefs/one.md" }),
    ).rejects.toMatchObject(refused);
    await expect(runs.mergeLane(coordinator, { laneId: lane.id })).rejects.toMatchObject(refused);
    await expect(runs.requestPr(coordinator, { title: "Ship it", body: "" })).rejects.toMatchObject(
      refused,
    );
    expect(() => runs.answerLane(coordinator, { questionId: "q", answer: "a" })).toThrow(
      expect.objectContaining(refused),
    );
    const again = await json<{ run: Run }>(await cancel(server, run.id));
    expect(again.run.state).toBe("cancelled");
  });

  it("drops a delivery the coordinator has not taken", async () => {
    const server = await start();
    const { projectId } = await project(server, "cancel-delivery");
    const { run, coordinator } = await createRun(server, projectId, "cancel-delivery");
    const { asWorker } = await laneWithWorker(server, run, coordinator);
    // A parked workspace takes no delivery, so the question stays pending.
    await json(await server.request("POST", `/api/workspaces/${run.workspaceId}/park`));
    await json(await asWorker("POST", "coordinator/questions", { question: "Which hash?" }), 201);
    const pending = () =>
      server.store.all(
        "SELECT 1 FROM agents_deliveries WHERE agent_id = ? AND state = 'pending'",
        run.coordinatorAgentId,
      );
    expect(pending()).toHaveLength(1);

    await json(await cancel(server, run.id));

    expect(pending()).toEqual([]);
  });

  it("answers 404 run_not_found for an unknown run", async () => {
    const server = await start();

    const response = await cancel(server, "nope");

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "run_not_found" } });
  });
});

describe("a new coordinator chat", () => {
  const isAsked = (message: string) =>
    message.startsWith("user: ") && message.includes("asks (question");
  const pendingOf = (server: TestServer, agentId: string) =>
    server.store
      .all<{ message: string }>(
        "SELECT message FROM agents_deliveries WHERE agent_id = ? AND state = 'pending' ORDER BY created_at, id",
        agentId,
      )
      .map((row) => row.message);

  it("becomes the coordinator, gets a handover of the whole run, and launches with the coordinator tools", async () => {
    const server = await start();
    const { projectId } = await project(server, "handover");
    const { run, coordinator } = await createRun(server, projectId, "handover");
    const { lane, asWorker } = await laneWithWorker(server, run, coordinator);
    const later = await startLane(run, coordinator, "later", { wave: 2 });
    const { question } = await json<{ question: { id: string } }>(
      await asWorker("POST", "coordinator/questions", { question: "Which hash?" }),
      201,
    );
    await untilDelivered(server, run.coordinatorAgentId, question.id);
    await stopped(server, run.coordinatorAgentId);

    const chatId = await newWorkerChat(server, run.workspaceId);

    expect((await getRun(server, run.id)).coordinatorAgentId).toBe(chatId);
    const handover = await deliveredWith(server, chatId, "coordinator of the run");
    expect(handover).toContain("new chat");
    expect(handover).toContain(run.line);
    expect(handover).toContain(run.base);
    expect(handover).toContain(`"asker" (${lane.id}), wave 1, running, brief briefs/asker.md`);
    expect(handover).toContain(`"later" (${later.id}), wave 2, waiting, brief briefs/later.md`);
    expect(handover).toContain(`${question.id}: lane "asker" asks: Which hash?`);
    expect(handover).toContain("answer_lane");
    await until(() => launchOf(chatId) !== undefined);
    expect(launchOf(chatId)?.env.PI_SPORE_RUN_ROLE).toBe("coordinator");
    expect(launchOf(chatId)?.env.PI_SPORE_RUN_ID).toBe(run.id);
    expect(launchOf(chatId)?.argv.join(" ")).toContain(COORDINATOR_TOOLS.join(","));
  });

  it("moves the working label of its running lanes to the new coordinator", async () => {
    const server = await start();
    const { projectId } = await project(server, "handover-label");
    const { run, coordinator } = await createRun(server, projectId, "handover-label");
    await laneWithWorker(server, run, coordinator);
    const workingFor = async (agentId: string) =>
      (
        await json<{ agent: { workingFor?: string } }>(
          await server.request("GET", `/api/agents/${agentId}`),
        )
      ).agent.workingFor;
    await until(async () => (await workingFor(run.coordinatorAgentId)) === "Pipeline: implement");
    await stopped(server, run.coordinatorAgentId);

    const chatId = await newWorkerChat(server, run.workspaceId);

    expect((await getRun(server, run.id)).coordinatorAgentId).toBe(chatId);
    expect(await workingFor(chatId)).toBe("Pipeline: implement");
    expect(await workingFor(run.coordinatorAgentId)).toBeUndefined();
  });

  it("keeps labelling other chats when the workspace of a lane's run was deleted", async () => {
    const server = await start();
    const { projectId } = await project(server, "deleted-run-workspace");
    const { run, coordinator } = await createRun(server, projectId, "deleted-run-workspace");
    await laneWithWorker(server, run, coordinator);
    // Retention deletes an archived run workspace while its lane's pipeline still runs.
    server.store.run("DELETE FROM workspaces_workspaces WHERE id = ?", run.workspaceId);
    const folder = join(scratch, "after-delete");
    mkdirSync(folder);
    const other = await json<{ project: { id: string } }>(
      await server.request("POST", "/api/projects", { path: folder }),
      201,
    );
    const { workspace } = await json<{ workspace: { id: string } }>(
      await server.request("POST", "/api/workspaces", {
        projectId: other.project.id,
        name: "after-delete",
        isolation: "in-place",
      }),
      201,
    );
    const { agent } = await json<{ agent: { id: string } }>(
      await server.request("POST", "/api/agents", { workspaceId: workspace.id }),
      201,
    );

    await json(
      await server.request("POST", `/api/pipelines/workspaces/${workspace.id}/runs`, {
        pipeline: "p",
        brief: "Build the thing",
      }),
      201,
    );

    await until(async () => {
      const view = await json<{ agent: { workingFor?: string } }>(
        await server.request("GET", `/api/agents/${agent.id}`),
      );
      return view.agent.workingFor === "Pipeline: implement";
    });
  });

  it("still shows a lane's running pipeline after the workspace of its run was deleted", async () => {
    const server = await start();
    const { projectId } = await project(server, "deleted-run-view");
    const { run, coordinator } = await createRun(server, projectId, "deleted-run-view");
    const { lane } = await laneWithWorker(server, run, coordinator);
    // Retention deletes an archived run workspace while its lane's pipeline still runs.
    server.store.run("DELETE FROM workspaces_workspaces WHERE id = ?", run.workspaceId);

    const { runs } = await json<{ runs: { state: string }[] }>(
      await server.request("GET", `/api/pipelines/workspaces/${lane.workspaceId}/runs`),
    );
    expect(runs.map((pipelineRun) => pipelineRun.state)).toEqual(["running"]);
    await json(await server.request("GET", "/api/runs"));
  });

  it("lists the diff of a passed lane", async () => {
    const server = await start();
    const { projectId } = await project(server, "handover-diff");
    const { run, coordinator } = await createRun(server, projectId, "handover-diff");
    const started = await startLane(run, coordinator, "done");
    await passLane(server, run.id, started.id);
    await untilDelivered(server, run.coordinatorAgentId, "passed its pipeline");
    await stopped(server, run.coordinatorAgentId);

    const chatId = await newWorkerChat(server, run.workspaceId);

    const handover = await deliveredWith(server, chatId, "coordinator of the run");
    expect(handover).toContain(
      `"done" (${started.id}), wave 1, passed, brief briefs/done.md, diff runs/${run.id}/lanes/${started.id}.diff`,
    );
  });

  // Pi cannot start, so the questions stay pending on the coordinator that never took them.
  it("moves the deliveries the old chat has not taken to the new chat, after the handover", async () => {
    const server = await start();
    const { projectId } = await project(server, "handover-queue");
    const { run, coordinator } = await createRun(server, projectId, "handover-queue");
    const { asWorker } = await laneWithWorker(server, run, coordinator);
    writeFileSync(PI_DOWN(), "");
    await asWorker("POST", "coordinator/questions", { question: "First?" });
    await asWorker("POST", "coordinator/questions", { question: "Second?" });
    await until(() => pendingOf(server, run.coordinatorAgentId).length === 2);

    const chatId = await newWorkerChat(server, run.workspaceId);

    expect(pendingOf(server, run.coordinatorAgentId)).toEqual([]);
    expect(pendingOf(server, chatId)).toHaveLength(3);
    rmSync(PI_DOWN());
    await json(await server.request("POST", `/api/workspaces/${run.workspaceId}/park`));
    await json(await server.request("POST", `/api/workspaces/${run.workspaceId}/resume`));
    // The handover also quotes the open questions, so the moved messages are told apart by their own wording.
    await until(async () => (await chat(server, chatId)).filter(isAsked).length === 2);
    const messages = await chat(server, chatId);
    const at = (text: string) => messages.findIndex((message) => message.includes(text));
    expect(at("coordinator of the run")).toBe(0);
    expect(messages.findIndex(isAsked)).toBeGreaterThan(0);
    expect(messages.filter(isAsked).map((message) => message.includes("First?"))).toEqual([
      true,
      false,
    ]);
  });

  it("gets the report of a lane that passes after the change, not the old chat", async () => {
    const server = await start();
    const { projectId } = await project(server, "handover-report");
    const { run, coordinator } = await createRun(server, projectId, "handover-report");
    const started = await startLane(run, coordinator, "work");
    await until(async () => (await laneOf(server, run.id, started.id)).state === "running");
    const chatId = await newWorkerChat(server, run.workspaceId);

    await passLane(server, run.id, started.id);

    const report = await deliveredWith(server, chatId, "passed its pipeline");
    expect(report).toContain(started.id);
    expect(await chat(server, run.coordinatorAgentId)).toEqual([]);
  });

  it("makes an older chat the coordinator when the user activates it", async () => {
    const server = await start();
    const { projectId } = await project(server, "handover-activate");
    const { run } = await createRun(server, projectId, "handover-activate");
    const second = await newWorkerChat(server, run.workspaceId);
    expect((await getRun(server, run.id)).coordinatorAgentId).toBe(second);
    await untilDelivered(server, second, "coordinator of the run");
    await stopped(server, second);

    await json(await server.request("POST", `/api/agents/${run.coordinatorAgentId}/activate`));

    expect((await getRun(server, run.id)).coordinatorAgentId).toBe(run.coordinatorAgentId);
  });

  it("keeps the coordinator of a cancelled run", async () => {
    const server = await start();
    const { projectId } = await project(server, "handover-cancelled");
    const { run } = await createRun(server, projectId, "handover-cancelled");
    await json(await server.request("POST", `/api/runs/${run.id}/cancel`));

    const chatId = await newWorkerChat(server, run.workspaceId);

    expect(chatId).not.toBe(run.coordinatorAgentId);
    expect((await getRun(server, run.id)).coordinatorAgentId).toBe(run.coordinatorAgentId);
    expect(pendingOf(server, chatId)).toEqual([]);
  });
});
