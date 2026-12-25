import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ActionsKey } from "@pi-spore/mod-actions/server";
import type { JobView, ServerModule } from "@pi-spore/module-api";
import type { TestServer } from "@pi-spore/server-core/testing";
import type { ActionRun, Approval, PipelineRun, PipelineTurn } from "@pi-spore/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  config,
  DONE,
  FINDING,
  FIX,
  getRun,
  holdJobs,
  IMPLEMENT,
  kinds,
  LAST_FIX,
  LIMIT,
  modelOf,
  probe,
  REGRESSION,
  REVISE,
  ran,
  runUntil,
  said,
  scratch,
  scriptEnv,
  servers,
  setUp,
  stageAgent,
  start,
  startBugFix,
  startRun,
  TIERS,
  tearDown,
  untilEnded,
  untilState,
  userPipeline,
  withReview,
  workspace,
  writeTiers,
} from "./pipelines-testing.js";
import { asAgent, chat, json, until } from "./testing.js";

beforeEach(setUp);
afterEach(tearDown);

/** A workspace artifact, as a worker would have saved it. */
const saveArtifact = (server: TestServer, workspaceId: string, path: string, content: string) => {
  const file = join(server.paths.artifacts, "workspaces", workspaceId, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
};

const actionRuns = async (server: TestServer, workspaceId: string) =>
  (
    await json<{ runs: ActionRun[] }>(
      await server.request("GET", `/api/actions/workspaces/${workspaceId}/runs`),
    )
  ).runs;

/**
 * Starts `pipeline` in a fresh workspace whose actions run in `modes`, with the proof `adds` already saved. `bugFix`
 * starts a bug-fix run.
 */
async function startGates(
  server: TestServer,
  name: string,
  pipeline: string,
  modes: Record<string, string>,
  bugFix = false,
) {
  const { workspaceId } = await workspace(server, name, { config: config(modes) });
  saveArtifact(
    server,
    workspaceId,
    "proofs/adds.md",
    "Before fix: FAIL adds: expected 2 + 3 to equal 5, got 23\nWith fix: PASS adds\n",
  );
  userPipeline(server.paths.root, "p", pipeline);
  const { run } = await json<{ run: PipelineRun }>(
    await (bugFix ? startBugFix : startRun)(server, workspaceId),
    201,
  );
  return { workspaceId, runId: run.id };
}

describe("a gate stage", () => {
  const GATES = `${IMPLEMENT}\n[[stage]]\nname = "gates"\ngates = ["check", "test"]\nfail_first = "artifact"\n`;
  const reviewThenGates = `${withReview("rounds = 1", "fix_passes = 1")}\n[[stage]]\nname = "gates"\ngates = ["check"]\nfail_first = "artifact"\n`;

  it.each([
    {
      proofKind: "missing",
      proof: undefined,
      message: "missing fail-first proof for adds (proofs/adds.md)",
    },
    { proofKind: "empty", proof: "", message: "missing fail-first proof for adds" },
  ])(
    "fails a bug-fix run for a regression test's $proofKind proof, and starts no gate action",
    async (testCase) => {
      const server = await start({ env: scriptEnv({ worker: [REGRESSION] }) });
      const { workspaceId } = await workspace(server, "proof-check", {
        config: config({ check: "pass", test: "pass" }),
      });
      if (testCase.proof !== undefined)
        saveArtifact(server, workspaceId, "proofs/adds.md", testCase.proof);
      userPipeline(server.paths.root, "p", GATES);
      const { run } = await json<{ run: PipelineRun }>(await startBugFix(server, workspaceId), 201);

      await untilState(server, run.id, "failed");

      expect((await getRun(server, run.id)).message).toContain(testCase.message);
      expect(ran()).toEqual([]);
      expect(await actionRuns(server, workspaceId)).toEqual([]);
    },
  );

  // A run that fixes no observed bug needs no proof, even under fail_first = "artifact".
  it("passes a run that is not a bug fix whose tests have no proofs", async () => {
    const server = await start({
      env: {
        ...scriptEnv({ worker: [{ summary: "Done", tests: [{ name: "adds" }] }] }),
        PI_SPORE_REVIEWED_TASK: "inherited",
      },
    });
    const { workspaceId } = await workspace(server, "nobug", {
      config: config({ check: "pass", test: "pass" }),
    });
    userPipeline(server.paths.root, "p", GATES);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    const done = await untilEnded(server, run.id);
    expect([done.state, done.message]).toEqual(["passed", undefined]);
    expect(done.tests).toEqual([{ name: "adds" }]);
    expect((await stageAgent(server, done.workerAgentId as string)).reviewedTask).toBeUndefined();
    expect(ran()).toEqual(["check", "test"]);
  });

  it.each([
    { listed: "that lists no regression test", worker: DONE },
    { listed: "whose worker lists no tests at all", worker: { summary: "Done" } },
  ])("fails a bug-fix run $listed, and starts no gate action", async (testCase) => {
    const server = await start({ env: scriptEnv({ worker: [testCase.worker] }) });
    const { workspaceId, runId } = await startGates(
      server,
      "bug-gates",
      GATES,
      { check: "pass", test: "pass" },
      true,
    );

    const done = await untilEnded(server, runId);

    expect([done.state, done.message]).toEqual(["failed", "bug fix run lists no regression test"]);
    expect(ran()).toEqual([]);
    expect(await actionRuns(server, workspaceId)).toEqual([]);
  });

  it("passes a bug-fix run whose regression test is proven and whose other tests have no proofs", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [
          {
            summary: "Done",
            tests: [
              ...REGRESSION.tests,
              { name: "plain" },
              // A proof on a test that is not a regression test is never checked.
              { name: "extra", proof: "proofs/missing.md" },
            ],
          },
        ],
      }),
    });
    const { runId } = await startGates(
      server,
      "proven",
      GATES,
      { check: "pass", test: "pass" },
      true,
    );

    const done = await untilEnded(server, runId);

    expect([done.state, done.message]).toEqual(["passed", undefined]);
    expect(ran()).toEqual(["check", "test"]);
  });

  it("still needs the proof of a regression test that a later worker report leaves out", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [
          {
            summary: "Done",
            tests: [
              { name: "a", regression: true, proof: "proofs/a.md" },
              { name: "b", regression: true, proof: "proofs/b.md" },
            ],
          },
          {
            ...LAST_FIX,
            tests: [{ name: "a", regression: true, proof: "proofs/a.md" }],
          },
        ],
        reviewer: [{ summary: "Not yet", verdict: "revise", findings: [FINDING] }],
      }),
    });
    const { workspaceId } = await workspace(server, "dropped", {
      config: config({ check: "pass" }),
    });
    saveArtifact(server, workspaceId, "proofs/a.md", "FAIL: a\n");
    userPipeline(server.paths.root, "p", reviewThenGates);
    const { run } = await json<{ run: PipelineRun }>(await startBugFix(server, workspaceId), 201);

    await untilState(server, run.id, "failed");

    const done = await getRun(server, run.id);
    expect(kinds(done)).toEqual(["task1", "review1", "fix1"]);
    expect(done.message).toBe("missing fail-first proof for b (proofs/b.md)");
    expect(ran()).toEqual([]);
  });

  // Listing a regression test again as a plain test must not turn a red gate green.
  it("keeps a regression test's proof check when a later report lists it again as a plain test", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [
          {
            summary: "Done",
            tests: [
              { name: "a", regression: true, proof: "proofs/a.md" },
              { name: "b", regression: true, proof: "proofs/b.md" },
            ],
          },
          { ...LAST_FIX, tests: [{ name: "b" }] },
        ],
        reviewer: [{ summary: "Not yet", verdict: "revise", findings: [FINDING] }],
      }),
    });
    const { workspaceId } = await workspace(server, "relisted", {
      config: config({ check: "pass" }),
    });
    saveArtifact(server, workspaceId, "proofs/a.md", "FAIL: a\n");
    userPipeline(server.paths.root, "p", reviewThenGates);
    const { run } = await json<{ run: PipelineRun }>(await startBugFix(server, workspaceId), 201);

    const done = await untilEnded(server, run.id);

    expect([done.state, done.message]).toEqual([
      "failed",
      "missing fail-first proof for b (proofs/b.md)",
    ]);
    expect(kinds(done)).toEqual(["task1", "review1", "fix1"]);
    expect(ran()).toEqual([]);
  });

  it("passes the default shape: implement, review, adversarial, then each gate once with trigger pipeline", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE],
        reviewer: [{ summary: "Good", verdict: "approve" }],
        "adversarial-reviewer": [{ summary: "Solid", verdict: "approve" }],
      }),
    });
    writeTiers(server.paths.root, TIERS);
    const pipeline = `${IMPLEMENT}
[[stage]]
name = "review"
role = "reviewer"
model = "fake/strong"
rounds = 2

[[stage]]
name = "adversarial"
role = "adversarial-reviewer"
with_previous = true
model = "fake/unlisted"
min_strength_over = "implement"
rounds = 1
fix_passes = 1

[[stage]]
name = "gates"
gates = ["check", "test"]
fail_first = "artifact"
`;

    const { workspaceId, runId } = await startGates(server, "default", pipeline, {
      check: "pass",
      test: "pass",
    });
    await untilState(server, runId, "passed");

    expect(kinds(await getRun(server, runId))).toEqual(["task1", "review1", "review1"]);
    expect(ran()).toEqual(["check", "test"]);
    const runs = await actionRuns(server, workspaceId);
    expect(runs.map((run) => [run.action, run.trigger, run.status]).sort()).toEqual([
      ["check", "pipeline", "succeeded"],
      ["test", "pipeline", "succeeded"],
    ]);
  });

  it("tells the asking chat once that the run is blocked on a gate action config.toml lacks", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId, agentId, folder } = await workspace(server, "noaction", {
      config: config({ test: "pass" }),
    });
    saveArtifact(server, workspaceId, "proofs/adds.md", "FAIL: adds\n");
    userPipeline(server.paths.root, "p", GATES);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    await until(async () => (await getRun(server, run.id)).blocked !== undefined);

    const messages = async () =>
      (await chat(server, agentId)).filter(
        (line) => line.startsWith("user: ") && line.includes("is blocked at stage"),
      );
    await until(async () => (await messages()).length > 0);
    const [message] = await messages();
    expect(message).toContain(`Pipeline run ${run.id} on workspace "noaction" is blocked`);
    expect(message).toContain('stage "gates"');
    expect(message).toContain('no action "check"');
    expect(message).toContain(join(folder, ".pi-spore", "config.toml"));
    expect(message).toContain(`POST /api/pipelines/runs/${run.id}/retry`);
    expect(await messages()).toHaveLength(1);
  });

  it("ends the run failed with the log tail of the failing gate, and runs no later gate", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });

    const { runId } = await startGates(server, "failing", GATES, { check: "fail", test: "pass" });
    await untilState(server, runId, "failed");

    const run = await getRun(server, runId);
    expect(run.message).toContain("gate check failed");
    expect(run.message).toContain("gate output: boom");
    expect(ran()).toEqual(["check"]);
  });

  const failedGateCases = [
    {
      case: "lists the failed tests and keeps the clean log tail",
      configText: () => config({ check: "vitest-fail", test: "pass" }),
      check: (message: string) => {
        expect(message).toMatch(/^gate check failed\n/);
        expect(message).toContain(
          "2 tests failed:\nsrc/a.test.ts > adds > one\nsrc/b.test.ts > subtracts\n",
        );
        const listed = message.split("Log (last 4 KB):")[0] as string;
        expect(listed.split("src/a.test.ts > adds > one")).toHaveLength(2);
        expect(listed.split("src/b.test.ts > subtracts")).toHaveLength(2);
        expect(message).toContain("Log (last 4 KB):");
        expect(message).toContain("AssertionError: expected 1 to be 2");
      },
    },
    {
      case: "names a gate that cannot start",
      configText: () =>
        `[actions.check]\nrepeatable_test = true\nrun = ${JSON.stringify(["/nonexistent/\u001b[31mgate-tool\u001b[39m"])}\n\n${config({ test: "pass" })}`,
      check: (message: string) => {
        expect(message).toMatch(/^gate check failed\nCannot run /);
        expect(message).toContain("Cannot run /nonexistent/gate-tool");
      },
    },
  ];

  it.each(failedGateCases)(
    "ends the run failed with a message that has no color codes and $case",
    async (testCase) => {
      const server = await start({ env: scriptEnv({ worker: [DONE] }) });
      const { workspaceId } = await workspace(server, "failed-gate", {
        git: true,
        config: testCase.configText(),
      });
      saveArtifact(server, workspaceId, "proofs/adds.md", "FAIL: adds\n");
      userPipeline(server.paths.root, "p", GATES);
      const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

      await untilState(server, run.id, "failed");

      const { message } = await getRun(server, run.id);
      expect(message).not.toContain("\x1b");
      testCase.check(message as string);
      expect(await actionRuns(server, workspaceId)).toHaveLength(1);
    },
  );

  it("starts one new attempt for a gate action that a restart cut off, and the run passes", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({ worker: [DONE] });
    const first = await start({ home, env });
    const { workspaceId, folder } = await workspace(first, "restartgate", {
      git: true,
      config: `${config({ check: "pass", test: "hang-first" })}repeatable_test = true\n`,
    });
    saveArtifact(first, workspaceId, "proofs/adds.md", "FAIL: adds\n");
    userPipeline(home, "p", GATES);
    const { run } = await json<{ run: PipelineRun }>(await startRun(first, workspaceId), 201);
    await until(() => ran().length === 2);
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const dirty = join(folder, "changed-while-down");
    writeFileSync(dirty, "new work");
    const second = await start({ home, env, firstId: 1_000 });
    await until(async () => !!(await getRun(second, run.id)).blocked);
    expect(ran()).toEqual(["check", "test"]);
    expect(await actionRuns(second, workspaceId)).toHaveLength(2);
    rmSync(dirty);
    await json(await second.request("POST", `/api/pipelines/runs/${run.id}/retry`));
    await untilState(second, run.id, "passed");

    expect(ran()).toEqual(["check", "test", "test"]);
    const runs = await actionRuns(second, workspaceId);
    expect(runs.map((found) => [found.action, found.status]).sort()).toEqual([
      ["check", "succeeded"],
      ["test", "interrupted"],
      ["test", "succeeded"],
    ]);
  });

  it("starts no second action when a gate step runs again under the same key", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId, runId } = await startGates(server, "samekey", GATES, {
      check: "pass",
      test: "pass",
    });
    await untilState(server, runId, "passed");
    // A crash after the actions ended but before the stage moved on leaves this state: the job is on the await step
    // at the first gate of round 1. The test sets it by hand, since a real crash cannot be timed.
    server.store.run(
      "UPDATE pipelines_runs SET state = 'running', ended_at = NULL, message = NULL WHERE id = ?",
      runId,
    );
    const job = server.services.jobs
      .list({ kind: "pipelines.stage" })
      .find((found) => (found.subject as { stageIndex: number }).stageIndex === 1) as JobView;
    server.store.run(
      "UPDATE core_jobs SET state = 'waiting', step = 'await', checkpoint = ? WHERE id = ?",
      JSON.stringify({ round: 1, places: { gates: { gate: 0, attempt: 0 } } }),
      job.id,
    );

    await json(await server.request("POST", `/api/jobs/${job.id}/retry`));
    await untilState(server, runId, "passed");

    expect(ran()).toEqual(["check", "test"]);
    expect(await actionRuns(server, workspaceId)).toHaveLength(2);
  });

  it("waits with the error for an unknown action, and a retry after the fix runs it", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId, runId } = await startGates(server, "unknown", GATES, { check: "pass" });
    await until(async () => (await getRun(server, runId)).blocked !== undefined);

    expect((await getRun(server, runId)).blocked).toContain("test");
    expect(ran()).toEqual(["check"]);
    const folder = join(scratch, "unknown");
    writeFileSync(
      join(folder, ".pi-spore", "config.toml"),
      config({ check: "pass", test: "pass" }),
    );
    const job = server.services.jobs.list({ kind: "pipelines.stage", states: ["waiting"] })[0];
    await json(await server.request("POST", `/api/jobs/${job?.id}/retry`));
    await untilState(server, runId, "passed");

    expect(ran()).toEqual(["check", "test"]);
    expect(await actionRuns(server, workspaceId)).toHaveLength(2);
  });
});

