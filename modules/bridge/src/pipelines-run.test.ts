import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JobView } from "@pi-spore/module-api";
import type { TestServer } from "@pi-spore/server-core/testing";
import type {
  Approval,
  BridgeArtifactFile,
  PipelineEvent,
  PipelineList,
  PipelineRun,
  PipelineTurn,
} from "@pi-spore/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DONE,
  FINDING,
  FIX,
  getRun,
  holdJobs,
  IMPLEMENT,
  kinds,
  LAST_FIX,
  modelOf,
  REGRESSION,
  REVISE,
  runUntil,
  said,
  scratch,
  scriptEnv,
  servers,
  setUp,
  stageAgent,
  start,
  startAndWork,
  startBugFix,
  startRun,
  TIERS,
  tearDown,
  userPipeline,
  withReview,
  workspace,
  writeTiers,
} from "./pipelines-testing.js";
import { asAgent, chat, json, until } from "./testing.js";

beforeEach(setUp);
afterEach(tearDown);

/**
 * What a worker leaves in a git workspace: a commit that adds a file, then one that edits a tracked file and adds a
 * new one. A run with uncommitted files blocks, so the worker commits everything.
 */
function workerChange(folder: string) {
  const commit = (...paths: string[]) => {
    execFileSync("git", ["add", ...paths], { cwd: folder });
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "work"],
      { cwd: folder },
    );
  };
  writeFileSync(join(folder, "committed.txt"), "committed line\n");
  commit("committed.txt");
  writeFileSync(join(folder, "a.txt"), "one\nedited line\n");
  writeFileSync(join(folder, "new.txt"), "new line\n");
  commit("a.txt", "new.txt");
}

