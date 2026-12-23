import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Lane, PipelineRun, StartLaneRequest } from "@pi-spore/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  actions,
  artifacts,
  counterLines,
  createRun,
  deliveredWith,
  gateConfig,
  git,
  laneOf,
  launchOf,
  newWorkerChat,
  openApprovals,
  project,
  projects,
  runs,
  setUp,
  start,
  startLane,
  stopped,
  tearDown,
  workspaceOf,
} from "./runs-testing.js";
import { asAgent, chat, json, until } from "./testing.js";

beforeEach(setUp);
afterEach(tearDown);

describe("revising a lane", () => {
  const GREEN = { check: "pass", test: "pass" };
  const FINDING = { severity: "important", title: "Missing null check", file: "a.txt", line: 2 };
  const DONE = { summary: "Done" };
  const FIX = { summary: "Fixed" };
  const LAST_FIX = { ...FIX, responses: [{ finding: 1, status: "fixed" }] };
  /** The report of a bug fix's fix turn: one regression test with its proof, so the revise's gates check passes. */
  const FIX_PROVED = {
    summary: "Fixed",
    tests: [{ name: "day cycle", regression: true, proof: "proofs/day.md" }],
  };
  const LOOKS_FINE = { summary: "Looks fine", verdict: "approve", findings: [FINDING] };
  const APPROVE = { summary: "Good", verdict: "approve" };
  const REVISE = { summary: "Still wrong", verdict: "revise", findings: [FINDING] };
  /** Implement, then one review round, so the lane's first run leaves a review for the revise to show. */
  const REVIEWED = `id = "rv"\n\n[[stage]]\nname = "implement"\nrole = "worker"\n\n[[stage]]\nname = "review"\nrole = "reviewer"\nrounds = 1\npolish = false\n`;

  /** A lane whose first run passed, and a way to revise it that returns the revise's pipeline run. */
  async function passedLane(
    name: string,
    script: Record<string, unknown[]>,
    gates: Record<string, string> = GREEN,
    laneRequest: Partial<StartLaneRequest> = {},
  ) {
    const server = await start({ script });
    writeFileSync(join(server.paths.root, "pipelines", "rv.toml"), REVIEWED);
    const { projectId } = await project(server, name, gates);
    const { run, coordinator } = await createRun(server, projectId, name);
    const started = await startLane(run, coordinator, "feature", {
      pipeline: "rv",
      ...laneRequest,
    });
    const untilLane = (state: Lane["state"]) =>
      until(async () => (await laneOf(server, run.id, started.id)).state === state);
    await untilLane("passed");
    const lane = await laneOf(server, run.id, started.id);
    const pipelineRuns = async () =>
      (
        await json<{ runs: PipelineRun[] }>(
          await server.request("GET", `/api/pipelines/workspaces/${lane.workspaceId}/runs`),
        )
      ).runs;
    const [first] = (await pipelineRuns()) as [PipelineRun];
    const laneAgents = async () =>
      (
        await json<{ agents: { id: string; role: string }[] }>(
          await server.request("GET", `/api/agents?workspaceId=${lane.workspaceId}`),
        )
      ).agents;
    const ofRole = async (role: string) =>
      (await laneAgents()).filter((agent) => agent.role === role).map((agent) => agent.id);
    const writeFix = () =>
      artifacts.write(
        { scope: "workspace", id: run.workspaceId },
        "briefs/fix.md",
        "Fix the null check",
      );
    /** The revise's pipeline run, once its first stage step gives it a worker. The run row comes first. */
    const newRun = async () => {
      let revised: PipelineRun | undefined;
      await until(async () => {
        revised = (await pipelineRuns()).find((entry) => entry.id !== first.id);
        return revised?.workerAgentId !== undefined;
      });
      return revised as PipelineRun;
    };
    const revise = async (model?: string) => {
      await writeFix();
      await runs.reviseLane(coordinator, {
        laneId: lane.id,
        brief: "briefs/fix.md",
        ...(model === undefined ? {} : { model }),
      });
      return newRun();
    };
    const coordinatorSaid = async (text: string) =>
      // The fake Pi echoes each prompt, so only the user side counts.
      (await chat(server, run.coordinatorAgentId)).filter(
        (message) => message.startsWith("user:") && message.includes(text),
      );
    return {
      server,
      run,
      coordinator,
      lane,
      first,
      writeFix,
      newRun,
      revise,
      untilLane,
      ofRole,
      pipelineRuns,
      coordinatorSaid,
    };
  }

  it("gives the brief to the lane's own worker, with one new reviewer and no new worker", async () => {
    const { first, revise, untilLane, ofRole } = await passedLane("reuse", {
      worker: [DONE, FIX],
      reviewer: [LOOKS_FINE, APPROVE],
    });
    const reviewers = await ofRole("reviewer");

    const revised = await revise();
    await untilLane("passed");

    expect(revised.pipelineId).toBe("revise");
    expect(revised.workerAgentId).toBe(first.workerAgentId);
    expect(revised.turns[0]).toMatchObject({ kind: "task", agentId: first.workerAgentId });
    expect(await ofRole("worker")).toEqual([first.workerAgentId]);
    expect((await ofRole("reviewer")).length).toBe(reviewers.length + 1);
    expect(await ofRole("adversarial-reviewer")).toEqual([]);
  });

  // A revise keeps the lane's flag, so the new run is a bug fix too.
  it("starts a bug-fix run for the revise of a bug-fix lane", async () => {
    const { server, run, lane, first, revise, untilLane } = await passedLane(
      "bugfix-revise",
      { worker: [DONE, FIX_PROVED], reviewer: [LOOKS_FINE, APPROVE] },
      GREEN,
      { bugFix: true },
    );
    await artifacts.write(
      { scope: "workspace", id: lane.workspaceId as string },
      "proofs/day.md",
      "FAIL: the day cycle stalls\n",
    );
    expect(first.bugFix).toBe(true);

    const revised = await revise();
    await untilLane("passed");

    expect(revised.pipelineId).toBe("revise");
    expect(revised.bugFix).toBe(true);
    expect((await laneOf(server, run.id, lane.id)).bugFix).toBe(true);
  });

  // A revise starts with the earlier run's manifest, so a fix that only cleans up keeps the lane's
  // regression test and its proof, and the revise's gate still passes.
  it("keeps the first run's regression tests for a revise that reports none", async () => {
    const { lane, first, revise, untilLane, pipelineRuns } = await passedLane(
      "keeptests",
      { worker: [FIX_PROVED, FIX], reviewer: [LOOKS_FINE, APPROVE] },
      GREEN,
      { bugFix: true },
    );
    await artifacts.write(
      { scope: "workspace", id: lane.workspaceId as string },
      "proofs/day.md",
      "FAIL: the day cycle stalls\n",
    );
    expect(first.tests).toEqual([{ name: "day cycle", regression: true, proof: "proofs/day.md" }]);

    const revised = await revise();
    expect(revised.tests).toEqual(first.tests);

    await untilLane("passed");
    const done = (await pipelineRuns()).find((entry) => entry.id === revised.id) as PipelineRun;
    expect(done).toMatchObject({ state: "passed", tests: first.tests });
  });

  it("shows the reviewer the previous findings and the fix diff", async () => {
    const { server, revise, untilLane, pipelineRuns } = await passedLane("findings", {
      worker: [DONE, FIX],
      reviewer: [LOOKS_FINE, APPROVE],
    });

    const revised = await revise();
    await untilLane("passed");

    const done = (await pipelineRuns()).find((entry) => entry.id === revised.id) as PipelineRun;
    const prompt = (await chat(server, (done.turns[1] as { agentId: string }).agentId))[0];
    expect(prompt).toContain("1. [important] Missing null check (a.txt:2)");
    expect(prompt).toContain(`pipelines/${revised.id}/review-1-fix.diff`);
  });

  it("passes the lane after an approve and green gates, and tells the coordinator", async () => {
    const { run, revise, untilLane, coordinatorSaid } = await passedLane("approve", {
      worker: [DONE, FIX],
      reviewer: [LOOKS_FINE, APPROVE],
    });
    const project = await projects.get(run.projectId);
    writeFileSync(
      join(project.path, ".pi-spore", "config.local.toml"),
      `${gateConfig({ test: "fail-first" })}repeatable_test = true\n`,
    );

    await revise();
    await untilLane("passed");

    await until(async () => (await coordinatorSaid("passed its pipeline")).length === 2);
    expect(await coordinatorSaid("automatic retry passed (intermittent)")).toHaveLength(1);
    expect(await coordinatorSaid("gate output: boom")).toEqual([]);
    expect(await coordinatorSaid("worker chat is gone")).toEqual([]);
  });

  it.each(["before launch", "before acceptance"])(
    "lets the new coordinator reclaim the same lane recheck after handover %s",
    async (when) => {
      const { server, run, revise, untilLane, coordinatorSaid, pipelineRuns } = await passedLane(
        "handover",
        {
          worker: [DONE, FIX],
          reviewer: [LOOKS_FINE, APPROVE],
        },
      );
      const project = await projects.get(run.projectId);
      writeFileSync(
        join(project.path, ".pi-spore", "config.local.toml"),
        `${gateConfig({ test: "fail-twice" })}repeatable_test = true\n`,
      );
      const revised = await revise();
      await until(async () => (await coordinatorSaid("recheck_gate")).length === 1);
      const body = { failureId: (await pipelineRuns())[0]?.recheck?.failureId };
      await stopped(server, run.coordinatorAgentId);
      let next = "";
      const launch = actions.start.bind(actions);
      vi.spyOn(actions, "start").mockImplementationOnce(async (...args) => {
        const result =
          when === "before acceptance" ? await actions.wait((await launch(...args)).id) : undefined;
        next = await newWorkerChat(server, run.workspaceId);
        return result ?? launch(...args);
      });
      const request = (chat: string) =>
        asAgent(server, chat, run.workspaceId)("POST", `pipelines/${revised.id}/recheck`, body);
      await json(await request(run.coordinatorAgentId));
      await until(async () => (await pipelineRuns())[0]?.recheck?.failureId === body.failureId);
      expect(counterLines().filter((name) => name === "test")).toHaveLength(
        when === "before launch" ? 2 : 3,
      );
      await json(await request(run.coordinatorAgentId), 403);
      await json(await request(next));
      await untilLane("passed");
      await until(async () =>
        (await chat(server, next)).some((m) =>
          m.includes("deliberate recheck passed (intermittent)"),
        ),
      );
      expect(counterLines()).toEqual(["check", "test", "test", "test"]);
    },
  );

  it("makes one last fix after a REVISE, with no second reviewer and no approval", async () => {
    const { server, first, revise, untilLane, ofRole } = await passedLane("lastfix", {
      worker: [DONE, FIX, LAST_FIX],
      reviewer: [LOOKS_FINE, REVISE],
    });
    const reviewers = await ofRole("reviewer");

    await revise();
    await untilLane("passed");

    expect((await ofRole("reviewer")).length).toBe(reviewers.length + 1);
    expect(await ofRole("worker")).toEqual([first.workerAgentId]);
    expect(await openApprovals(server)).toEqual([]);
  });

  it("fails the lane on a red gate and tells the coordinator", async () => {
    const { revise, untilLane, coordinatorSaid } = await passedLane(
      "redgate",
      // The red gate gets one fix; the final gate run is still red.
      { worker: [DONE, FIX, FIX], reviewer: [LOOKS_FINE, APPROVE] },
      { check: "pass", test: "fail" },
    );

    await revise();
    await untilLane("failed");

    await until(async () => (await coordinatorSaid("failed its pipeline")).length === 1);
  });

  it("runs the lane's own pipeline with a new worker when its worker chat is closed", async () => {
    const { server, run, lane, first, revise, untilLane } = await passedLane("closed", {
      worker: [DONE, DONE],
      reviewer: [LOOKS_FINE, APPROVE],
    });
    // A chat that is still working refuses the close with 409.
    await until(
      async () =>
        (await server.request("POST", `/api/agents/${first.workerAgentId}/close`)).status === 200,
    );

    const revised = await revise();
    await untilLane("passed");

    expect(revised.pipelineId).toBe("rv");
    expect(revised.workerAgentId).toBeDefined();
    expect(revised.workerAgentId).not.toBe(first.workerAgentId);
    const gone = await deliveredWith(server, run.coordinatorAgentId, "worker chat is gone");
    expect(gone).toContain(`Lane "feature" (${lane.id})`);
    expect(gone).toContain('"rv"');
  });

  // The re-run on a new worker keeps the earlier tests too, not only the reuse revise.
  it("keeps the earlier regression tests for a new worker of a bug-fix lane", async () => {
    const { server, lane, first, revise, untilLane } = await passedLane(
      "closed-keeptests",
      { worker: [FIX_PROVED, FIX], reviewer: [LOOKS_FINE, APPROVE] },
      GREEN,
      { bugFix: true },
    );
    await artifacts.write(
      { scope: "workspace", id: lane.workspaceId as string },
      "proofs/day.md",
      "FAIL: the day cycle stalls\n",
    );
    await until(
      async () =>
        (await server.request("POST", `/api/agents/${first.workerAgentId}/close`)).status === 200,
    );

    const revised = await revise();
    await untilLane("passed");

    expect(revised.pipelineId).toBe("rv");
    expect(revised.workerAgentId).not.toBe(first.workerAgentId);
    expect(revised.tests).toEqual(first.tests);
  });

  describe("cutting a passed lane", () => {
    const CUT_ANSWERS = {
      summary: "Cut",
      responses: [
        { finding: 1, status: "fixed" },
        { finding: 2, status: "declined", reason: "the test guards the null check" },
      ],
    };

    it("gives the cuts to the lane's own worker with no review, runs the gates, and the lane merges after", async () => {
      const { server, run, coordinator, lane, first, newRun, untilLane, ofRole, coordinatorSaid } =
        await passedLane("cut", { worker: [DONE, CUT_ANSWERS], reviewer: [LOOKS_FINE] });
      const reviewers = await ofRole("reviewer");
      const gatesBefore = counterLines().length;

      const cutting = await runs.cutLane(coordinator, {
        laneId: lane.id,
        cuts: ["a.txt: drop the restating comment", "b.test.ts: remove the getter test"],
      });
      const cut = await newRun();
      await untilLane("passed");

      expect(cutting.state).toBe("running");
      expect(counterLines().slice(gatesBefore)).toEqual(["check", "test"]);
      expect(cut).toMatchObject({ pipelineId: "cut", workerAgentId: first.workerAgentId });
      expect(cut.turns[0]).toMatchObject({ kind: "task", agentId: first.workerAgentId });
      expect(await ofRole("worker")).toEqual([first.workerAgentId]);
      expect(await ofRole("reviewer")).toEqual(reviewers);
      expect((await laneOf(server, run.id, lane.id)).pipelineRunId).toBe(cut.id);
      await until(async () => (await coordinatorSaid("passed its pipeline")).length === 2);
      const message = (await coordinatorSaid("Cuts:")).join("\n");
      expect(message).toContain("- 1. a.txt: drop the restating comment. Done");
      expect(message).toContain(
        "- 2. b.test.ts: remove the getter test. Declined: the test guards the null check",
      );

      const workspace = await workspaceOf(server, lane.workspaceId as string);
      writeFileSync(join(workspace.path, "feature.txt"), "lane change\n");
      git(workspace.path, "add", ".");
      git(workspace.path, "commit", "-q", "-m", "change feature.txt");
      await runs.mergeLane(coordinator, { laneId: lane.id });
      await untilLane("merged");
    });

    it("fails the lane on a red gate after the cut, with no fix turn, so it cannot merge", async () => {
      const { coordinator, lane, newRun, untilLane, pipelineRuns } = await passedLane(
        "cut-red",
        {
          worker: [DONE, { summary: "Cut", responses: [{ finding: 1, status: "fixed" }] }],
          reviewer: [LOOKS_FINE],
        },
        { check: "pass", test: "fail" },
      );
      const gatesBefore = counterLines().length;

      await runs.cutLane(coordinator, { laneId: lane.id, cuts: ["a.txt: drop the comment"] });
      const started = await newRun();
      await untilLane("failed");
      const cut = (await pipelineRuns()).find((entry) => entry.id === started.id) as PipelineRun;

      expect(cut.state).toBe("failed");
      expect(counterLines().slice(gatesBefore)).toEqual(["check", "test"]);
      expect(cut.turns.map((turn) => turn.kind)).toEqual(["task"]);
      await expect(runs.mergeLane(coordinator, { laneId: lane.id })).rejects.toMatchObject({
        status: 409,
        code: "lane_not_mergeable",
      });
    });

    // The head read is held so that the revise is queued before the cut run exists; the cut then loses its
    // compare-and-set and is stopped, and that stop must not fail the revise.
    it("leaves a revise that won the race alone when its own cut run is stopped", async () => {
      const { run, coordinator, lane, writeFix, untilLane, coordinatorSaid } = await passedLane(
        "cut-race",
        { worker: [DONE, FIX, FIX], reviewer: [LOOKS_FINE, APPROVE] },
      );
      await until(async () => (await coordinatorSaid("passed its pipeline")).length === 1);
      await writeFix();
      const changes = projects.vcsFor(await projects.get(run.projectId)).changes;
      const head = changes?.head;
      if (!changes || !head) throw new Error("the project's VCS reads no head");
      const held: (() => void)[] = [];
      const hold = async (...args: Parameters<typeof head>) => {
        await new Promise<void>((release) => held.push(release));
        return head(...args);
      };
      const spy = vi
        .spyOn(changes, "head")
        .mockImplementationOnce(hold)
        .mockImplementationOnce(hold);

      const cutting = runs.cutLane(coordinator, {
        laneId: lane.id,
        cuts: ["a.txt: drop the comment"],
      });
      const refused = expect(cutting).rejects.toMatchObject({
        status: 409,
        code: "lane_not_passed",
      });
      await until(async () => held.length === 1);
      await runs.reviseLane(coordinator, { laneId: lane.id, brief: "briefs/fix.md" });
      await until(async () => held.length === 2);
      held[0]?.();
      await refused;
      held[1]?.();
      await untilLane("passed");

      expect(spy).toHaveBeenCalled();
    });

    it("refuses a lane that is not passed and leaves it as it was", async () => {
      const server = await start();
      const { projectId } = await project(server, "cut-running", GREEN);
      const { run, coordinator } = await createRun(server, projectId, "cut-running");
      const lane = await startLane(run, coordinator, "busy");
      await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");

      await expect(
        runs.cutLane(coordinator, { laneId: lane.id, cuts: ["a.txt: drop the comment"] }),
      ).rejects.toMatchObject({ status: 409, code: "lane_not_passed" });

      expect((await laneOf(server, run.id, lane.id)).state).toBe("running");
    });
  });

  describe("on a new model", () => {
    /** The value after --model in an agent's first launch. */
    const launchedModel = async (agentId: string) => {
      await until(() => launchOf(agentId) !== undefined);
      const argv = launchOf(agentId)?.argv ?? [];
      return argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : undefined;
    };

    it("runs the lane's own pipeline with a new worker on that model, in the same workspace", async () => {
      const { server, run, lane, first, revise, untilLane, coordinatorSaid } = await passedLane(
        "move",
        { worker: [DONE, DONE], reviewer: [LOOKS_FINE, APPROVE] },
      );

      const revised = await revise("fake/weak");
      await untilLane("passed");

      expect(revised.pipelineId).toBe("rv");
      expect(revised.workerAgentId).not.toBe(first.workerAgentId);
      expect(await launchedModel(revised.workerAgentId as string)).toBe("weak");
      expect(await laneOf(server, run.id, lane.id)).toMatchObject({
        workspaceId: lane.workspaceId,
        model: "fake/weak",
      });
      const moved = await deliveredWith(server, run.coordinatorAgentId, "fake/weak");
      expect(moved).toContain(`Lane "feature" (${lane.id})`);
      expect(moved).toContain('"rv"');
      expect(await coordinatorSaid("worker chat is gone")).toEqual([]);
    });

    it("refuses a model Pi cannot run with 400, names it, and leaves the lane alone", async () => {
      const { server, run, coordinator, lane, writeFix, pipelineRuns } = await passedLane(
        "unknown",
        { worker: [DONE], reviewer: [LOOKS_FINE] },
      );
      await writeFix();

      const refused = await asAgent(server, coordinator.agentId, run.workspaceId)(
        "POST",
        "lanes/revise",
        { laneId: lane.id, brief: "briefs/fix.md", model: "other/none" },
      );

      expect(refused.status).toBe(400);
      const { error } = (await refused.json()) as { error: { code: string; message: string } };
      expect(error.code).toBe("unknown_model");
      expect(error.message).toContain("other/none");
      expect((await laneOf(server, run.id, lane.id)).state).toBe("passed");
      expect((await pipelineRuns()).length).toBe(1);
    });

    it("files a lane-model approval for a model above the worker tier and waits; approve runs it", async () => {
      const { server, run, coordinator, lane, writeFix, newRun, untilLane, pipelineRuns } =
        await passedLane("tier", { worker: [DONE, DONE], reviewer: [LOOKS_FINE, APPROVE] });
      await writeFix();

      const sent = await runs.reviseLane(coordinator, {
        laneId: lane.id,
        brief: "briefs/fix.md",
        model: "fake/strong",
      });

      expect(sent.state).toBe("approval");
      const [approval] = await openApprovals(server);
      expect(approval).toMatchObject({ kind: "lane-model", subject: { laneId: lane.id } });
      expect(approval?.reason).toContain("fake/strong is tier heavy");
      expect((await pipelineRuns()).length).toBe(1);

      await json(
        await server.request("POST", `/api/attention/approvals/${approval?.id}/approve`, {}),
      );

      const revised = await newRun();
      await untilLane("passed");
      expect(revised.pipelineId).toBe("rv");
      expect(await launchedModel(revised.workerAgentId as string)).toBe("strong");
      expect(await laneOf(server, run.id, lane.id)).toMatchObject({
        workspaceId: lane.workspaceId,
        model: "fake/strong",
      });
    });

    it("fails the lane on a declined model, keeps its model, and tells the coordinator", async () => {
      const { server, run, coordinator, lane, writeFix, pipelineRuns } = await passedLane(
        "declined",
        { worker: [DONE], reviewer: [LOOKS_FINE] },
      );
      await writeFix();
      await runs.reviseLane(coordinator, {
        laneId: lane.id,
        brief: "briefs/fix.md",
        model: "fake/strong",
      });
      const [approval] = await openApprovals(server);

      await json(
        await server.request("POST", `/api/attention/approvals/${approval?.id}/decline`, {}),
      );

      const after = await laneOf(server, run.id, lane.id);
      expect(after.state).toBe("failed");
      expect(after.model).toBeUndefined();
      expect(after.message).toContain("fake/strong");
      const told = await deliveredWith(server, run.coordinatorAgentId, "failed its pipeline");
      expect(told).toContain("fake/strong");
      expect((await pipelineRuns()).length).toBe(1);
    });
  });
});