describe("repeatable test gates", () => {
  const gates = `[[stage]]\nname = "gates"\ngates = ["check", "suite", "later"]`;
  const commands = (suite: string) =>
    `${config({ check: "pass", later: "pass", suite })}repeatable_test = true\n`;

  it("retries only the failed test during review, keeps the failure and runs the later gate", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE], reviewer: ["hang"] }) });
    const { workspaceId, agentId } = await workspace(server, "intermittent", {
      git: true,
      config: commands("fail-first"),
    });
    userPipeline(server.paths.root, "p", `${withReview()}\n${gates}\nwith_previous = true`);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(() => ran().includes("later"));
    const review = (await getRun(server, run.id)).turns[1] as PipelineTurn;
    expect(review.report).toBeUndefined();
    await json(
      await asAgent(server, review.agentId, workspaceId)("POST", "reports", {
        turn: review.id,
        summary: "Good",
        verdict: "approve",
      }),
    );
    const done = await untilEnded(server, run.id);
    expect(done.state).toBe("passed");
    expect(kinds(done)).toEqual(["task1", "review1"]);
    expect(ran()).toEqual(["check", "suite", "suite", "later"]);
    expect(done.gateRuns[0]?.attempts).toMatchObject([
      {
        action: "suite",
        status: "failed",
        exitCode: 1,
        retry: false,
        log: expect.stringContaining("gate output: boom"),
      },
      { action: "suite", status: "succeeded", exitCode: 0, retry: true },
    ]);
    const ending = () => said(server, agentId).find((m) => m.includes("ended passed"));
    await until(() => !!ending());
    expect(ending()).toContain("suite failed; automatic retry passed (intermittent)");
    expect(ending()).not.toContain("gate output: boom");
  });

  it("recovers a second failure and its red wait across restarts, then rechecks only that test", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({ worker: [DONE], reviewer: [{ summary: "Good", verdict: "approve" }] });
    const crash: ServerModule = {
      id: "cut-short",
      requires: ["actions"],
      core: false,
      setup(host) {
        const actions = host.use(ActionsKey);
        const start = actions.start.bind(actions);
        actions.start = async (...args) => {
          const run = await start(...args);
          if (args[3]?.repeat) {
            await actions.wait(run.id);
            throw new Error("Lost reply after the retry ended");
          }
          return run;
        };
      },
    };
    const first = await start({ home, env, extraModules: [crash] });
    const { workspaceId, agentId } = await workspace(first, "restart", {
      git: true,
      config: commands("fail-twice"),
    });
    userPipeline(home, "p", `${withReview()}\n${gates}`);
    const { run } = await json<{ run: PipelineRun }>(await startRun(first, workspaceId), 201);
    await until(async () => !!(await getRun(first, run.id)).blocked);
    expect(ran()).toEqual(["check", "suite", "suite"]);
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();
    const second = await start({ home, env, firstId: 1_000 });
    await json(await second.request("POST", `/api/pipelines/runs/${run.id}/retry`));
    await until(async () => !!(await getRun(second, run.id)).recheck);
    const waiting = await getRun(second, run.id);
    const body = { failureId: waiting.recheck?.failureId };
    expect(waiting).toMatchObject({
      state: "running",
      recheck: { stage: "gates", action: "suite" },
      gateRuns: [{ state: "failed" }],
    });
    await until(() => said(second, agentId).some((m) => m.includes("recheck_gate")));
    for (const action of ["retry", "fresh", "resume", "pause"])
      await json(await second.request("POST", `/api/pipelines/runs/${run.id}/${action}`), 409);
    const previous = servers.pop();
    await previous?.agents.manager().stopAll();
    previous?.server.close();
    const third = await start({ home, env, firstId: 2_000 });
    expect((await getRun(third, run.id)).recheck).toEqual(waiting.recheck);
    const path = `pipelines/${run.id}/recheck`;
    await json(
      await asAgent(third, waiting.workerAgentId as string, workspaceId)("POST", path, body),
      403,
    );
    const owner = asAgent(third, agentId, workspaceId);
    await json(await owner("POST", path, body));
    const done = await untilEnded(third, run.id);
    expect(done.state).toBe("passed");
    expect(kinds(done)).toEqual(["task1", "review1"]);
    expect(done.gateRuns[0]?.attempts).toMatchObject([
      { exitCode: 1, log: expect.stringContaining("boom") },
      { exitCode: 1, log: expect.stringContaining("boom"), runId: body.failureId },
      { exitCode: 0, recheck: true },
    ]);
    expect(ran()).toEqual(["check", "suite", "suite", "suite", "later"]);
    await until(() =>
      said(third, agentId).some((m) => m.includes("deliberate recheck passed (intermittent)")),
    );
    expect(said(third, agentId).some((m) => m.includes("recheck_gate"))).toBe(false);
  });

  it("shares one attempt between racing requests and fails on a third red without a fix", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ summary: "Good", verdict: "approve" }] }),
    });
    const { workspaceId, agentId } = await workspace(server, "persistent", {
      git: true,
      config: commands("vitest-fail"),
    });
    userPipeline(server.paths.root, "p", `${withReview()}\n${gates}\nwith_previous = true`);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => !!(await getRun(server, run.id)).recheck);
    const body = { failureId: (await getRun(server, run.id)).recheck?.failureId };
    const user = () => server.request("POST", `/api/pipelines/runs/${run.id}/recheck`, body);
    const responses = await Promise.all([
      user(),
      asAgent(server, agentId, workspaceId)("POST", `pipelines/${run.id}/recheck`, body),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    const done = await untilEnded(server, run.id);
    expect(done.state).toBe("failed");
    const attempts = done.gateRuns[0]?.attempts;
    expect(attempts?.map((a) => a.exitCode)).toEqual([1, 1, 1]);
    for (const { log } of attempts ?? []) expect(log).not.toContain("\u001b");
    expect(done.message).toContain(attempts?.at(-1)?.log);
    expect(kinds(done)).toEqual(["task1", "review1"]);
    await json(await user(), 409);
    expect(ran()).toEqual(["check", "suite", "suite", "suite"]);
  });

  it("sends a cancelled recheck through the ordinary red gate fix and final gates", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, FIX], reviewer: [{ summary: "Good", verdict: "approve" }] }),
    });
    const { workspaceId } = await workspace(server, "cancel-recheck", {
      git: true,
      config: `${commands("fail-twice")}exclusive = true\n${config({ holder: "hang-first" })}exclusive = true\n`,
    });
    userPipeline(server.paths.root, "p", `${withReview()}\n${gates}\nwith_previous = true`);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => !!(await getRun(server, run.id)).recheck);
    const { run: holder } = await json<{ run: ActionRun }>(
      await server.request("POST", `/api/actions/workspaces/${workspaceId}/runs`, {
        action: "holder",
      }),
      201,
    );
    await json(
      await server.request("POST", `/api/pipelines/runs/${run.id}/recheck`, {
        failureId: (await getRun(server, run.id)).recheck?.failureId,
      }),
    );
    const queued = async () =>
      (await actionRuns(server, workspaceId)).find(
        (a) => a.action === "suite" && a.status === "queued",
      );
    await until(async () => !!(await queued()));
    await json(await server.request("POST", `/api/actions/runs/${(await queued())?.id}/cancel`));
    await json(await server.request("POST", `/api/actions/runs/${holder.id}/cancel`));
    const done = await untilEnded(server, run.id);
    expect(done.state).toBe("passed");
    expect(kinds(done)).toEqual(["task1", "review1", "fix1"]);
    expect(done.gateRuns[0]?.attempts?.at(-1)).toMatchObject({
      recheck: true,
      status: "cancelled",
    });
    expect(ran().filter((name) => name !== "holder")).toEqual([
      "check",
      "suite",
      "suite",
      "check",
      "suite",
      "later",
    ]);
  });

  it("refuses changed definitions, a dirty tree and a different clean head without spending the recheck", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ summary: "Good", verdict: "approve" }] }),
    });
    const { workspaceId, folder } = await workspace(server, "stale", {
      git: true,
      config: commands("fail"),
    });
    const pipeline = `${withReview()}\n${gates}`;
    userPipeline(server.paths.root, "p", pipeline);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => !!(await getRun(server, run.id)).recheck);
    const body = { failureId: (await getRun(server, run.id)).recheck?.failureId };
    const refused = async () =>
      json(await server.request("POST", `/api/pipelines/runs/${run.id}/recheck`, body), 409);
    userPipeline(server.paths.root, "p", pipeline.replace("later", "extra"));
    await refused();
    userPipeline(server.paths.root, "p", pipeline);
    writeFileSync(join(folder, ".git/info/exclude"), ".pi-spore/config.local.toml\n");
    const local = join(folder, ".pi-spore/config.local.toml");
    writeFileSync(local, config({ check: "fail" }));
    await refused();
    rmSync(local);
    writeFileSync(join(folder, "a.txt"), "changed");
    await refused();
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "change"], {
      cwd: folder,
    });
    await refused();
    expect((await getRun(server, run.id)).recheck).toMatchObject(body);
    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/cancel`));
    expect(ran()).toEqual(["check", "suite", "suite"]);
  });

  it("keeps REVISE on the fix path and never offers a recheck for the unreviewed final fix", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, LAST_FIX], reviewer: [REVISE] }),
    });
    const { workspaceId } = await workspace(server, "unapproved", {
      git: true,
      config: commands("fail"),
    });
    userPipeline(
      server.paths.root,
      "p",
      `${withReview("fix_passes = 1")}\n${gates}\nwith_previous = true`,
    );
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    const done = await untilEnded(server, run.id);
    expect(done.state).toBe("failed");
    expect(kinds(done)).toEqual(["task1", "review1", "fix1"]);
    expect(ran()).toEqual(["check", "suite", "suite", "check", "suite", "suite"]);
  });

  it("does not infer approval for a gate-only pipeline", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId } = await workspace(server, "no-review", {
      git: true,
      config: commands("fail"),
    });
    userPipeline(server.paths.root, "p", `${IMPLEMENT}\n${gates}`);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    expect((await untilEnded(server, run.id)).state).toBe("failed");
    expect(ran()).toEqual(["check", "suite", "suite"]);
  });

  it("fails a queued test once when spawning throws before the process starts", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId } = await workspace(server, "queued-launch", {
      git: true,
      config: `${config({ holder: "hang-first" })}exclusive = true\n[actions.suite]\nrun = ${JSON.stringify([process.execPath, "\0"])}\nexclusive = true\nrepeatable_test = true\n`,
    });
    const { run: holder } = await json<{ run: ActionRun }>(
      await server.request("POST", `/api/actions/workspaces/${workspaceId}/runs`, {
        action: "holder",
      }),
      201,
    );
    userPipeline(
      server.paths.root,
      "p",
      `${IMPLEMENT}\n[[stage]]\nname = "gates"\ngates = ["suite"]`,
    );
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    const suite = async () =>
      (await actionRuns(server, workspaceId)).filter((a) => a.action === "suite");
    await until(async () => (await suite())[0]?.status === "queued");
    await json(await server.request("POST", `/api/actions/runs/${holder.id}/cancel`));
    const done = await untilEnded(server, run.id);
    expect(done.state).toBe("failed");
    const attempts = await suite();
    expect(attempts).toMatchObject([{ status: "failed", error: expect.any(String) }]);
    expect(attempts[0]?.exitCode).toBeUndefined();
    expect(done.gateRuns[0]?.attempts).toMatchObject([{ status: "failed", retry: false }]);
  });

  it("blocks a queued retry on changed work and runs it after restore without a red gate", async () => {
    const queue: ServerModule = {
      id: "queue-retry",
      requires: ["actions"],
      core: false,
      setup(host) {
        const actions = host.use(ActionsKey);
        const start = actions.start.bind(actions);
        let held = false;
        actions.start = async (...args) => {
          if (!held && args[3]?.repeat) {
            held = true;
            await start(args[0], "holder", "user");
          }
          return start(...args);
        };
      },
    };
    const server = await start({ env: scriptEnv({ worker: [DONE] }), extraModules: [queue] });
    const { workspaceId, folder } = await workspace(server, "queued", {
      git: true,
      config: `${commands("fail-first")}exclusive = true\n${config({ holder: "hang-first" })}exclusive = true\n`,
    });
    userPipeline(server.paths.root, "p", `${IMPLEMENT}\n${gates}`);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    const runs = () => actionRuns(server, workspaceId);
    await until(async () =>
      (await runs()).some((a) => a.action === "suite" && a.status === "queued"),
    );
    const holder = (await runs()).find((a) => a.action === "holder");
    const dirty = join(folder, "unreviewed");
    writeFileSync(dirty, "new work");
    await json(await server.request("POST", `/api/actions/runs/${holder?.id}/cancel`));
    await until(
      async () =>
        !!(await getRun(server, run.id)).blocked &&
        (await runs()).some((a) => a.status === "interrupted"),
    );
    expect(ran().filter((name) => name === "suite")).toHaveLength(1);
    rmSync(dirty);
    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/retry`));
    const done = await untilEnded(server, run.id);
    expect(done.state).toBe("passed");
    expect(done.gateRuns[0]?.attempts?.map((a) => a.status)).toEqual(["failed", "succeeded"]);
    expect(ran().filter((name) => name !== "holder")).toEqual(["check", "suite", "suite", "later"]);
  });

  it.each(["commit", "dirty file", "action override", "pipeline"])(
    "does not repeat a failed test after a changed %s, even on Retry",
    async (change) => {
      const mutate: ServerModule = {
        id: "mutate",
        requires: ["actions"],
        core: false,
        setup(host) {
          const actions = host.use(ActionsKey);
          const readLog = actions.readLog.bind(actions);
          actions.readLog = async (...args) => {
            const log = await readLog(...args);
            if (change === "commit") {
              execFileSync(
                "git",
                [
                  "-c",
                  "user.name=t",
                  "-c",
                  "user.email=t@t",
                  "commit",
                  "--allow-empty",
                  "-qm",
                  "other",
                ],
                { cwd: folder },
              );
            } else if (change === "dirty file") writeFileSync(join(folder, "new"), "changed");
            else if (change === "pipeline")
              userPipeline(host.home.root, "p", `${IMPLEMENT}\n${gates.replace("later", "extra")}`);
            else {
              writeFileSync(join(folder, ".git/info/exclude"), ".pi-spore/config.local.toml\n");
              writeFileSync(join(folder, ".pi-spore/config.local.toml"), config({ check: "fail" }));
            }
            return log;
          };
        },
      };
      const server = await start({ env: scriptEnv({ worker: [DONE] }), extraModules: [mutate] });
      const { workspaceId, folder } = await workspace(server, "changed", {
        git: true,
        config: commands("fail-first"),
      });
      userPipeline(server.paths.root, "p", `${IMPLEMENT}\n${gates}`);
      const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
      const blocked = () => until(async () => !!(await getRun(server, run.id)).blocked);
      await blocked();
      await json(await server.request("POST", `/api/pipelines/runs/${run.id}/retry`));
      await blocked();
      expect(ran()).toEqual(["check", "suite"]);
    },
  );
});