describe("a pipeline run", () => {
  it("stores the file's hash and stages, and a later edit does not change the run", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId } = await workspace(server, "stored");
    const path = userPipeline(server.paths.root, "p", IMPLEMENT);

    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    userPipeline(server.paths.root, "p", `${IMPLEMENT}\n# edited\n`);

    expect(run).toMatchObject({
      pipelineId: "p",
      source: "user",
      path,
      hash: createHash("sha256").update(IMPLEMENT).digest("hex"),
      stages: [{ name: "implement", role: "worker", tier: "route" }],
      state: "running",
      brief: "Build the thing",
    });
    expect(await getRun(server, run.id)).toMatchObject({ hash: run.hash, stages: run.stages });
    const listed = await json<PipelineList>(
      await server.request("GET", `/api/pipelines/workspaces/${workspaceId}`),
    );
    expect(listed.pipelines.find((entry) => entry.id === "p")?.hash).not.toBe(run.hash);
  });

  it("runs the implement stage on a worker stage agent on spore/auto until it reports, then passes", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId, agentId } = await workspace(server, "implement");
    userPipeline(server.paths.root, "p", IMPLEMENT);

    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const done = await getRun(server, run.id);
    const turn = done.turns[0] as PipelineTurn;
    expect(done).toMatchObject({
      askingAgentId: agentId,
      tests: [{ name: "adds", proof: "proofs/adds.md" }],
      turns: [{ stage: "implement", kind: "task", role: "worker", agentId: done.workerAgentId }],
    });
    expect(turn.report).toEqual({ ...DONE, turn: turn.id });
    const worker = await json<{ agent: { role: string; kind: string } }>(
      await server.request("GET", `/api/agents/${done.workerAgentId}`),
    );
    expect(worker.agent).toMatchObject({ role: "worker", kind: "stage" });
    const launched = readFileSync(join(scratch, "record.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string> })
      .find((entry) => entry.env.PI_SPORE_AGENT_ID === done.workerAgentId);
    const { argv } = launched as { argv: string[] };
    expect(argv.slice(argv.indexOf("--provider"), argv.indexOf("--provider") + 4)).toEqual([
      "--provider",
      "spore",
      "--model",
      "auto",
    ]);
    const brief = await json<BridgeArtifactFile>(
      await asAgent(
        server,
        agentId,
        workspaceId,
      )("GET", `artifacts/file?scope=workspace&path=pipelines/${run.id}/brief.md`),
    );
    expect(brief.content).toBe("Build the thing");
    const prompt = (await chat(server, done.workerAgentId as string))[0];
    expect(prompt).toContain(`\nTurn: ${turn.id}\n`);
  });

  it("puts the brief's text and its artifact path in the worker's first message", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId } = await workspace(server, "inline");
    userPipeline(server.paths.root, "p", IMPLEMENT);

    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const prompt = (await chat(server, (await getRun(server, run.id)).workerAgentId as string))[0];
    expect(prompt).toContain(`pipelines/${run.id}/brief.md`);
    expect(prompt).toContain("## Brief\n\nBuild the thing");
  });

  // A bug fix's regression test needs a proof, made before the fix or with it reverted; other runs ask for none.
  it.each([
    { kind: "a bug fix", bugFix: true },
    { kind: "a run that is not a bug fix", bugFix: false },
  ])("asks the task prompt of $kind for what its proofs need", async (testCase) => {
    const server = await start({
      env: scriptEnv({ worker: [testCase.bugFix ? REGRESSION : DONE] }),
    });
    const { workspaceId } = await workspace(server, "proof-task");
    userPipeline(server.paths.root, "p", IMPLEMENT);

    const { run } = await json<{ run: PipelineRun }>(
      await (testCase.bugFix ? startBugFix : startRun)(server, workspaceId),
      201,
    );
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const prompt = (await chat(server, (await getRun(server, run.id)).workerAgentId as string))[0];
    if (testCase.bugFix) {
      expect(prompt).toContain("This run fixes an observed bug.");
      expect(prompt).toContain("regression: true");
      expect(prompt).toContain("run it before the fix");
      expect(prompt).toContain("with the fix reverted on purpose and then restored");
      expect(prompt).toContain("as a workspace artifact");
      expect(prompt).not.toContain("Write each new test first");
    } else {
      expect(prompt).toContain("one entry for each test you added, with its name.");
      expect(prompt).toContain("This run is not a bug fix: a test needs no fail-first proof.");
      expect(prompt).not.toContain("prove it can fail");
      expect(prompt).not.toContain("regression: true");
    }
  });

  it("keeps the route the worker ran on, taking only the record of its own agent", async () => {
    const home = join(scratch, "fake-home");
    const routing = { route: "local", model: "strata/qwen", reasons: ["bounded", "free quota"] };
    // A newer record for another agent must not be taken.
    const other = { route: "cloud", model: "other/model", reasons: ["x"], agentId: "someone-else" };
    // The fake Pi is not told the home, so the test gives it the server's.
    const server = await start({
      home,
      env: {
        ...scriptEnv({ worker: [{ ...DONE, routing: [routing, other] }] }),
        FAKE_PI_HOME: home,
      },
    });
    const { workspaceId } = await workspace(server, "routed");
    userPipeline(server.paths.root, "p", IMPLEMENT);

    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    expect((await getRun(server, run.id)).turns[0]?.routing).toEqual(routing);
  });

  it("answers 409 pipeline_running for a second start while a run is running", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId } = await workspace(server, "twice");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    await json(await startRun(server, workspaceId), 201);

    const second = await startRun(server, workspaceId);

    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: { code: "pipeline_running" } });
  });

  // A run started with bugFix false, or without it, is not a bug fix; a bugFix that is not a boolean is refused.
  it("takes bugFix false as a run that is not a bug fix, and refuses a bugFix that is not a boolean", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId } = await workspace(server, "bugfixfalse");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const startWith = (bugFix: unknown) =>
      server.request("POST", `/api/pipelines/workspaces/${workspaceId}/runs`, {
        pipeline: "p",
        brief: "Build the thing",
        bugFix,
      });

    const refused = await startWith("yes");
    const { run } = await json<{ run: PipelineRun }>(await startWith(false), 201);

    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { code: "invalid_request" } });
    expect("bugFix" in run).toBe(false);
  });

  it("carries an optional slice name on the run", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId } = await workspace(server, "named");
    userPipeline(server.paths.root, "p", IMPLEMENT);

    const { run } = await json<{ run: PipelineRun }>(
      await server.request("POST", `/api/pipelines/workspaces/${workspaceId}/runs`, {
        pipeline: "p",
        brief: "Build the thing",
        name: "push_line tool",
      }),
      201,
    );

    expect(run.name).toBe("push_line tool");
    expect((await getRun(server, run.id)).name).toBe("push_line tool");
  });

  it("stops a run on cancel and then takes a new run", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang", "hang"] }) });
    const { workspaceId } = await workspace(server, "cancel");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    const stopped = await json<{ run: PipelineRun }>(
      await server.request("POST", `/api/pipelines/runs/${run.id}/cancel`),
    );

    expect(stopped.run.state).toBe("stopped");
    await json(await startRun(server, workspaceId), 201);
  });
});

describe("report rules", () => {
  /** A run that waits on its worker, and the callers for it. */
  async function waiting(name: string) {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId, agentId } = await workspace(server, name);
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { runId, workerId } = await startAndWork(server, workspaceId);
    const turn = (await getRun(server, runId)).turns[0] as PipelineTurn;
    return {
      server,
      workspaceId,
      runId,
      turn,
      worker: asAgent(server, workerId, workspaceId),
      other: asAgent(server, agentId, workspaceId),
    };
  }

  it("refuses another agent's report with 403", async () => {
    const { other, turn } = await waiting("forbidden");

    const response = await other("POST", "reports", { turn: turn.id, summary: "Mine" });

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "not_your_turn" } });
  });

  it("answers 404 for an unknown turn", async () => {
    const { worker } = await waiting("unknown");

    const response = await worker("POST", "reports", { turn: "nope", summary: "x" });

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "turn_not_found" } });
  });

  it("refuses a worker report with a verdict, or with responses on a task turn, with 400", async () => {
    const { worker, turn } = await waiting("verdict");

    const response = await worker("POST", "reports", {
      turn: turn.id,
      summary: "Fine",
      verdict: "approve",
    });
    const responses = await worker("POST", "reports", {
      turn: turn.id,
      summary: "F",
      responses: [],
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "bad_report" } });
    expect(await responses.json()).toMatchObject({ error: { code: "bad_report" } });
    const inspection = await worker("POST", "reports", {
      turn: turn.id,
      summary: "Fine",
      inspectedOmissions: "0".repeat(64),
    });
    expect(await inspection.json()).toMatchObject({ error: { code: "bad_report" } });
  });

  // A regression test without a proof is refused by name; a proof on any other test is taken.
  it("refuses a regression test with no proof with 400, and takes a proof on another test", async () => {
    const { server, worker, runId, turn } = await waiting("regression");
    holdJobs(server);

    const unproven = await worker("POST", "reports", {
      turn: turn.id,
      summary: "Fixed",
      tests: [{ name: "plain" }, { name: "repro", regression: true }],
    });
    const proven = await worker("POST", "reports", {
      turn: turn.id,
      summary: "Done",
      tests: [{ name: "plain", proof: "proofs/plain.md" }],
    });

    expect(unproven.status).toBe(400);
    expect(await unproven.json()).toMatchObject({
      error: { code: "bad_report", message: "A regression test needs a proof: repro" },
    });
    expect(proven.status).toBe(200);
    expect((await getRun(server, runId)).tests).toEqual([
      { name: "plain", proof: "proofs/plain.md" },
    ]);
  });

  // A later report must not turn a regression test into a plain one, or drop its proof.
  it("keeps a regression test and its proof when a later report lists it again without them", async () => {
    const { server, worker, runId, turn } = await waiting("keepregression");
    holdJobs(server);
    await json(
      await worker("POST", "reports", {
        turn: turn.id,
        summary: "One",
        tests: [{ name: "b", regression: true, proof: "proofs/b.md" }, { name: "c" }],
      }),
    );
    server.store.run(
      `INSERT INTO pipelines_turns (id, run_id, stage_index, stage, round, kind, role, agent_id, created_at)
       VALUES ('fix-turn', ?, 0, 'implement', 1, 'fix', 'worker', ?, ?)`,
      runId,
      turn.agentId,
      server.services.now(),
    );

    await json(
      await worker("POST", "reports", {
        turn: "fix-turn",
        summary: "Two",
        tests: [
          { name: "b" },
          { name: "b", regression: false },
          { name: "c", proof: "proofs/c.md" },
        ],
      }),
    );

    expect((await getRun(server, runId)).tests).toEqual([
      { name: "b", regression: true, proof: "proofs/b.md" },
      { name: "c", proof: "proofs/c.md" },
    ]);
  });

  it("returns the stored turn for a repeat", async () => {
    const { server, worker, turn } = await waiting("repeat");
    holdJobs(server);

    const first = await json<{ turn: PipelineTurn }>(
      await worker("POST", "reports", { turn: turn.id, summary: "First" }),
    );
    const again = await json<{ turn: PipelineTurn }>(
      await worker("POST", "reports", { turn: turn.id, summary: "Second" }),
    );

    expect(first.turn.report?.summary).toBe("First");
    expect(again.turn).toEqual(first.turn);
  });

  it("answers 409 turn_closed for a report on an older turn", async () => {
    const { server, worker, runId, turn } = await waiting("closed");
    holdJobs(server);
    server.store.run(
      `INSERT INTO pipelines_turns (id, run_id, stage_index, stage, round, kind, role, agent_id, created_at)
       VALUES ('later', ?, 0, 'implement', 1, 'fix', 'worker', ?, ?)`,
      runId,
      turn.agentId,
      server.services.now(),
    );

    const response = await worker("POST", "reports", { turn: turn.id, summary: "Late" });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "turn_closed" } });
  });

  it("answers 409 run_ended for a report after the run was stopped", async () => {
    const { server, worker, runId, turn } = await waiting("ended");
    await json(await server.request("POST", `/api/pipelines/runs/${runId}/cancel`));

    const response = await worker("POST", "reports", { turn: turn.id, summary: "Too late" });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "run_ended" } });
  });

  it("keeps every test in the manifest when a later report lists others", async () => {
    const { server, worker, runId, turn } = await waiting("manifest");
    holdJobs(server);
    await json(
      await worker("POST", "reports", {
        turn: turn.id,
        summary: "One",
        tests: [
          { name: "a", proof: "proofs/a1.md" },
          { name: "b", proof: "proofs/b.md" },
        ],
      }),
    );
    server.store.run(
      `INSERT INTO pipelines_turns (id, run_id, stage_index, stage, round, kind, role, agent_id, created_at)
       VALUES ('fix-turn', ?, 0, 'implement', 1, 'fix', 'worker', ?, ?)`,
      runId,
      turn.agentId,
      server.services.now(),
    );

    await json(
      await worker("POST", "reports", {
        turn: "fix-turn",
        summary: "Two",
        tests: [{ name: "a", proof: "proofs/a2.md" }],
      }),
    );

    expect((await getRun(server, runId)).tests).toEqual([
      { name: "a", proof: "proofs/a2.md" },
      { name: "b", proof: "proofs/b.md" },
    ]);
  });
});