describe("gates in a parallel group", () => {
  const APPROVE = { summary: "Good", verdict: "approve" };
  /** A review stage with `review` keys, and a gate stage in its group. */
  const gated = (...review: string[]) =>
    `${withReview(...review)}\n[[stage]]\nname = "gates"\nwith_previous = true\ngates = ["check", "test"]\nfail_first = "artifact"\n`;
  const PASS = { check: "pass", test: "pass" };

  it("starts the gates before the reviewer reports", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE], reviewer: ["hang"] }) });

    const { runId } = await startGates(server, "early", gated(), PASS);
    await until(() => ran().length === 2);

    expect(ran()).toEqual(["check", "test"]);
    const review = (await getRun(server, runId)).turns.find((turn) => turn.kind === "review");
    expect(review).toBeDefined();
    expect(review?.report).toBeUndefined();
    const passed = [{ stage: "gates", round: 1, state: "passed" }];
    await until(async () => isDeepStrictEqual((await getRun(server, runId)).gateRuns, passed));
  });

  it("sends no Retry continue message when Pause lands while a gate is read, and sends it after Resume", async () => {
    // Holds the next gate start until `release`, so Pause can land while `await` reads the gates.
    let hold = false;
    let entered: () => void = () => {};
    let release: () => void = () => {};
    const holder: ServerModule = {
      id: "gate-holder",
      requires: ["actions"],
      core: false,
      setup(host) {
        const actions = host.use(ActionsKey);
        const real = actions.start.bind(actions);
        actions.start = async (...args) => {
          if (hold) {
            hold = false;
            entered();
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          }
          return real(...args);
        };
      },
    };
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ error: LIMIT }, APPROVE] }),
      extraModules: [holder],
    });
    const { workspaceId, runId } = await startGates(server, "pausegate", gated(), {
      check: "pass",
      test: "hang-first",
    });
    await until(async () => (await getRun(server, runId)).blocked !== undefined);
    const review = (await getRun(server, runId)).turns[1] as PipelineTurn;
    const continues = async () =>
      (await chat(server, review.agentId)).filter((message) =>
        message.startsWith("user: Your last turn failed: "),
      );
    const stageJob = () =>
      server.services.jobs.list({ kind: "pipelines.stage", key: workspaceId }).at(-1) as JobView;

    const held = new Promise<void>((resolve) => {
      entered = resolve;
    });
    // A stray wake may run the blocked step again; the hold must catch the step that Retry runs.
    await until(() => stageJob().state === "waiting");
    hold = true;
    await json(await server.request("POST", `/api/pipelines/runs/${runId}/retry`));
    await held;
    await json(await server.request("POST", `/api/pipelines/runs/${runId}/pause`));
    const before = stageJob().updatedAt;
    release();
    await until(() => stageJob().state === "waiting" && stageJob().updatedAt > before);

    expect(await continues()).toEqual([]);
    expect((await getRun(server, runId)).turns[1]?.attempts).toBeUndefined();

    await json(await server.request("POST", `/api/pipelines/runs/${runId}/resume`));
    await until(async () => (await getRun(server, runId)).turns[1]?.report !== undefined);

    expect((await getRun(server, runId)).turns[1]).toMatchObject({ id: review.id, attempts: 2 });
    expect(await continues()).toHaveLength(1);
  });

  it("shows a gate round as running while a gate action runs", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE], reviewer: ["hang"] }) });

    const { runId } = await startGates(server, "gaterunning", gated(), {
      check: "pass",
      test: "hang-first",
    });
    await until(() => ran().length === 2);

    expect((await getRun(server, runId)).gateRuns).toEqual([
      { stage: "gates", round: 1, state: "running" },
    ]);
  });

  it("passes when the reviewer approves and the gates are green, with one gate run", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE], reviewer: [APPROVE] }) });

    const { runId } = await startGates(server, "green", gated(), PASS);
    await untilState(server, runId, "passed");

    expect(kinds(await getRun(server, runId))).toEqual(["task1", "review1"]);
    expect(ran()).toEqual(["check", "test"]);
  });

  it("passes a bug fix with proof from an existing test and no new tests", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [{ ...REGRESSION, summary: "The existing adds test caught concatenation." }],
        reviewer: [APPROVE],
      }),
    });
    const { runId } = await startGates(server, "existing", gated(), PASS, true);
    const done = await untilEnded(server, runId);

    expect(done.state).toBe("passed");
    expect(done.tests).toEqual(REGRESSION.tests);
    expect(ran()).toEqual(["check", "test"]);
    const worker = (await chat(server, done.workerAgentId as string))[0];
    expect(worker).toContain("Use an existing test that reproduces it. If none does, add one.");
    const review = (await chat(server, (done.turns[1] as PipelineTurn).agentId))[0];
    expect(review).toContain("- adds (regression): proof proofs/adds.md");
    expect(review).toContain("the same test passing with it");
    expect(review).toContain("Reject unrelated or intermittent failures as proof.");
  });

  it("runs the gates again with round 2 after a REVISE and its fix", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, FIX], reviewer: [REVISE, APPROVE] }),
    });

    const { runId } = await startGates(
      server,
      "round2",
      gated("rounds = 2", "fix_passes = 1"),
      PASS,
    );
    await untilState(server, runId, "passed");

    const run = await getRun(server, runId);
    expect(kinds(run)).toEqual(["task1", "review1", "fix1", "review2"]);
    expect(ran()).toEqual(["check", "test", "check", "test"]);
    expect(run.gateRuns).toEqual([
      { stage: "gates", round: 1, state: "passed" },
      { stage: "gates", round: 2, state: "passed" },
    ]);
  });

  it("runs the gates once more, alone, after the last fix", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, LAST_FIX], reviewer: [REVISE] }),
    });

    const { runId } = await startGates(
      server,
      "finalgates",
      gated("rounds = 1", "fix_passes = 1"),
      PASS,
    );
    await untilState(server, runId, "passed");

    const run = await getRun(server, runId);
    expect(kinds(run)).toEqual(["task1", "review1", "fix1"]);
    expect(ran()).toEqual(["check", "test", "check", "test"]);
    expect(run.gateRuns).toEqual([
      { stage: "gates", round: 1, state: "passed" },
      { stage: "gates", round: 2, state: "passed" },
    ]);
  });

  it("resumes a gate run that a restart cut off, with one new attempt", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({ worker: [DONE], reviewer: [APPROVE] });
    const first = await start({ home, env });
    const { workspaceId } = await workspace(first, "grouprestartgate", {
      config: config({ check: "pass", test: "hang-first" }),
    });
    saveArtifact(first, workspaceId, "proofs/adds.md", "FAIL: adds\n");
    userPipeline(home, "p", gated());
    const { run } = await json<{ run: PipelineRun }>(await startRun(first, workspaceId), 201);
    await until(
      async () =>
        ran().length === 2 &&
        (await getRun(first, run.id)).turns.some(
          (turn) => turn.kind === "review" && turn.report !== undefined,
        ),
    );
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000 });
    await untilState(second, run.id, "passed");

    expect(ran()).toEqual(["check", "test", "test"]);
    const runs = await actionRuns(second, workspaceId);
    expect(runs.map((found) => [found.action, found.status]).sort()).toEqual([
      ["check", "succeeded"],
      ["test", "interrupted"],
      ["test", "succeeded"],
    ]);
  });

  it("runs two gate members of a group with no reviewer, and a red gate fails the run", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const pipeline = `${IMPLEMENT}\n[[stage]]\nname = "a"\ngates = ["check"]\n\n[[stage]]\nname = "b"\nwith_previous = true\ngates = ["test"]\n`;

    const { runId } = await startGates(server, "twogates", pipeline, {
      check: "fail",
      test: "pass",
    });
    await untilState(server, runId, "failed");

    expect([...ran()].sort()).toEqual(["check", "test"]);
    const run = await getRun(server, runId);
    expect(run.message).toMatch(/^gate check failed\n/);
    expect(run.gateRuns).toEqual([
      { stage: "a", round: 1, state: "failed" },
      { stage: "b", round: 1, state: "passed" },
    ]);
  });

  /** The run's one fix turn and the prompt its worker got. */
  const fixOf = async (server: TestServer, run: PipelineRun) => {
    const fixes = run.turns.filter((turn) => turn.kind === "fix");
    expect(fixes).toHaveLength(1);
    const fix = fixes[0] as PipelineTurn;
    const prompt = (await chat(server, fix.agentId)).find((message) =>
      message.includes(`Turn: ${fix.id}`),
    );
    return { fix, prompt: prompt ?? "" };
  };

  it("gives a red gate with an APPROVE review one fix whose prompt names the failed gate", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE, FIX], reviewer: [APPROVE] }) });

    const { workspaceId, runId } = await startGates(server, "redgate", gated(), {
      check: "fail-first",
      test: "pass",
    });
    await untilState(server, runId, "passed");

    const run = await getRun(server, runId);
    expect(kinds(run)).toEqual(["task1", "review1", "fix1"]);
    const { fix, prompt } = await fixOf(server, run);
    expect(fix.fixFor).toEqual(["gates"]);
    expect(prompt).toContain('The gates of stage "gates" failed.');
    expect(prompt).toContain("gate check failed");
    // The log tail stays out of the prompt; the log path leads the worker to the gate's output.
    expect(prompt).not.toContain("Log (last 4 KB):");
    const red = (await actionRuns(server, workspaceId)).find(
      (found) => found.action === "check" && found.status === "failed",
    ) as ActionRun;
    expect(prompt).toContain(`Log: ${red.logPath}`);
    expect(readFileSync(red.logPath, "utf8")).toContain("gate output: boom");
    expect(prompt).toContain(
      "This is the last fix: no review follows it. The gates run once more after it.",
    );
    expect(ran()).toEqual(["check", "check", "test"]);
    expect(run.gateRuns).toEqual([
      { stage: "gates", round: 1, state: "failed" },
      { stage: "gates", round: 2, state: "passed" },
    ]);
  });

  it("gives a REVISE and a red gate of one round one fix with both", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, LAST_FIX], reviewer: [REVISE] }),
    });

    const { runId } = await startGates(
      server,
      "reviseandred",
      gated("rounds = 1", "fix_passes = 1"),
      { check: "fail-first", test: "pass" },
    );
    await untilState(server, runId, "passed");

    const run = await getRun(server, runId);
    expect(kinds(run)).toEqual(["task1", "review1", "fix1"]);
    const { fix, prompt } = await fixOf(server, run);
    expect(fix.fixFor).toEqual(["review", "gates"]);
    expect(prompt).toContain('Stage "review":');
    expect(prompt).toContain("[important] Missing null check (a.txt:2)");
    expect(prompt).toContain('Stage "gates":');
    expect(prompt).toContain("gate check failed");
  });

  it("ends the run failed on a red final gate run, with no second fix", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE, FIX], reviewer: [APPROVE] }) });

    const { runId } = await startGates(server, "finalred", gated(), {
      check: "fail",
      test: "pass",
    });
    await untilState(server, runId, "failed");

    const run = await getRun(server, runId);
    expect(kinds(run)).toEqual(["task1", "review1", "fix1"]);
    expect(ran()).toEqual(["check", "check"]);
    expect(run.message).toMatch(/^gate check failed/);
  });

  it("gives a missing proof in a group the fix, and fails the run when the final gate run still misses it", async () => {
    const server = await start({
      env: scriptEnv({ worker: [REGRESSION, FIX], reviewer: [APPROVE] }),
    });
    const { workspaceId } = await workspace(server, "groupnoproof", { config: config(PASS) });
    userPipeline(server.paths.root, "p", gated());
    const { run: started } = await json<{ run: PipelineRun }>(
      await startBugFix(server, workspaceId),
      201,
    );

    await untilState(server, started.id, "failed");

    const run = await getRun(server, started.id);
    expect(kinds(run)).toEqual(["task1", "review1", "fix1"]);
    const { prompt } = await fixOf(server, run);
    expect(prompt).toContain("missing fail-first proof for adds (proofs/adds.md)");
    expect(run.message).toBe("missing fail-first proof for adds (proofs/adds.md)");
    expect(ran()).toEqual([]);
    expect(run.gateRuns).toEqual([
      { stage: "gates", round: 1, state: "failed" },
      { stage: "gates", round: 2, state: "failed" },
    ]);
  });

  it("keeps the red gate in the fix when the user accepts the round limit", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE, FIX], reviewer: [REVISE] }) });

    const { runId } = await startGates(server, "limitred", gated("rounds = 1"), {
      check: "fail-first",
      test: "pass",
    });
    await untilState(server, runId, "waiting_user");
    const { approvals } = await json<{ approvals: Approval[] }>(
      await server.request("GET", "/api/attention/approvals?state=open"),
    );
    const [approval] = approvals;
    expect(approval?.kind).toBe("pipeline-round-limit");
    expect(approval?.reason).toContain(
      'The red gates of stage "gates" go into the fix either way.',
    );
    await json(
      await server.request("POST", `/api/attention/approvals/${approval?.id}/approve`, {
        subject: { ...(approval?.subject as object), action: "accept" },
      }),
    );
    await untilState(server, runId, "passed");

    const run = await getRun(server, runId);
    expect(kinds(run)).toEqual(["task1", "review1", "fix1"]);
    const { fix, prompt } = await fixOf(server, run);
    expect(fix.fixFor).toEqual(["gates"]);
    expect(prompt).not.toContain("Missing null check");
  });
});