describe("a restart in the middle of a stage", () => {
  it("tells the worker once, and the run passes when it reports", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({ worker: ["hang", { summary: "Done after restart" }] });
    const first = await start({ home, env });
    const { workspaceId } = await workspace(first, "restart");
    userPipeline(home, "p", IMPLEMENT);
    const { runId, workerId } = await startAndWork(first, workspaceId);
    const turn = (await getRun(first, runId)).turns[0] as PipelineTurn;
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000 });
    await until(async () => (await getRun(second, runId)).state === "passed");

    const restarted = `user: pi-spore restarted while you worked. Continue, then call report with this turn.\n\nTurn: ${turn.id}`;
    expect((await chat(second, workerId)).filter((message) => message === restarted)).toHaveLength(
      1,
    );
    expect((await getRun(second, runId)).turns[0]?.report?.summary).toBe("Done after restart");
  });
});

describe("a review stage", () => {
  it("sends a REVISE to the same worker, then a fresh reviewer runs round 2, and APPROVE passes", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, FIX],
        reviewer: [
          { summary: "Not yet", verdict: "revise", findings: [FINDING] },
          { summary: "Good", verdict: "approve" },
        ],
      }),
    });

    const { run } = await runUntil(server, "revise", withReview("rounds = 2"), "passed");

    expect(kinds(run)).toEqual(["task1", "review1", "fix1", "review2"]);
    const [task, first, fix, second] = run.turns as [
      PipelineTurn,
      PipelineTurn,
      PipelineTurn,
      PipelineTurn,
    ];
    expect(fix.agentId).toBe(task.agentId);
    expect(second.agentId).not.toBe(first.agentId);
    const prompt = (await chat(server, task.agentId)).find((message) =>
      message.includes(`Turn: ${fix.id}`),
    );
    expect(prompt).toContain("[important] Missing null check (a.txt:2)");
    expect(prompt).toContain("Reviewer summary: Not yet");
    const [one, two] = await Promise.all([
      stageAgent(server, first.agentId),
      stageAgent(server, second.agentId),
    ]);
    expect(one.agent).toMatchObject({ role: "reviewer", kind: "stage", title: "Review 1" });
    expect(two.agent).toMatchObject({ role: "reviewer", kind: "stage", title: "Review 2" });
    expect(one.tools).not.toMatch(/bash|edit|write/);
  });

  it("titles the stage chats with the slice name when the run has one", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ summary: "Good", verdict: "approve" }] }),
    });
    const { workspaceId } = await workspace(server, "named-titles");
    userPipeline(server.paths.root, "p", withReview());
    const { run: started } = await json<{ run: PipelineRun }>(
      await server.request("POST", `/api/pipelines/workspaces/${workspaceId}/runs`, {
        pipeline: "p",
        brief: "Build the thing",
        name: "push_line tool",
      }),
      201,
    );
    await until(async () => (await getRun(server, started.id)).state === "passed");

    const run = await getRun(server, started.id);
    const [task, review] = run.turns as [PipelineTurn, PipelineTurn];
    expect((await stageAgent(server, task.agentId)).agent.title).toBe("push_line tool - implement");
    expect((await stageAgent(server, review.agentId)).agent.title).toBe(
      "push_line tool - Review 1",
    );
  });

  it("tells the round 2 reviewer what round 1 found and when to answer revise", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, FIX],
        reviewer: [
          { summary: "Not yet", verdict: "revise", findings: [FINDING] },
          { summary: "Good", verdict: "approve" },
        ],
      }),
    });
    const { run } = await runUntil(server, "converge", withReview("rounds = 2"), "passed");

    const [first, second] = [run.turns[1], run.turns[3]] as [PipelineTurn, PipelineTurn];
    const round1 = (await chat(server, first.agentId))[0] as string;
    const round2 = (await chat(server, second.agentId))[0] as string;
    expect(round1).not.toContain("Answer revise only");
    expect(round2).toContain("Round 1 reviewer summary: Not yet");
    expect(round2).toContain("Round 1 findings:\n1. [important] Missing null check (a.txt:2)");
    expect(round2).toContain("The worker's fix report: Fixed the findings");
    expect(round2).toContain("First check that each earlier finding is fixed.");
    expect(round2.split("\n").some((line) => line.startsWith("Answer revise only"))).toBe(true);
    expect(round2).toContain("A new finding that round 1 could have raised is important at most");
  });

  it("gives the round 1 reviewer the brief, the diff, the tests, and the worker's report", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [
          { summary: "Done", tests: [...REGRESSION.tests, { name: "plain" }] },
          { summary: "Done", tests: [{ name: "plain" }] },
        ],
        reviewer: [
          { summary: "Good", verdict: "approve" },
          { summary: "Good", verdict: "approve" },
        ],
      }),
    });
    const { workspaceId, agentId, folder } = await workspace(server, "review-prompt", {
      git: true,
    });
    workerChange(folder);
    writeFileSync(join(folder, "x.test.ts"), "test one\ntest two\n");
    execFileSync("git", ["add", "x.test.ts"], { cwd: folder });
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "test"],
      { cwd: folder },
    );
    userPipeline(server.paths.root, "p", withReview());

    const { run: bugStarted } = await json<{ run: PipelineRun }>(
      await startBugFix(server, workspaceId),
      201,
    );
    await until(async () => (await getRun(server, bugStarted.id)).state === "passed");
    const bug = await getRun(server, bugStarted.id);
    const bugTurn = bug.turns[1] as PipelineTurn;
    const bugPrompt = (await chat(server, bugTurn.agentId))[0];
    expect(bugPrompt).toContain(`\nTurn: ${bugTurn.id}\n`);
    expect(bugPrompt).toContain(`pipelines/${bug.id}/brief.md`);
    expect(bugPrompt).toContain(`pipelines/${bug.id}/review-1.diff`);
    expect(bugPrompt).toContain("This run fixes an observed bug.");
    expect(bugPrompt).toContain("- adds (regression): proof proofs/adds.md\n- plain\n");
    expect(bugPrompt).toContain(
      "Open the proof of each regression test and check that it shows the test failing for the right reason.",
    );
    expect(bugPrompt).toContain(
      "A bug fix with no regression test, or a regression test without a proof, is a blocking finding.",
    );
    expect(bugPrompt).toContain("Check that each test the brief suggests is there");
    expect(bugPrompt).toContain("every test the change adds is in this list");
    expect(bugPrompt).toContain("adds 2 lines in test files and 3 lines in other files");
    expect(bugPrompt).toContain("The worker's report: Done");
    const diff = await json<BridgeArtifactFile>(
      await asAgent(
        server,
        agentId,
        workspaceId,
      )("GET", `artifacts/file?scope=workspace&path=pipelines/${bug.id}/review-1.diff`),
    );
    const [committed, uncommitted] = diff.content.split("## Uncommitted and untracked");
    expect(committed).toContain("## Committed since main");
    expect(committed).toContain("+committed line");
    expect(committed).toContain("+edited line");
    expect(committed).toContain("+new line");
    expect(uncommitted).toContain("(no changes)");

    const { run: plain } = await runUntil(server, "plain-review-prompt", withReview(), "passed");
    const plainPrompt = (await chat(server, (plain.turns[1] as PipelineTurn).agentId))[0];
    expect(plainPrompt).toContain("This run is not a bug fix; its tests need no fail-first proof.");
    expect(plainPrompt).toContain("- plain\n");
    expect(plainPrompt).not.toContain("Open the proof");
    expect(plainPrompt).not.toContain("regression");
    expect(plainPrompt).toContain("every test the change adds is in this list");
  });

  it("gives the round 2 reviewer the fix report once, not the task report line", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, FIX],
        reviewer: [REVISE, { summary: "Good", verdict: "approve" }],
      }),
    });

    const { run } = await runUntil(server, "task-report-fix", withReview("rounds = 2"), "passed");

    const second = run.turns[3] as PipelineTurn;
    const prompt = (await chat(server, second.agentId))[0];
    expect(prompt).toContain("The worker's fix report: Fixed the findings");
    expect(prompt).not.toContain("The worker's report: Done");
  });

  it.each([
    { kind: "a bug fix", bugFix: true },
    { kind: "a run that is not a bug fix", bugFix: false },
  ])("asks the fix prompt of $kind for what its proofs need", async (testCase) => {
    const server = await start({
      env: scriptEnv({
        worker: [testCase.bugFix ? REGRESSION : DONE, FIX],
        reviewer: [REVISE, { summary: "Good", verdict: "approve" }],
      }),
    });

    const { run } = await runUntil(
      server,
      "proof-fix",
      withReview("rounds = 2"),
      "passed",
      testCase.bugFix,
    );

    const fix = run.turns[2] as PipelineTurn;
    const prompt = (await chat(server, fix.agentId)).find((message) =>
      message.includes(`Turn: ${fix.id}`),
    );
    if (testCase.bugFix) {
      expect(prompt).toContain("prove each new regression test can fail");
      expect(prompt).toContain("a failing run before the fix");
      expect(prompt).toContain("with the fix reverted on purpose and then restored");
      expect(prompt).not.toContain("Write each new test first");
    } else {
      expect(prompt).toContain("Fix what the findings ask for.");
      expect(prompt).not.toMatch(/prove/i);
      expect(prompt).not.toContain("regression");
    }
  });

  it("says there is no diff for a project without change support", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ summary: "Good", verdict: "approve" }] }),
    });
    const { workspaceId, agentId } = await workspace(server, "nodiff");
    userPipeline(server.paths.root, "p", withReview());
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const diff = await json<BridgeArtifactFile>(
      await asAgent(
        server,
        agentId,
        workspaceId,
      )("GET", `artifacts/file?scope=workspace&path=pipelines/${run.id}/review-1.diff`),
    );

    expect(diff.content).toContain("No diff");
    expect(diff.content).toContain("Read the files");
  });
});

describe("each turn's model", () => {
  it("shows a running turn's model as the model its agent's newest answer ran on", async () => {
    // A worker report with a verdict is refused, so the turn stays open and the run keeps running.
    const server = await start({
      env: scriptEnv({ worker: [{ ...DONE, model: "strata/qwen", verdict: "approve" }, "hang"] }),
    });
    const { workspaceId } = await workspace(server, "live-model");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { runId, workerId } = await startAndWork(server, workspaceId);

    const running = await getRun(server, runId);

    expect(running.state).toBe("running");
    expect(running.turns[0]).toMatchObject({ agentId: workerId, model: "strata/qwen" });
    expect(running.turns[0]?.report).toBeUndefined();
    // The agent still runs on the stage's model: the turn shows the physical model of its answer.
    expect(modelOf(workerId)).toBe("spore/auto");
  });

  it("sends the Pipeline tab a runs event with the model when the stage agent answers", async () => {
    // The worker hangs on its task, is aborted, then answers a prompt on strata/qwen. With the stage job held, no job
    // change sends an event: only the answer does.
    const server = await start({
      env: scriptEnv({
        worker: ["hang", { ...DONE, model: "strata/qwen", verdict: "approve" }],
      }),
    });
    const { workspaceId } = await workspace(server, "live-event");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { runId, workerId } = await startAndWork(server, workspaceId);
    const turnId = (await getRun(server, runId)).turns[0]?.id;
    holdJobs(server);
    await json(await server.request("POST", `/api/agents/${workerId}/abort`));
    await until(
      async () =>
        (
          await json<{ agent: { status: string } }>(
            await server.request("GET", `/api/agents/${workerId}`),
          )
        ).agent.status === "idle",
    );
    await json(
      await server.request("POST", `/api/agents/${workerId}/prompt`, {
        message: `Turn: ${turnId}`,
      }),
    );
    await until(
      () => said(server, workerId).filter((line) => line.startsWith("assistant:")).length >= 4,
    );

    const events = server.events.eventsOf(`pipelines:${workspaceId}`) as PipelineEvent[];
    expect(
      events.some(
        (event) => event.type === "runs" && event.runs[0]?.turns[0]?.model === "strata/qwen",
      ),
    ).toBe(true);
  });

  it("keeps the model each turn reported on when the reused worker fixes on another model", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [
          { ...DONE, model: "strata/qwen" },
          { ...FIX, model: "fake/strong" },
        ],
        reviewer: [
          { summary: "Not yet", verdict: "revise", findings: [FINDING] },
          { summary: "Good", verdict: "approve" },
        ],
      }),
    });

    const { run } = await runUntil(server, "kept-model", withReview("rounds = 2"), "passed");

    const [task, , fix] = run.turns as [PipelineTurn, PipelineTurn, PipelineTurn];
    expect(fix.agentId).toBe(task.agentId);
    expect(task.model).toBe("strata/qwen");
    expect(fix.model).toBe("fake/strong");
  });

  it("shows the stage's model on a review turn whose agent has not reported", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE], reviewer: ["hang"] }) });
    const { workspaceId } = await workspace(server, "stage-model");
    userPipeline(server.paths.root, "p", withReview('model = "fake/strong"'));
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).turns.length > 1);

    const running = await getRun(server, run.id);
    const review = running.turns[1] as PipelineTurn;

    expect(running.state).toBe("running");
    expect(review.model).toBe("fake/strong");
    expect(review.report).toBeUndefined();
  });
});