describe("the pipelines interface (start, afterRunEnded)", () => {
  const untilState = (server: TestServer, runId: string, state: PipelineRun["state"]) =>
    until(async () => (await getRun(server, runId)).state === state);

  it("starts a run that passes, and the listener sees it end once", async () => {
    const { module, ended, startThrough } = probe();
    const server = await start({ env: scriptEnv({ worker: [DONE] }), extraModules: [module] });
    const { workspaceId, agentId } = await workspace(server, "keystart");
    userPipeline(server.paths.root, "p", IMPLEMENT);

    const run = await startThrough(workspaceId, { pipeline: "p", brief: "Build the thing" });
    await untilState(server, run.id, "passed");

    expect(run).toMatchObject({ state: "running", askingAgentId: agentId });
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ id: run.id, state: "passed", endedAt: expect.any(Number) });
  });

  it("lists the workspace's runs newest first", async () => {
    const { module, startThrough, stopThrough, runsOfThrough } = probe();
    const server = await start({
      env: scriptEnv({ worker: ["hang", "hang"] }),
      extraModules: [module],
    });
    const { workspaceId } = await workspace(server, "keylist");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const first = await startThrough(workspaceId, { pipeline: "p", brief: "One" });
    stopThrough(first.id, "Stopped");
    const second = await startThrough(workspaceId, { pipeline: "p", brief: "Two" });

    expect(runsOfThrough(workspaceId).map((run) => [run.id, run.state])).toEqual([
      [second.id, "running"],
      [first.id, "stopped"],
    ]);
  });

  it("stops a running run with the given message and rejects a run that ended", async () => {
    const { module, ended, startThrough, stopThrough } = probe();
    const server = await start({
      env: scriptEnv({ worker: ["hang", "hang"] }),
      extraModules: [module],
    });
    const { workspaceId } = await workspace(server, "keystop");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const run = await startThrough(workspaceId, { pipeline: "p", brief: "Build the thing" });

    stopThrough(run.id, "Stopped by the coordinator");

    expect(await getRun(server, run.id)).toMatchObject({
      state: "stopped",
      message: "Stopped by the coordinator",
    });
    expect(ended).toHaveLength(1);
    expect(() => stopThrough(run.id, "again")).toThrow(/The run is stopped/);
    expect(() => stopThrough("missing", "x")).toThrow(/No pipeline run missing/);
  });

  it("reports a failed gate stage to the listener with its message", async () => {
    const { module, ended, startThrough } = probe();
    const server = await start({
      env: scriptEnv({ worker: [REGRESSION] }),
      extraModules: [module],
    });
    const { workspaceId } = await workspace(server, "keyfail");
    userPipeline(
      server.paths.root,
      "p",
      `${IMPLEMENT}\n[[stage]]\nname = "gates"\ngates = ["check"]\nfail_first = "artifact"\n`,
    );

    const run = await startThrough(workspaceId, {
      pipeline: "p",
      brief: "Build the thing",
      bugFix: true,
    });
    await untilState(server, run.id, "failed");

    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({
      id: run.id,
      state: "failed",
      message: "missing fail-first proof for adds (proofs/adds.md)",
    });
  });

  // `testsFrom` seeds the manifest, so a redo of a bug fix keeps the tests and proofs it already listed.
  it("starts with the tests of the run named by testsFrom, and refuses a run of another workspace", async () => {
    const { module, startThrough, runsOfThrough } = probe();
    const server = await start({
      env: scriptEnv({ worker: [REGRESSION, DONE] }),
      extraModules: [module],
    });
    const { workspaceId } = await workspace(server, "testsfrom");
    const { workspaceId: otherId } = await workspace(server, "testsfrom-other");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const first = await startThrough(workspaceId, {
      pipeline: "p",
      brief: "Fix the stall",
      bugFix: true,
    });
    await untilState(server, first.id, "passed");
    const proved = (await getRun(server, first.id)).tests;
    expect(proved).toEqual([{ name: "adds", regression: true, proof: "proofs/adds.md" }]);

    const redo = await startThrough(workspaceId, {
      pipeline: "p",
      brief: "Clean up the fix",
      bugFix: true,
      testsFrom: first.id,
    });
    await untilState(server, redo.id, "passed");

    expect(redo.tests).toEqual(proved);
    // A later report adds to the seeded manifest instead of replacing it.
    expect((await getRun(server, redo.id)).tests).toEqual(proved);

    await expect(
      startThrough(workspaceId, { pipeline: "p", brief: "No such run", testsFrom: "missing" }),
    ).rejects.toMatchObject({ status: 404, code: "run_not_found" });
    await expect(
      startThrough(otherId, { pipeline: "p", brief: "Elsewhere", testsFrom: first.id }),
    ).rejects.toMatchObject({ status: 404, code: "run_not_found" });
    expect(runsOfThrough(workspaceId).map((run) => run.id)).toEqual([redo.id, first.id]);
    expect(runsOfThrough(otherId)).toEqual([]);
  });

  it("runs the worker stage on the workerModel for this run only", async () => {
    const { module, startThrough } = probe();
    const server = await start({
      env: { ...scriptEnv({ worker: [DONE] }), FAKE_PI_MODELS: "fake/fake-1,fake/other-1" },
      extraModules: [module],
    });
    const { workspaceId } = await workspace(server, "keymodel");
    userPipeline(server.paths.root, "p", IMPLEMENT);

    const run = await startThrough(workspaceId, {
      pipeline: "p",
      brief: "Build the thing",
      workerModel: "fake/other-1",
    });
    await untilState(server, run.id, "passed");

    const { workerAgentId } = await getRun(server, run.id);
    const launched = readFileSync(join(scratch, "record.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string> })
      .find((entry) => entry.env.PI_SPORE_AGENT_ID === workerAgentId);
    const { argv } = launched as { argv: string[] };
    expect(argv.slice(argv.indexOf("--provider"), argv.indexOf("--provider") + 4)).toEqual([
      "--provider",
      "fake",
      "--model",
      "other-1",
    ]);
  });

  it("refuses a workerModel Pi cannot run, and takes spore/auto, which Pi need not list", async () => {
    const { module, startThrough, runsOfThrough } = probe();
    const server = await start({
      env: { ...scriptEnv({ worker: [DONE] }), FAKE_PI_MODELS: "fake/one" },
      extraModules: [module],
    });
    const { workspaceId } = await workspace(server, "unknownmodel");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const request = { pipeline: "p", brief: "Build the thing" };

    await expect(
      startThrough(workspaceId, { ...request, workerModel: "other/one" }),
    ).rejects.toMatchObject({
      status: 400,
      code: "unknown_model",
      message: expect.stringMatching(/other\/one[\s\S]*fake\/one/),
    });
    expect(runsOfThrough(workspaceId)).toEqual([]);

    const routed = await startThrough(workspaceId, { ...request, workerModel: "spore/auto" });
    await untilState(server, routed.id, "passed");
  });
});

describe("the polish turn", () => {
  const NIT = { severity: "minor", title: "Name the loop variable", file: "a.txt", line: 1 };
  const approveWith = (...findings: unknown[]) => ({
    summary: "Good",
    verdict: "approve",
    findings,
  });
  const SOLID = { summary: "Solid", verdict: "approve" };

  // The user's own pipeline files: their gates are a later stage, not in the review group.
  const USER_DEFAULT = `# The default pipeline
id = "default"

[[stage]]
name = "implement"
role = "worker"
tier = "route"

[[stage]]
name = "adversarial"
role = "adversarial-reviewer"
rounds = 2
fix_passes = 1
early_stop = "jev"

[[stage]]
name = "gates"
gates = ["check", "test"]
fail_first = "artifact"
`;
  const USER_LIGHT = `# A lighter pipeline for small, clear slices: no adversarial review.
id = "light"

[[stage]]
name = "implement"
role = "worker"
tier = "route"

[[stage]]
name = "reviewer"
role = "reviewer"
rounds = 1
fix_passes = 1
early_stop = "jev"
min_strength_over = "retired-worker"

[[stage]]
name = "gates"
gates = ["check", "test"]
fail_first = "artifact"
`;

  it("polishes the built-in default after approvals with a finding, then runs the grouped gates once more", async () => {
    const declined = {
      summary: "Declined the nit",
      responses: [{ finding: 1, status: "declined", reason: "The name is clear" }],
    };
    const server = await start({
      env: scriptEnv({
        worker: [DONE, declined],
        reviewer: [approveWith(NIT)],
        "adversarial-reviewer": [SOLID],
      }),
      roleDefaults: async (role) =>
        role === "reviewer" ? { provider: "fake", modelId: "strong" } : {},
    });
    writeTiers(server.paths.root, TIERS);
    const { workspaceId, agentId } = await workspace(server, "builtin", {
      config: config({ check: "pass", test: "pass" }),
    });

    const { run } = await json<{ run: PipelineRun }>(
      await startRun(server, workspaceId, "default"),
      201,
    );
    const done = await untilEnded(server, run.id);

    expect(done.state).toBe("passed");
    expect(kinds(done)).toEqual(["task1", "review1", "review1", "polish1"]);
    const polish = done.turns[3] as PipelineTurn;
    expect(polish.report?.responses).toEqual(declined.responses);
    const prompt = (await chat(server, polish.agentId)).find((message) =>
      message.includes(`Turn: ${polish.id}`),
    );
    expect(prompt).toContain('1. [minor] (stage "review") Name the loop variable (a.txt:1)');
    expect(ran()).toEqual(["check", "test", "check", "test"]);
    await until(() =>
      said(server, agentId).some((m) => m.startsWith("user: ") && m.includes("ended passed")),
    );
    const ended = said(server, agentId).filter(
      (m) => m.startsWith("user: ") && m.includes("ended passed"),
    );
    expect(ended).toHaveLength(1);
    expect(ended[0]).toContain('- Stage "review", round 1: approve');
    expect(ended[0]).toContain('- Stage "adversarial", round 1: approve');
    expect(ended[0]).toContain(
      "  - minor: Name the loop variable (a.txt:1). Declined: The name is clear",
    );
  });

  it.each([
    ["default", USER_DEFAULT, "adversarial-reviewer"],
    ["light", USER_LIGHT, "reviewer"],
  ])("polishes the user's %s pipeline before its gate stage runs", async (id, text, role) => {
    const fixed = { summary: "Fixed it", responses: [{ finding: 1, status: "fixed" }] };
    const server = await start({
      env: scriptEnv({ worker: [DONE, fixed], [role]: [approveWith(FINDING)] }),
    });
    const { workspaceId } = await workspace(server, `user-${id}`, {
      config: config({ check: "pass", test: "pass" }),
    });
    userPipeline(server.paths.root, id, text);

    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId, id), 201);
    const done = await untilEnded(server, run.id);

    expect(done.state).toBe("passed");
    expect(kinds(done)).toEqual(["task1", "review1", "polish1"]);
    const [task, review] = done.turns as [PipelineTurn, PipelineTurn];
    expect((await stageAgent(server, task.agentId)).reviewedTask).toBe(task.id);
    expect((await stageAgent(server, review.agentId)).reviewedTask).toBeUndefined();
    const polish = done.turns[2] as PipelineTurn;
    const gates = await actionRuns(server, workspaceId);
    expect(gates.map((gate) => gate.action).sort()).toEqual(["check", "test"]);
    expect(Math.min(...gates.map((gate) => gate.createdAt))).toBeGreaterThan(
      polish.reportedAt as number,
    );
  });

  it("starts no polish for an approval without findings, or with findings of a stage with polish off", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE],
        reviewer: [approveWith(FINDING)],
        "adversarial-reviewer": [SOLID],
      }),
    });
    const pipeline = `${withReview("polish = false")}\n[[stage]]\nname = "adversarial"\nrole = "adversarial-reviewer"\nwith_previous = true\n`;

    const { run } = await runUntil(server, "unpolished", pipeline, "passed");

    expect(kinds(run)).toEqual(["task1", "review1", "review1"]);
    expect((await stageAgent(server, run.workerAgentId as string)).reviewedTask).toBeUndefined();
  });

  it("refuses duplicate responses, and a polish report that leaves a finding out once, then takes the same report", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, "hang"], reviewer: [approveWith(FINDING, NIT)] }),
    });
    const { workspaceId } = await workspace(server, "missing");
    userPipeline(server.paths.root, "p", withReview());
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    const polishOf = async () =>
      (await getRun(server, run.id)).turns.find((turn) => turn.kind === "polish");
    await until(async () => (await polishOf()) !== undefined);
    const polish = (await polishOf()) as PipelineTurn;
    holdJobs(server);
    const worker = asAgent(server, polish.agentId, workspaceId);
    const body = {
      turn: polish.id,
      summary: "Fixed one",
      responses: [{ finding: 1, status: "fixed" }],
    };

    const twice = await worker("POST", "reports", {
      ...body,
      responses: [
        { finding: 1, status: "fixed" },
        { finding: 1, status: "declined", reason: "Not needed" },
      ],
    });
    const first = await worker("POST", "reports", body);
    const second = await worker("POST", "reports", body);

    expect(await twice.json()).toMatchObject({ error: { code: "bad_report" } });
    expect(first.status).toBe(409);
    expect(await first.json()).toEqual({
      error: {
        code: "missing_responses",
        message: `Give a response for each finding; missing: 2. Call report again with turn ${polish.id}.`,
      },
    });
    expect((await json<{ turn: PipelineTurn }>(second)).turn.report?.responses).toEqual(
      body.responses,
    );
  });

  it("has the last fix answer each finding, and tells the asking chat what it fixed and declined", async () => {
    const reviseTwice = {
      summary: "Two problems",
      verdict: "revise",
      findings: [FINDING, { ...FINDING, title: "Rewrite the module", file: "b.txt" }],
    };
    const answered = {
      summary: "Fixed one",
      responses: [
        { finding: 1, status: "fixed" },
        { finding: 2, status: "declined", reason: "Out of scope per the brief" },
      ],
    };
    const server = await start({
      env: scriptEnv({
        worker: [DONE, answered],
        reviewer: [reviseTwice],
        "adversarial-reviewer": [SOLID],
      }),
    });
    const { workspaceId, agentId } = await workspace(server, "lastfix-answers", {
      config: config({ check: "pass", test: "pass" }),
    });
    userPipeline(
      server.paths.root,
      "p",
      `${withReview("fix_passes = 1")}\n[[stage]]\nname = "gates"\nwith_previous = true\ngates = ["check"]\n\n[[stage]]\nname = "later"\nrole = "adversarial-reviewer"\n`,
    );

    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    const done = await untilEnded(server, run.id);

    expect(done.state).toBe("passed");
    expect(kinds(done)).toEqual(["task1", "review1", "fix1", "review1"]);
    const fix = done.turns[2] as PipelineTurn;
    expect(fix.report?.responses).toEqual(answered.responses);
    const prompt = (await chat(server, fix.agentId)).find((message) =>
      message.includes(`Turn: ${fix.id}`),
    );
    expect(prompt).toContain("2. [important] Rewrite the module (b.txt:2)");
    expect(prompt).toContain("and responses: one entry per finding number");
    await until(() =>
      said(server, agentId).some((m) => m.startsWith("user: ") && m.includes("ended passed")),
    );
    const ended = said(server, agentId).find(
      (m) => m.startsWith("user: ") && m.includes("ended passed"),
    );
    expect(ended).toContain('- Stage "later", round 1: approve');
    expect(ended).toContain("  - important: Missing null check (a.txt:2). Fixed");
    expect(ended).toContain(
      "  - important: Rewrite the module (b.txt:2). Declined: Out of scope per the brief",
    );
  });

  it("refuses responses on a fix that is not the last", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, "hang"], reviewer: [REVISE] }),
    });
    const { workspaceId } = await workspace(server, "early-fix");
    userPipeline(server.paths.root, "p", withReview("rounds = 2"));
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    const fixOf = async () =>
      (await getRun(server, run.id)).turns.find((turn) => turn.kind === "fix");
    await until(async () => (await fixOf()) !== undefined);
    const fix = (await fixOf()) as PipelineTurn;
    holdJobs(server);

    const response = await asAgent(server, fix.agentId, workspaceId)("POST", "reports", {
      turn: fix.id,
      summary: "Fixed",
      responses: [{ finding: 1, status: "fixed" }],
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "bad_report" } });
  });

  it("marks no finding as unanswered for a fix that was not the last when the run stops before the next review", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, FIX], reviewer: [REVISE] }),
    });
    const { workspaceId, agentId } = await workspace(server, "stopped-early");
    userPipeline(server.paths.root, "p", withReview("rounds = 2"));
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () =>
      (await getRun(server, run.id)).turns.some((turn) => turn.kind === "fix"),
    );
    const fix = (await getRun(server, run.id)).turns.find((turn) => turn.kind === "fix");
    holdJobs(server);
    await asAgent(server, fix?.agentId as string, workspaceId)("POST", "reports", {
      turn: fix?.id,
      summary: "Fixed",
    });

    await server.request("POST", `/api/pipelines/runs/${run.id}/cancel`);

    await until(() =>
      said(server, agentId).some((m) => m.startsWith("user: ") && m.includes("ended stopped")),
    );
    const ended = said(server, agentId).find(
      (m) => m.startsWith("user: ") && m.includes("ended stopped"),
    );
    expect(ended).toContain("  - important: Missing null check (a.txt:2)");
    expect(ended).not.toContain("No response");
  });

  it("fails the run when the grouped gates turn red after the polish, with no turn after it", async () => {
    const fixed = { summary: "Fixed it", responses: [{ finding: 1, status: "fixed" }] };
    const server = await start({
      env: scriptEnv({ worker: [DONE, fixed], reviewer: [approveWith(FINDING)] }),
    });
    const { workspaceId } = await workspace(server, "red-after", {
      config: config({ check: "pass-first" }),
    });
    userPipeline(
      server.paths.root,
      "p",
      `${withReview()}\n[[stage]]\nname = "gates"\nwith_previous = true\ngates = ["check"]\n`,
    );

    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    const done = await untilEnded(server, run.id);

    expect(done.state).toBe("failed");
    expect(done.message).toContain("gate output: boom");
    expect(kinds(done)).toEqual(["task1", "review1", "polish1"]);
    expect(ran()).toEqual(["check", "check"]);
  });

  it("gives a failed polish turn to a fresh worker on the worker stage's model, not the reviewer's", async () => {
    const fixed = { summary: "Fixed it", responses: [{ finding: 1, status: "fixed" }] };
    const server = await start({
      env: scriptEnv({ worker: [DONE, { error: LIMIT }, fixed], reviewer: [approveWith(FINDING)] }),
    });
    const { workspaceId } = await workspace(server, "fresh-polish");
    userPipeline(server.paths.root, "p", withReview('model = "fake/strong"'));
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);

    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/fresh`));
    const done = await untilEnded(server, run.id);

    expect(done.state).toBe("passed");
    expect(kinds(done)).toEqual(["task1", "review1", "polish1", "polish1"]);
    const fresh = done.turns[3] as PipelineTurn;
    expect(fresh).toMatchObject({ attempts: 2, report: { responses: fixed.responses } });
    expect(modelOf(fresh.agentId)).toBe("spore/auto");
    expect((await chat(server, fresh.agentId)).find((m) => m.startsWith("user: "))).toContain(
      "The reviewers approved. These findings are optional.",
    );
  });
});