describe("the round limit", () => {
  const limited = () => scriptEnv({ worker: [DONE, FIX], reviewer: [REVISE, REVISE] });

  const openApprovals = async (server: TestServer) =>
    (
      await json<{ approvals: Approval[] }>(
        await server.request("GET", "/api/attention/approvals?state=open"),
      )
    ).approvals;

  it("waits on a pipeline-round-limit approval after two REVISEs, and accept passes the run", async () => {
    const server = await start({ env: limited() });
    const { run } = await runUntil(server, "limit", withReview("rounds = 2"), "waiting_user");

    expect(kinds(run)).toEqual(["task1", "review1", "fix1", "review2"]);
    const [approval] = await openApprovals(server);
    expect(approval).toMatchObject({
      kind: "pipeline-round-limit",
      subject: { runId: run.id, stage: "review", action: "fix" },
      agentId: run.askingAgentId,
    });
    await json(
      await server.request("POST", `/api/attention/approvals/${approval?.id}/approve`, {
        subject: { ...(approval?.subject as object), action: "accept" },
      }),
    );
    await until(async () => (await getRun(server, run.id)).state === "passed");
    expect(kinds(await getRun(server, run.id))).toEqual(["task1", "review1", "fix1", "review2"]);
    await until(async () =>
      (await chat(server, run.askingAgentId as string)).some((message) =>
        message.includes(
          "The user chose accept: the run goes on after stage review without a fix for its findings.",
        ),
      ),
    );
  });

  it("names the workspace and lists the findings and the three choices", async () => {
    const server = await start({ env: limited() });
    const { run } = await runUntil(server, "named", withReview("rounds = 2"), "waiting_user");

    const [approval] = await openApprovals(server);

    const title = 'Review round limit in workspace "named": stage "review" of pipeline p';
    expect(approval?.title).toBe(title);
    expect(approval?.reason).toContain("Reviewer: Still wrong");
    expect(approval?.reason).toContain("Findings:\n1. [important] Missing null check (a.txt:2)");
    expect(approval?.reason).toContain(
      "\nFix: the worker makes one last fix for these findings, with no review after it, and the run goes on.\nAccept: the run goes on without a fix.\nDecline: the run stops.",
    );
    await json(
      await server.request("POST", `/api/attention/approvals/${approval?.id}/approve`, {}),
    );
    await until(async () =>
      (await chat(server, run.askingAgentId as string)).some((message) =>
        message.includes(`Request: ${title}`),
      ),
    );
  });

  it("fix starts one last worker fix with the findings, and the run passes with no review after it", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, FIX, LAST_FIX], reviewer: [REVISE, REVISE] }),
    });
    const { run } = await runUntil(server, "fixlast", withReview("rounds = 2"), "waiting_user");
    const [approval] = await openApprovals(server);

    await json(
      await server.request("POST", `/api/attention/approvals/${approval?.id}/approve`, {}),
    );

    await until(async () => (await getRun(server, run.id)).state === "passed");
    const done = await getRun(server, run.id);
    expect(kinds(done)).toEqual(["task1", "review1", "fix1", "review2", "fix2"]);
    const lastFix = done.turns.at(-1) as PipelineTurn;
    const prompt = (await chat(server, lastFix.agentId)).find((message) =>
      message.includes(`Turn: ${lastFix.id}`),
    );
    expect(prompt).toContain("[important] Missing null check (a.txt:2)");
    expect(prompt).toContain("This is the last fix: no review follows it.");
    expect(done.message).toBeUndefined();
    await until(async () =>
      (await chat(server, run.askingAgentId as string)).some((message) =>
        message.includes(
          "The user chose fix: the worker makes one last fix for stage review, with no review after it; then the run goes on.",
        ),
      ),
    );
  });

  it("stops the run when the user declines", async () => {
    const server = await start({ env: limited() });
    const { run } = await runUntil(server, "decline", withReview("rounds = 2"), "waiting_user");
    const [approval] = await openApprovals(server);

    await json(
      await server.request("POST", `/api/attention/approvals/${approval?.id}/decline`, {}),
    );

    expect(await getRun(server, run.id)).toMatchObject({
      state: "stopped",
      message: "Declined at the review round limit",
    });
  });

  it("keeps waiting after a restart, and a job retry does not move it on", async () => {
    const home = join(scratch, "home");
    const env = limited();
    const first = await start({ home, env });
    const { run } = await runUntil(first, "restartlimit", withReview("rounds = 2"), "waiting_user");
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000 });
    const stageJob = () =>
      second.services.jobs.list({
        kind: "pipelines.stage",
        states: ["running", "waiting"],
      })[0] as JobView;
    await until(() => stageJob().state === "waiting");
    expect(stageJob().step).toBe("decide");
    const retried = await json<JobView>(
      await second.request("POST", `/api/jobs/${stageJob().id}/retry`),
    );
    await until(() => stageJob().state === "waiting");

    expect(retried.state).toBe("running");
    expect(await getRun(second, run.id)).toMatchObject({ state: "waiting_user" });
    expect(kinds(await getRun(second, run.id))).toEqual(["task1", "review1", "fix1", "review2"]);
    expect(await openApprovals(second)).toHaveLength(1);
  });
});

describe("min_strength_over", () => {
  const WEAK_REVIEW = withReview('model = "fake/weak"', 'min_strength_over = "implement"');

  it("starts no reviewer of a local worker's own tier, and a settings fix plus a retry starts it", async () => {
    // A local worker still needs a strictly higher tier.
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ summary: "Good", verdict: "approve" }] }),
    });
    writeTiers(server.paths.root, TIERS);
    const { workspaceId } = await workspace(server, "weak");
    userPipeline(server.paths.root, "p", WEAK_REVIEW);
    const { run: started } = await json<{ run: PipelineRun }>(
      await startRun(server, workspaceId),
      201,
    );

    await until(async () => (await getRun(server, started.id)).blocked !== undefined);

    const blocked = await getRun(server, started.id);
    expect(blocked.state).toBe("running");
    expect(blocked.blocked).toContain("fake/weak (tier local)");
    expect(blocked.blocked).toContain("spore/auto (tier local)");
    expect(blocked.turns).toHaveLength(1);
    const records = readFileSync(join(scratch, "record.jsonl"), "utf8");
    expect(records).not.toContain('"PI_SPORE_STAGE_ROLE":"reviewer"');
    writeTiers(server.paths.root, { ...TIERS, "fake/weak": "heavy" });
    await json(await server.request("POST", `/api/pipelines/runs/${started.id}/retry`));
    await until(async () => (await getRun(server, started.id)).state === "passed");
    expect((await getRun(server, started.id)).blocked).toBeUndefined();
  });

  const tierCases = [
    {
      title: "starts a reviewer on the worker's own cloud model",
      tiers: { "spore/auto": "medium" },
      model: "spore/auto",
    },
    {
      title: "starts a reviewer on another model of the worker's cloud tier",
      tiers: { "spore/auto": "medium", "fake/mid": "medium" },
      model: "fake/mid",
    },
    {
      title: "starts no reviewer on a lower cloud tier",
      tiers: { "spore/auto": "medium", "fake/weak": "light" },
      model: "fake/weak",
      refusal: "fake/weak (tier light) is not above spore/auto (tier medium)",
    },
    {
      title: "accepts a reviewer that really ran on the worker's cloud tier",
      tiers: { ...TIERS, "spore/auto": "medium" },
      model: "fake/strong",
      used: "fake/mid",
    },
  ];

  it.each(tierCases)("$title", async (testCase) => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE],
        reviewer: [
          {
            summary: "Good",
            verdict: "approve",
            ...(testCase.used ? { model: testCase.used } : {}),
          },
        ],
      }),
    });
    writeTiers(server.paths.root, testCase.tiers);
    const pipeline = withReview(`model = "${testCase.model}"`, 'min_strength_over = "implement"');

    if (testCase.refusal === undefined) {
      const { run } = await runUntil(server, "tier", pipeline, "passed");
      expect(kinds(run)).toEqual(["task1", "review1"]);
    } else {
      const { workspaceId } = await workspace(server, "tier");
      userPipeline(server.paths.root, "p", pipeline);
      const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

      await until(async () => (await getRun(server, run.id)).blocked !== undefined);

      expect((await getRun(server, run.id)).blocked).toContain(testCase.refusal);
    }
  });

  it("answers 409 to a retry of a run with no waiting job", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { run } = await runUntil(server, "noretry", IMPLEMENT, "passed");

    const response = await server.request("POST", `/api/pipelines/runs/${run.id}/retry`);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "run_not_waiting" } });
  });

  it("names the missing tier setting when the reviewer model has no tier", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE], reviewer: [] }) });
    writeTiers(server.paths.root, { "spore/auto": "local" });
    const { workspaceId } = await workspace(server, "notier");
    userPipeline(
      server.paths.root,
      "p",
      withReview('model = "fake/unlisted"', 'min_strength_over = "implement"'),
    );
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    await until(async () => (await getRun(server, run.id)).blocked !== undefined);

    expect((await getRun(server, run.id)).blocked).toContain("fake/unlisted has no tier");
  });

  it("fails the run when the reviewer ran on a weaker model than it started on", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE],
        reviewer: [{ summary: "Good", verdict: "approve", model: "fake/weak" }],
      }),
    });
    writeTiers(server.paths.root, { ...TIERS, "spore/auto": "light" });
    const { run } = await runUntil(
      server,
      "weaker",
      withReview('model = "fake/strong"', 'min_strength_over = "implement"'),
      "failed",
    );

    expect(run.message).toContain("R4.4");
    expect(run.message).toContain("fake/weak (tier local) is not above spore/auto (tier light)");
  });
});
