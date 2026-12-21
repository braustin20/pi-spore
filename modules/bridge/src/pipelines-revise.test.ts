import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { StartRunRequest } from "@pi-spore/mod-pipelines/server";
import { createUsageModule } from "@pi-spore/mod-usage/server";
import type { JobView } from "@pi-spore/module-api";
import type { TestServer } from "@pi-spore/server-core/testing";
import type {
  Approval,
  BridgeArtifactFile,
  Inbox,
  PipelineRun,
  PipelineTurn,
} from "@pi-spore/shared";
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
  probe,
  REVISE,
  ran,
  reminderOf,
  runUntil,
  said,
  scratch,
  scriptEnv,
  servers,
  setUp,
  stageAgent,
  start,
  startAndWork,
  startRun,
  TIERS,
  tearDown,
  untilEnded,
  userPipeline,
  withReview,
  workspace,
  writeTiers,
} from "./pipelines-testing.js";
import { asAgent, chat, json, until } from "./testing.js";

beforeEach(setUp);
afterEach(tearDown);

describe("a revise run", () => {
  const LOOKS_FINE = { summary: "Looks fine", verdict: "approve", findings: [FINDING] };
  const APPROVE = { summary: "Good", verdict: "approve" };

  const untilState = (server: TestServer, runId: string, state: PipelineRun["state"]) =>
    until(async () => (await getRun(server, runId)).state === state);

  const commit = (folder: string, file: string, text: string) => {
    writeFileSync(join(folder, file), text);
    execFileSync("git", ["add", file], { cwd: folder });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", file], {
      cwd: folder,
    });
  };

  /**
   * A git workspace whose first run (implement, then a review that approves with a finding) passed, and a way to start
   * the built-in revise pipeline after it. The gates pass.
   */
  async function afterFirstRun(name: string, script: Record<string, unknown[]>) {
    const { module, startThrough } = probe();
    const server = await start({
      env: scriptEnv(script),
      extraModules: [module],
      roleDefaults: async (role) =>
        role === "reviewer" ? { provider: "fake", modelId: "strong" } : {},
    });
    writeTiers(server.paths.root, TIERS);
    const { workspaceId, agentId, folder } = await workspace(server, name, {
      git: true,
      config: config({ check: "pass", test: "pass" }),
    });
    userPipeline(server.paths.root, "p", withReview("polish = false"));
    const first = await startThrough(workspaceId, { pipeline: "p", brief: "Build the thing" });
    await untilState(server, first.id, "passed");
    const revise = (request: Partial<StartRunRequest> = {}) =>
      startThrough(workspaceId, {
        pipeline: "revise",
        brief: "Fix the thing",
        previousRunId: first.id,
        ...request,
      });
    const stageAgents = async () =>
      (
        await json<{ agents: { id: string; kind: string; role: string }[] }>(
          await server.request("GET", `/api/agents?workspaceId=${workspaceId}`),
        )
      ).agents.filter((agent) => agent.kind === "stage");
    return {
      server,
      workspaceId,
      agentId,
      folder,
      first: await getRun(server, first.id),
      revise,
      startThrough,
      stageAgents,
    };
  }

  it("gives the fix to the earlier run's worker, makes no new worker, and one reviewer", async () => {
    const { server, first, revise, stageAgents } = await afterFirstRun("reuse", {
      worker: [DONE, FIX],
      reviewer: [LOOKS_FINE, APPROVE],
    });
    const before = await stageAgents();

    const run = await revise();
    await untilState(server, run.id, "passed");

    const done = await getRun(server, run.id);
    const fix = done.turns[0] as PipelineTurn;
    expect(done.workerAgentId).toBe(first.workerAgentId);
    expect(fix).toMatchObject({ kind: "task", agentId: first.workerAgentId });
    const after = await stageAgents();
    expect(after.filter((agent) => agent.role === "worker").map((agent) => agent.id)).toEqual([
      first.workerAgentId,
    ]);
    const reviewers = (agents: { role: string }[]) =>
      agents.filter((agent) => agent.role === "reviewer").length;
    expect(reviewers(after)).toBe(reviewers(before) + 1);
    const prompt = (await chat(server, first.workerAgentId as string)).find((message) =>
      message.includes(`Turn: ${fix.id}`),
    );
    expect(prompt).toContain('Your change came back with a new brief. You are the "fix" stage');
    expect(prompt).toContain(`pipelines/${run.id}/brief.md`);
    expect(prompt).toContain("## Brief\n\nFix the thing");
  });

  it("gives a failed task of a reuse stage to a fresh worker with a handoff note", async () => {
    const failure = {
      error: LIMIT,
      calls: [{ name: "bash", arguments: { command: "npm test" } }],
    };
    const { server, first, revise } = await afterFirstRun("reuse-fresh", {
      worker: [DONE, failure, FIX],
      reviewer: [LOOKS_FINE, APPROVE],
    });

    const run = await revise();
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);
    // The fresh worker runs on the worker role default, which the review's min_strength_over needs a tier for.
    writeTiers(server.paths.root, { ...TIERS, "fake/fake-1": "local" });
    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/fresh`));
    await untilState(server, run.id, "passed");

    const done = await getRun(server, run.id);
    const fresh = done.turns[1] as PipelineTurn;
    expect(done.workerAgentId).not.toBe(first.workerAgentId);
    expect(fresh).toMatchObject({ kind: "task", agentId: done.workerAgentId, attempts: 2 });
    const note = (await chat(server, fresh.agentId)).find((message) =>
      message.startsWith("user: "),
    );
    expect(note).toContain("This is attempt 2 of this turn.");
    expect(note).toContain('You are the "fix" stage of pipeline "revise". Implement the brief.');
    expect(note).not.toContain("Your change came back with a new brief");
  });

  it("renames the reused worker to the slice name of a named revise run", async () => {
    const { server, first, revise } = await afterFirstRun("reuse-title", {
      worker: [DONE, FIX],
      reviewer: [LOOKS_FINE, APPROVE],
    });

    const run = await revise({ name: "push_line tool" });
    await untilState(server, run.id, "passed");

    const worker = await stageAgent(server, first.workerAgentId as string);
    expect(worker.agent.title).toBe("push_line tool - fix");
  });

  it("shows the reviewer the earlier review and a diff of the fix alone", async () => {
    const { server, workspaceId, agentId, folder, revise } = await afterFirstRun("fixdiff", {
      worker: [DONE, FIX],
      reviewer: [LOOKS_FINE, APPROVE],
    });
    commit(folder, "before.txt", "before line\n");
    // The fix turn waits until the test made its change, so the change lands after the revise started.
    const hold = join(folder, ".fake-pi-hold-turn");
    writeFileSync(hold, "");

    const run = await revise();
    commit(folder, "after.txt", "after line\n");
    rmSync(hold);
    await untilState(server, run.id, "passed");

    const review = (await getRun(server, run.id)).turns[1] as PipelineTurn;
    const prompt = (await chat(server, review.agentId))[0];
    const fixDiff = `pipelines/${run.id}/review-1-fix.diff`;
    expect(prompt).toContain("This run is a fix pass of a change a pipeline already checked.");
    expect(prompt).toContain(
      `${fixDiff}: the commits since the fix started, then the uncommitted and untracked files.`,
    );
    expect(prompt).toContain("Looks fine");
    expect(prompt).toContain("1. [important] Missing null check (a.txt:2)");
    expect(prompt).toContain(
      "Answer revise only for a finding that is a bug, a wrong test, a missing test of the golden path or of a harmful failure, a regression, a break of the brief, or code the brief did not ask for.",
    );
    const diff = await json<BridgeArtifactFile>(
      await asAgent(
        server,
        agentId,
        workspaceId,
      )("GET", `artifacts/file?scope=workspace&path=${fixDiff}`),
    );
    expect(diff.content).toContain("+after line");
    expect(diff.content).not.toContain("+before line");
  });

  it("passes after an approve and the gates", async () => {
    const { server, revise } = await afterFirstRun("approve", {
      worker: [DONE, FIX],
      reviewer: [LOOKS_FINE, APPROVE],
    });

    const run = await revise();
    await untilState(server, run.id, "passed");

    expect(kinds(await getRun(server, run.id))).toEqual(["task1", "review1"]);
    expect(ran()).toEqual(["check", "test"]);
  });

  it("makes one last fix after a REVISE, then runs the gates, with no second review or approval", async () => {
    const { server, first, revise, stageAgents } = await afterFirstRun("lastfix", {
      worker: [DONE, FIX, LAST_FIX],
      reviewer: [LOOKS_FINE, REVISE],
    });
    const before = await stageAgents();

    const run = await revise();
    await untilState(server, run.id, "passed");

    const done = await getRun(server, run.id);
    expect(kinds(done)).toEqual(["task1", "review1", "fix1"]);
    const lastFix = done.turns[2] as PipelineTurn;
    expect(lastFix.agentId).toBe(first.workerAgentId);
    const prompt = (await chat(server, lastFix.agentId)).find((message) =>
      message.includes(`Turn: ${lastFix.id}`),
    );
    expect(prompt).toContain("This is the last fix: no review follows it.");
    expect((await stageAgents()).length).toBe(before.length + 1);
    const { approvals } = await json<{ approvals: Approval[] }>(
      await server.request("GET", "/api/attention/approvals"),
    );
    expect(approvals).toEqual([]);
    // The gates run in review's group, then once more after the last fix.
    expect(ran()).toEqual(["check", "test", "check", "test"]);
  });

  it("refuses a reuse with no previous run, a previous run for another pipeline, and a worker model", async () => {
    const { workspaceId, revise, startThrough } = await afterFirstRun("refused", {
      worker: [DONE],
      reviewer: [LOOKS_FINE],
    });

    await expect(
      startThrough(workspaceId, { pipeline: "revise", brief: "Fix the thing" }),
    ).rejects.toMatchObject({
      status: 400,
      code: "bad_request",
      message: expect.stringContaining('Pipeline "revise" reuses'),
    });
    await expect(revise({ pipeline: "p" })).rejects.toMatchObject({
      status: 400,
      code: "bad_request",
      message: expect.stringContaining('Pipeline "p"'),
    });
    await expect(revise({ workerModel: "fake/other-1" })).rejects.toMatchObject({
      status: 400,
      code: "bad_request",
    });
    await expect(revise({ previousRunId: "missing" })).rejects.toMatchObject({
      status: 404,
      code: "run_not_found",
    });
  });
});

describe("leftover cuts of a passed run", () => {
  const CUTS = ["a.txt: drop the null check that cannot fire", "b.txt: inline the helper"];
  const ANSWERED = {
    summary: "Made one cut",
    responses: [
      { finding: 1, status: "fixed" },
      { finding: 2, status: "declined", reason: "The helper has two callers" },
    ],
  };
  const cut = (server: TestServer, ids: { agentId: string; workspaceId: string }, runId: string) =>
    asAgent(server, ids.agentId, ids.workspaceId)("POST", `pipelines/${runId}/cut`, { cuts: CUTS });
  const errorOf = async (response: Response, status: number) =>
    (await json<{ error: { code: string } }>(response, status)).error.code;

  /** A workspace whose gates pass, and its first run of a worker-only pipeline, passed. */
  async function passedRun(server: TestServer, name: string) {
    const ids = await workspace(server, name, { config: config({ check: "pass", test: "pass" }) });
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, ids.workspaceId), 201);
    return { ids, passed: await untilEnded(server, run.id) };
  }

  it("gives the cuts to the passed run's worker, runs the gates, and tells the asking chat each answer", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE, ANSWERED] }) });
    const { ids, passed } = await passedRun(server, "cuts");
    // A user file with the id cut and no gates does not replace the built-in.
    userPipeline(
      server.paths.root,
      "cut",
      'id = "cut"\n\n[[stage]]\nname = "cut"\nrole = "worker"\nworker = "reuse"\n',
    );
    const stageAgents = async () =>
      (
        await json<{ agents: { id: string; kind: string }[] }>(
          await server.request("GET", `/api/agents?workspaceId=${ids.workspaceId}`),
        )
      ).agents
        .filter((agent) => agent.kind === "stage")
        .map((agent) => agent.id);
    const before = await stageAgents();

    const { run } = await json<{ run: PipelineRun }>(await cut(server, ids, passed.id), 201);
    const done = await untilEnded(server, run.id);

    expect(done).toMatchObject({
      state: "passed",
      pipelineId: "cut",
      cuts: CUTS,
      workerAgentId: passed.workerAgentId,
    });
    expect(kinds(done)).toEqual(["task1"]);
    const task = done.turns[0] as PipelineTurn;
    expect(task).toMatchObject({
      agentId: passed.workerAgentId,
      report: { responses: ANSWERED.responses },
    });
    expect(await stageAgents()).toEqual(before);
    expect(ran()).toEqual(["check", "test"]);
    expect((await getRun(server, passed.id)).state).toBe("passed");
    const prompt = (await chat(server, task.agentId)).find((message) =>
      message.includes(`Turn: ${task.id}`),
    );
    expect(prompt).toContain(`1. ${CUTS[0]}\n2. ${CUTS[1]}`);
    expect(prompt).toContain("Make only these cuts. No new code.");
    const endOf = () =>
      said(server, ids.agentId).find(
        (m) => m.startsWith("user: ") && m.includes(`run ${run.id}`) && m.includes("ended passed"),
      );
    await until(() => endOf() !== undefined);
    expect(endOf()).toContain(
      `Cuts:\n- 1. ${CUTS[0]}. Done\n- 2. ${CUTS[1]}. Declined: The helper has two callers`,
    );
  });

  it("refuses another chat's run, a run that has not passed, a closed worker, and a third cut in a row", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, ANSWERED, ANSWERED, DONE, "hang"] }),
    });
    const { ids, passed } = await passedRun(server, "cut-refusals");
    const cutUntilEnded = async (runId: string) =>
      untilEnded(
        server,
        (await json<{ run: PipelineRun }>(await cut(server, ids, runId), 201)).run.id,
      );
    const second = await cutUntilEnded((await cutUntilEnded(passed.id)).id);
    const { agent: newChat } = await json<{ agent: { id: string } }>(
      await server.request("POST", "/api/agents/chats", {
        workspaceId: ids.workspaceId,
        kind: "worker",
      }),
      201,
    );
    const other = { agentId: newChat.id, workspaceId: ids.workspaceId };

    expect(second.state).toBe("passed");
    expect(await errorOf(await cut(server, ids, second.id), 409)).toBe("cut_limit");
    expect(await errorOf(await cut(server, other, second.id), 403)).toBe("not_your_run");
    const gone = await passedRun(server, "cut-refusals-gone");
    const closeGone = `/api/agents/${gone.passed.workerAgentId}/close`;
    await until(async () => (await server.request("POST", closeGone)).status === 200);
    expect(await errorOf(await cut(server, gone.ids, gone.passed.id), 409)).toBe("worker_gone");
    const { run: stopped } = await json<{ run: PipelineRun }>(
      await startRun(server, ids.workspaceId),
      201,
    );
    await json(await server.request("POST", `/api/pipelines/runs/${stopped.id}/cancel`));
    // The new worker chat is the active one, so it asked for this run.
    expect(await errorOf(await cut(server, other, stopped.id), 409)).toBe("run_not_passed");
  });
});

describe("starting a run from the orchestrator chat", () => {
  /** The chat's own call, with the tool call id as its receipt. */
  const startAsChat = (
    server: TestServer,
    ids: { agentId: string; workspaceId: string },
    body: unknown,
    receipt: string,
  ) => {
    const token = server.agentTokens.issue(ids);
    return server.request("POST", "/api/bridge/pipelines", body, {
      "x-pi-spore-token": "",
      authorization: `Bearer ${token}`,
      "idempotency-key": receipt,
    });
  };

  const writeBrief = async (server: TestServer, ids: { agentId: string; workspaceId: string }) =>
    json(
      await asAgent(server, ids.agentId, ids.workspaceId)("POST", "artifacts", {
        scope: "workspace",
        path: "briefs/slice.md",
        content: "Build the slice",
      }),
    );

  it("starts one run for a replayed receipt, defaults to the default pipeline, and refuses a missing brief", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const ids = await workspace(server, "chatstart");
    await writeBrief(server, ids);

    const first = await json<{ run: PipelineRun }>(
      await startAsChat(server, ids, { brief: "briefs/slice.md" }, "call-1"),
      201,
    );
    const second = await json<{ run: PipelineRun }>(
      await startAsChat(server, ids, { brief: "briefs/slice.md" }, "call-1"),
      201,
    );

    expect(second.run.id).toBe(first.run.id);
    expect(first.run).toMatchObject({
      pipelineId: "default",
      brief: "Build the slice",
      askingAgentId: ids.agentId,
    });
    const { runs } = await json<{ runs: PipelineRun[] }>(
      await server.request("GET", `/api/pipelines/workspaces/${ids.workspaceId}/runs`),
    );
    expect(runs).toHaveLength(1);

    const other = await workspace(server, "chatmissing");
    const missing = await json<{ error: { code: string; message: string } }>(
      await startAsChat(server, other, { brief: "briefs/none.md" }, "call-2"),
      404,
    );
    expect(missing.error).toMatchObject({ code: "brief_not_found" });
    expect(missing.error.message).toContain("briefs/none.md");
  });

  // The chat says when a slice fixes an observed bug, and the run keeps it.
  it("passes bugFix of a chat start to the run, and a run started without it has none", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const ids = await workspace(server, "chatbug");
    await writeBrief(server, ids);
    const other = await workspace(server, "chatplain");
    await writeBrief(server, other);

    const { run: bug } = await json<{ run: PipelineRun }>(
      await startAsChat(server, ids, { brief: "briefs/slice.md", bugFix: true }, "call-1"),
      201,
    );
    const { run: plain } = await json<{ run: PipelineRun }>(
      await startAsChat(server, other, { brief: "briefs/slice.md" }, "call-2"),
      201,
    );

    expect(bug.bugFix).toBe(true);
    expect((await getRun(server, bug.id)).bugFix).toBe(true);
    expect("bugFix" in plain).toBe(false);
    expect("bugFix" in (await getRun(server, plain.id))).toBe(false);
  });

  it("passes the slice name of a chat start to the run", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const ids = await workspace(server, "chatname");
    await writeBrief(server, ids);

    const { run } = await json<{ run: PipelineRun }>(
      await startAsChat(
        server,
        ids,
        { brief: "briefs/slice.md", name: "push_line tool" },
        "call-1",
      ),
      201,
    );

    expect(run.name).toBe("push_line tool");
  });

  it("tells the asking chat once when the run passes, and gives usage_outcomes one row", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE] }),
      extraModules: [createUsageModule()],
    });
    const ids = await workspace(server, "chatend");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    await writeBrief(server, ids);

    const { run } = await json<{ run: PipelineRun }>(
      await startAsChat(server, ids, { brief: "briefs/slice.md", pipeline: "p" }, "call-1"),
      201,
    );
    await until(async () => (await getRun(server, run.id)).state === "passed");
    await until(async () =>
      (await chat(server, ids.agentId)).some((message) => message.includes("ended passed")),
    );

    // The fake Pi echoes each prompt, so only the user's messages count.
    const messages = (await chat(server, ids.agentId)).filter(
      (message) => message.startsWith("user: ") && message.includes("ended passed"),
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(`Pipeline run ${run.id}`);
    expect(messages[0]).toContain("Read the diff before the next slice.");
    expect(
      server.store.all<{ run_id: string }>(
        "SELECT run_id FROM usage_outcomes WHERE run_id = ?",
        run.id,
      ),
    ).toHaveLength(1);
  });
});

describe("the run's chat while the run works", () => {
  const GATES = `${IMPLEMENT}\n[[stage]]\nname = "gates"\ngates = ["check"]\nfail_first = "artifact"\n`;
  const REVISE_REPORT = { summary: "Still wrong", verdict: "revise", findings: [FINDING] };

  const inboxOf = async (server: TestServer) =>
    json<Inbox>(await server.request("GET", "/api/attention/inbox"));
  const workingFor = async (server: TestServer, agentId: string) =>
    (
      await json<{ agent: { workingFor?: string } }>(
        await server.request("GET", `/api/agents/${agentId}`),
      )
    ).agent.workingFor;
  const workspaceLabels = (server: TestServer): Record<string, string> =>
    (server.events.eventsOf("agents:working") as { workspaces?: Record<string, string> }[]).at(-1)
      ?.workspaces ?? {};
  const finishedFor = async (server: TestServer, agentId: string) =>
    (await inboxOf(server)).items.some(
      (item) => item.kind === "finished" && item.agentId === agentId,
    );
  const runningFor = async (server: TestServer, agentId: string) =>
    (await inboxOf(server)).running.find((item) => item.agentId === agentId);

  /** Waits for the chat's label, and says which label it last saw when the wait ends. */
  async function untilLabel(server: TestServer, agentId: string, expected: string | undefined) {
    let seen: string | undefined;
    try {
      await until(async () => {
        seen = await workingFor(server, agentId);
        return seen === expected;
      }, 3_000);
    } catch {
      throw new Error(`Expected workingFor ${expected}, last saw ${seen}`);
    }
  }

  /** Waits for the workspace row's label, and says which label it last saw when the wait ends. */
  async function untilWorkspaceLabel(
    server: TestServer,
    workspaceId: string,
    expected: string | undefined,
  ) {
    let seen: string | undefined;
    try {
      await until(async () => {
        seen = workspaceLabels(server)[workspaceId];
        return seen === expected;
      }, 3_000);
    } catch {
      throw new Error(`Expected workspace label ${expected}, last saw ${seen}`);
    }
  }

  async function untilFinished(server: TestServer, agentId: string) {
    try {
      await until(() => finishedFor(server, agentId), 3_000);
    } catch {
      throw new Error(`Expected a finished item for ${agentId} on Home, got none`);
    }
  }

  /** The chat answers once and goes idle, so Home lists it as finished. */
  async function idleChat(server: TestServer, agentId: string) {
    await json(await server.request("POST", `/api/agents/${agentId}/prompt`, { message: "hello" }));
    await untilFinished(server, agentId);
  }

  it("is working while the run runs, not finished on Home", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId, agentId } = await workspace(server, "label");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    await idleChat(server, agentId);

    await startRun(server, workspaceId);

    await untilLabel(server, agentId, "Pipeline: implement");
    expect(await finishedFor(server, agentId)).toBe(false);
    expect(await runningFor(server, agentId)).toMatchObject({
      status: "pipeline",
      detail: "Pipeline: implement",
    });
  });

  it("keeps the label in a gate stage that is blocked", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId, agentId } = await workspace(server, "gatelabel", {
      config: config({ test: "pass" }),
    });
    const file = join(server.paths.artifacts, "workspaces", workspaceId, "proofs/adds.md");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "FAIL: adds\n");
    userPipeline(server.paths.root, "p", GATES);
    await idleChat(server, agentId);

    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);

    expect((await getRun(server, run.id)).state).toBe("running");
    expect(await workingFor(server, agentId)).toBe("Pipeline: gates");
    // The workspace row says the same, even with no worker chat of its own.
    await untilWorkspaceLabel(server, workspaceId, "Pipeline: gates");
    expect(await finishedFor(server, agentId)).toBe(false);
  });

  it("clears the label when the run passes, and the chat is finished again after it answers", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId, agentId, folder } = await workspace(server, "passlabel");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    await idleChat(server, agentId);

    // The hold file keeps the worker's turn open until the test has seen the label.
    const hold = join(folder, ".fake-pi-hold-turn");
    writeFileSync(hold, "");
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await untilLabel(server, agentId, "Pipeline: implement");
    await untilWorkspaceLabel(server, workspaceId, "Pipeline: implement");
    rmSync(hold);
    await until(async () => (await getRun(server, run.id)).state === "passed");
    // `chat` would open the chat, which counts as seeing it; the live events do not.
    await until(() => said(server, agentId).some((message) => message.includes("ended passed")));

    await untilLabel(server, agentId, undefined);
    await untilWorkspaceLabel(server, workspaceId, undefined);
    await untilFinished(server, agentId);
  });

  it("gives no label to a run that waits for the user: the approval is the Home item", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, FIX], reviewer: [REVISE_REPORT, REVISE_REPORT] }),
    });
    const { workspaceId, agentId, folder } = await workspace(server, "waitlabel");
    userPipeline(server.paths.root, "p", withReview("rounds = 2"));
    await idleChat(server, agentId);

    const hold = join(folder, ".fake-pi-hold-turn");
    writeFileSync(hold, "");
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await untilLabel(server, agentId, "Pipeline: implement");
    rmSync(hold);
    await until(async () => (await getRun(server, run.id)).state === "waiting_user");

    await untilLabel(server, agentId, undefined);
    const { items } = await inboxOf(server);
    expect(items.some((item) => item.kind === "approval" && item.agentId === agentId)).toBe(true);
    expect(await runningFor(server, agentId)).toBeUndefined();
  });

  it("sets the label again when the user answers the round limit with fix", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, FIX, "hang"],
        reviewer: [REVISE_REPORT, REVISE_REPORT],
      }),
    });
    const { workspaceId, agentId } = await workspace(server, "fixlabel");
    userPipeline(server.paths.root, "p", withReview("rounds = 2"));
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).state === "waiting_user");
    await untilLabel(server, agentId, undefined);

    const { approvals } = await json<{ approvals: Approval[] }>(
      await server.request("GET", "/api/attention/approvals?state=open"),
    );
    await json(
      await server.request("POST", `/api/attention/approvals/${approvals[0]?.id}/approve`),
    );

    await until(async () => (await getRun(server, run.id)).state === "running");
    await untilLabel(server, agentId, "Pipeline: review, round 2");
  });

  it("keeps labelling other chats when a running run's chat was deleted by retention", async () => {
    const DAY = 86_400_000;
    const START = 1_700_000_000_000;
    const home = join(scratch, "home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "settings.json"), JSON.stringify({ retention: { days: 30 } }));
    const env = scriptEnv({ worker: ["hang", "hang", "hang"] });
    const first = await start({ home, env, startAt: START });
    const gone = await workspace(first, "gone");
    userPipeline(home, "p", IMPLEMENT);
    const { runId } = await startAndWork(first, gone.workspaceId);
    // The run goes on without its chat, which is closed and, a month later, deleted.
    await json(await first.request("POST", `/api/agents/${gone.agentId}/close`));
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, startAt: START + 31 * DAY, firstId: 1_000 });
    await until(
      async () => (await second.request("GET", `/api/agents/${gone.agentId}`)).status === 404,
    );
    expect((await getRun(second, runId)).state).toBe("running");
    const other = await workspace(second, "other");
    await json(await startRun(second, other.workspaceId), 201);

    await untilLabel(second, other.agentId, "Pipeline: implement");
  });

  it("keeps labelling other chats when a labelled chat was deleted with its archived workspace", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang", "hang"] }) });
    const gone = await workspace(server, "archived");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    await startRun(server, gone.workspaceId);
    await untilLabel(server, gone.agentId, "Pipeline: implement");
    // The stage job would sync the labels when it settles; the next sync should be the other run's start.
    holdJobs(server);
    // Deleting an archived workspace drops its chats without the closed-chat hook, so the label set keeps the id.
    await servers.at(-1)?.agents.manager().forget(gone.agentId);
    const other = await workspace(server, "after-archived");

    await json(await startRun(server, other.workspaceId), 201);

    await untilLabel(server, other.agentId, "Pipeline: implement");
  });

  it("sets the label again after a restart in the middle of a stage", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({ worker: ["hang", { summary: "Done after restart" }] });
    const first = await start({ home, env });
    const { workspaceId, agentId } = await workspace(first, "restartlabel");
    userPipeline(home, "p", IMPLEMENT);
    const { runId } = await startAndWork(first, workspaceId);
    expect(await workingFor(first, agentId)).toBe("Pipeline: implement");
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000 });

    await untilLabel(second, agentId, "Pipeline: implement");
    await until(async () => (await getRun(second, runId)).state === "passed");
  });

  it("names round 2 of a review stage", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, FIX], reviewer: [REVISE_REPORT, "hang"] }),
    });
    const { workspaceId, agentId } = await workspace(server, "roundlabel");
    userPipeline(server.paths.root, "p", withReview("rounds = 2"));

    await startRun(server, workspaceId);

    await untilLabel(server, agentId, "Pipeline: review, round 2");
  });
});

describe("a parallel review group", () => {
  const GROUP = `${IMPLEMENT}
[[stage]]
name = "review"
role = "reviewer"
rounds = 2
fix_passes = 1

[[stage]]
name = "adversarial"
role = "adversarial-reviewer"
with_previous = true
rounds = 1
fix_passes = 1
`;
  const APPROVE = { summary: "Good", verdict: "approve" };
  const finding = (title: string) => ({ severity: "important", title });
  const restarted = (turnId: string) =>
    `user: pi-spore restarted while you worked. Continue, then call report with this turn.\n\nTurn: ${turnId}`;

  it("starts both reviewer turns before either reports", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: ["hang"], "adversarial-reviewer": ["hang"] }),
    });
    const { workspaceId } = await workspace(server, "both");
    userPipeline(server.paths.root, "p", GROUP);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    const reviews = async () =>
      (await getRun(server, run.id)).turns.filter(
        (turn) => turn.kind === "review" && turn.round === 1,
      );
    await until(async () => (await reviews()).length === 2);

    expect((await reviews()).map((turn) => turn.stage).sort()).toEqual(["adversarial", "review"]);
    expect((await reviews()).every((turn) => turn.report === undefined)).toBe(true);
  });

  it("goes to the next stage when both approve", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE],
        reviewer: [APPROVE, APPROVE],
        "adversarial-reviewer": [APPROVE],
      }),
    });

    const { run } = await runUntil(
      server,
      "approve",
      `${GROUP}\n[[stage]]\nname = "final"\nrole = "reviewer"\n`,
      "passed",
    );

    expect(kinds(run)).toEqual(["task1", "review1", "review1", "review1"]);
    const final = run.turns.find((turn) => turn.stage === "final") as PipelineTurn;
    for (const turn of run.turns.filter(
      (found) => found.stage !== "final" && found.kind === "review",
    ))
      expect(final.createdAt).toBeGreaterThanOrEqual(turn.reportedAt as number);
    // One job per group: the group of stages 1 and 2 never starts a job at stage 2.
    const started = server.services.jobs
      .list({ kind: "pipelines.stage" })
      .map((job) => (job.subject as { stageIndex: number }).stageIndex)
      .sort();
    expect(started).toEqual([0, 1, 3]);
  });

  it("gives the worker one fix with the findings of both reviewers", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, FIX],
        reviewer: [{ summary: "Not yet", verdict: "revise", findings: [finding("A")] }, APPROVE],
        "adversarial-reviewer": [
          { summary: "Breaks", verdict: "revise", findings: [finding("B")] },
        ],
      }),
    });

    const { run } = await runUntil(server, "onefix", GROUP, "passed");

    expect(kinds(run)).toEqual(["task1", "review1", "review1", "fix1", "review2"]);
    const fix = run.turns[3] as PipelineTurn;
    expect(fix.fixFor).toEqual(["review", "adversarial"]);
    const prompt = (await chat(server, fix.agentId)).find((message) =>
      message.includes(`Turn: ${fix.id}`),
    );
    expect(prompt).toContain('Stage "review":');
    expect(prompt).toContain('Stage "adversarial":');
    expect(prompt).toContain("1. [important] A");
    expect(prompt).toContain("2. [important] B");
    expect(prompt).toContain("A fresh reviewer checks the result next.");
    expect(run.turns[4]?.stage).toBe("review");
  });

  it("resumes the group after a restart, and reminds only the open member", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({
      worker: [DONE],
      reviewer: [APPROVE],
      "adversarial-reviewer": ["hang", APPROVE],
    });
    const first = await start({ home, env });
    const { workspaceId } = await workspace(first, "grouprestart");
    userPipeline(home, "p", GROUP);
    const { run } = await json<{ run: PipelineRun }>(await startRun(first, workspaceId), 201);
    const turnOf = async (stage: string) =>
      (await getRun(first, run.id)).turns.find((turn) => turn.stage === stage);
    await until(async () => {
      const review = await turnOf("review");
      const adversarial = await turnOf("adversarial");
      return (
        review?.report !== undefined &&
        adversarial !== undefined &&
        said(first, adversarial.agentId).some((message) => message.startsWith("assistant:"))
      );
    });
    const review = (await turnOf("review")) as PipelineTurn;
    const adversarial = (await turnOf("adversarial")) as PipelineTurn;
    // Both members started together, so the open one started before the other reported.
    expect(adversarial.createdAt).toBeLessThan(review.reportedAt as number);
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000 });
    await until(async () => (await getRun(second, run.id)).state === "passed");

    expect(kinds(await getRun(second, run.id))).toEqual(["task1", "review1", "review1"]);
    expect(
      (await chat(second, adversarial.agentId)).filter(
        (message) => message === restarted(adversarial.id),
      ),
    ).toHaveLength(1);
    expect(
      (await chat(second, review.agentId)).filter((message) =>
        message.startsWith("user: pi-spore restarted"),
      ),
    ).toEqual([]);
  });

  it("resumes the open member when Fresh agent replaces a failed one after a restart", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({
      worker: [DONE],
      reviewer: [{ error: LIMIT }, APPROVE],
      "adversarial-reviewer": ["hang", APPROVE],
    });
    const first = await start({ home, env });
    const { workspaceId } = await workspace(first, "blockedrestart");
    userPipeline(home, "p", GROUP);
    const { run } = await json<{ run: PipelineRun }>(await startRun(first, workspaceId), 201);
    const adversarialOf = async (server: TestServer) =>
      (await getRun(server, run.id)).turns.find((turn) => turn.stage === "adversarial");
    await until(async () => {
      const adversarial = await adversarialOf(first);
      return (
        (await getRun(first, run.id)).blocked !== undefined &&
        adversarial !== undefined &&
        said(first, adversarial.agentId).some((message) => message.startsWith("assistant:"))
      );
    });
    const adversarial = (await adversarialOf(first)) as PipelineTurn;
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000 });
    const stageJob = () =>
      second.services.jobs.list({
        kind: "pipelines.stage",
        key: workspaceId,
        states: ["running", "waiting"],
      })[0] as JobView;
    await until(() => stageJob().state === "waiting" && stageJob().error !== null);
    await json(await second.request("POST", `/api/pipelines/runs/${run.id}/fresh`));
    await until(async () => (await getRun(second, run.id)).state === "passed");

    expect(kinds(await getRun(second, run.id))).toEqual(["task1", "review1", "review1", "review1"]);
    expect(
      (await chat(second, adversarial.agentId)).filter(
        (message) => message === restarted(adversarial.id),
      ),
    ).toHaveLength(1);
  });

  it("gives a reviewer that Fresh agent starts the diff its round started with", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE],
        reviewer: [{ error: LIMIT }, APPROVE],
        "adversarial-reviewer": [APPROVE],
      }),
    });
    const { workspaceId, agentId, folder } = await workspace(server, "samediff", { git: true });
    userPipeline(server.paths.root, "p", GROUP);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);

    writeFileSync(join(folder, "later.txt"), "written while the group was blocked\n");
    // Committed, so the uncommitted check lets the run pass, and a new diff would list it.
    execFileSync("git", ["add", "later.txt"], { cwd: folder });
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "later"],
      { cwd: folder },
    );
    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/fresh`));
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const read = async (name: string) =>
      (
        await json<BridgeArtifactFile>(
          await asAgent(
            server,
            agentId,
            workspaceId,
          )("GET", `artifacts/file?scope=workspace&path=pipelines/${run.id}/${name}`),
        )
      ).content;
    const review = await read("review-1.diff");
    expect(review).toBe(await read("adversarial-1.diff"));
    expect(review).not.toContain("later.txt");
  });
});

describe("a stage agent's question to the asking chat", () => {
  const ASK = { ask: "Which color?" };
  const APPROVE = { summary: "Good", verdict: "approve" };
  const restartOf = (turnId: string) =>
    `user: pi-spore restarted while you worked. Continue, then call report with this turn.\n\nTurn: ${turnId}`;

  /** The question of the run's latest turn, once it is open. */
  async function openQuestion(server: TestServer, runId: string) {
    let question: PipelineTurn["question"];
    await until(async () => {
      question = (await getRun(server, runId)).turns.at(-1)?.question;
      return question !== undefined;
    });
    return question as NonNullable<PipelineTurn["question"]>;
  }

  const answer = (
    server: TestServer,
    agentId: string,
    workspaceId: string,
    questionId: string,
    text = "Blue",
  ) => asAgent(server, agentId, workspaceId)("POST", "stage-answers", { questionId, answer: text });

  it("holds the run while the question is open, with no reminder, and passes after the answer", async () => {
    const server = await start({ env: scriptEnv({ worker: [ASK, DONE] }) });
    const { workspaceId, agentId } = await workspace(server, "asks");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    const question = await openQuestion(server, run.id);
    const { workerAgentId, turns } = await getRun(server, run.id);
    const turnId = (turns[0] as PipelineTurn).id;
    await until(async () =>
      (await chat(server, workerAgentId as string)).some((line) =>
        line.startsWith("assistant: asked:"),
      ),
    );
    await until(async () =>
      (await chat(server, agentId)).some((line) => line.includes(question.id)),
    );

    const asked = (await chat(server, agentId)).find((line) =>
      line.includes(question.id),
    ) as string;
    for (const part of [
      run.id,
      "implement",
      "Which color?",
      "answer_stage",
      "request_human_input",
    ]) {
      expect(asked).toContain(part);
    }
    expect(await getRun(server, run.id)).toMatchObject({ state: "running" });
    expect(question).toEqual({
      id: question.id,
      question: "Which color?",
      askedAgentId: agentId,
      askedWorkspaceId: workspaceId,
      askedTitle: expect.any(String),
    });

    await json(await answer(server, agentId, workspaceId, question.id));
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const worker = await chat(server, workerAgentId as string);
    expect(worker).not.toContain(reminderOf(turnId));
    const reply = worker.find((line) => line.includes("Answer: Blue")) as string;
    expect(reply).toContain("Question: Which color?");
    expect(reply).toContain("Go on with the turn, then call report with this turn.");
    expect(reply).toContain(`Turn: ${turnId}`);
    expect((await getRun(server, run.id)).turns[0]?.question).toBeUndefined();
  });

  it("distinguishes asking from blocked in project status without exposing the question or error", async () => {
    const server = await start({ env: scriptEnv({ worker: [ASK, { error: LIMIT }] }) });
    const { workspaceId, agentId } = await workspace(server, "waiting");
    const {
      workspace: { projectId },
    } = await json<{ workspace: { projectId: string } }>(
      await server.request("GET", `/api/workspaces/${workspaceId}`),
    );
    const status = async () =>
      json(await server.request("GET", `/api/workspaces/projects/${projectId}/status`));
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    const question = await openQuestion(server, run.id);
    const asking = await status();
    expect(asking).toMatchObject({
      decisions: [],
      workspaces: [{ pipeline: { asking: true, blocked: false } }],
    });
    expect(JSON.stringify(asking)).not.toContain(ASK.ask);
    await json(await answer(server, agentId, workspaceId, question.id));
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);
    const blocked = await status();
    expect(blocked).toMatchObject({ workspaces: [{ pipeline: { asking: false, blocked: true } }] });
    expect(JSON.stringify(blocked)).not.toContain(LIMIT);
  });

  it("refuses an answer from another chat, and a second answer", async () => {
    const server = await start({ env: scriptEnv({ worker: [ASK, DONE] }) });
    const { workspaceId, agentId } = await workspace(server, "refused");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    const question = await openQuestion(server, run.id);
    const { workerAgentId } = await getRun(server, run.id);

    const other = await answer(server, workerAgentId as string, workspaceId, question.id);
    const missing = await answer(server, agentId, workspaceId, "nope");
    await json(await answer(server, agentId, workspaceId, question.id));
    const second = await answer(server, agentId, workspaceId, question.id, "Red");

    expect(other.status).toBe(403);
    expect(await other.json()).toMatchObject({ error: { code: "not_asked" } });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "question_not_found" } });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: { code: "question_answered" } });
  });

  it("refuses an answer after the run stopped", async () => {
    const server = await start({ env: scriptEnv({ worker: [ASK, DONE] }) });
    const { workspaceId, agentId } = await workspace(server, "stopped");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    const question = await openQuestion(server, run.id);
    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/cancel`));

    const late = await answer(server, agentId, workspaceId, question.id);

    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: { code: "turn_closed" } });
  });

  it("sends the question to the active worker chat when the asking chat is closed, and that chat gets the end message", async () => {
    const server = await start({ env: scriptEnv({ worker: [ASK, DONE] }) });
    const { workspaceId, agentId, folder } = await workspace(server, "closed");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    // The worker holds its first turn, so the chat is closed before the question.
    writeFileSync(join(folder, ".fake-pi-hold-turn"), "");
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await json(await server.request("POST", `/api/agents/${agentId}/close`));
    rmSync(join(folder, ".fake-pi-hold-turn"));

    const question = await openQuestion(server, run.id);

    expect(question.askedAgentId).not.toBe(agentId);
    expect((await getRun(server, run.id)).askingAgentId).toBe(question.askedAgentId);
    await json(await answer(server, question.askedAgentId, workspaceId, question.id));
    await until(async () => (await getRun(server, run.id)).state === "passed");
    await until(async () =>
      (await chat(server, question.askedAgentId)).some((line) =>
        line.includes(`Pipeline run ${run.id} on workspace "closed" ended passed.`),
      ),
    );
  });

  it("lets a reviewer ask, and the review goes on after the answer", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ ask: "Is this enough?" }, APPROVE] }),
    });
    const { workspaceId, agentId } = await workspace(server, "reviewer");
    userPipeline(server.paths.root, "p", withReview());
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    const question = await openQuestion(server, run.id);
    expect(question).toMatchObject({ question: "Is this enough?", askedAgentId: agentId });
    expect((await getRun(server, run.id)).turns.at(-1)?.role).toBe("reviewer");
    await json(await answer(server, agentId, workspaceId, question.id, "Yes"));

    await until(async () => (await getRun(server, run.id)).state === "passed");
  });

  it("holds only the member that asked in a parallel review group", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE],
        reviewer: [{ ask: "Is this enough?" }, APPROVE],
        "adversarial-reviewer": ["silent", APPROVE],
      }),
    });
    const { workspaceId, agentId } = await workspace(server, "group");
    const adversarialStage = ["[[stage]]", 'name = "adversarial"', 'role = "adversarial-reviewer"'];
    userPipeline(
      server.paths.root,
      "p",
      withReview("", ...adversarialStage, "with_previous = true"),
    );
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    const turnOf = async (stage: string) =>
      (await getRun(server, run.id)).turns.find((turn) => turn.stage === stage);
    const stageJob = () =>
      server.services.jobs.list({
        kind: "pipelines.stage",
        states: ["running", "waiting"],
      })[0] as JobView;

    // The reviewer asked and ended its turn; the adversarial reviewer got its reminder and reported. The step that
    // saw that report also saw the reviewer's ended turn, so only the open question keeps a reminder from it.
    await until(async () => (await turnOf("review"))?.question !== undefined);
    const review = (await turnOf("review")) as PipelineTurn;
    await until(async () =>
      (await chat(server, review.agentId)).some((line) => line.startsWith("assistant: asked:")),
    );
    await until(async () => (await turnOf("adversarial"))?.report !== undefined);
    // A job that is gone means the run ended: the reminder made the reviewer report without its answer.
    await until(
      () =>
        stageJob() === undefined || (stageJob().state === "waiting" && stageJob().step === "await"),
    );
    const adversarial = (await turnOf("adversarial")) as PipelineTurn;
    expect(await chat(server, adversarial.agentId)).toContain(reminderOf(adversarial.id));
    expect((await turnOf("review"))?.report).toBeUndefined();

    const questionId = (review.question as { id: string }).id;
    await json(await answer(server, agentId, workspaceId, questionId, "Yes"));
    await until(async () => (await getRun(server, run.id)).state === "passed");
    expect(await chat(server, review.agentId)).not.toContain(reminderOf(review.id));
  });

  it("refuses a chat that is not a stage agent with 403 not_a_stage", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId, agentId } = await workspace(server, "chatasks");

    const refused = await asAgent(server, agentId, workspaceId)("POST", "stage-questions", {
      question: "Hello?",
    });

    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "not_a_stage" } });
  });

  it("refuses a stage agent whose turn is closed with 409 turn_closed", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId } = await workspace(server, "late");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const refused = await asAgent(
      server,
      (await getRun(server, run.id)).workerAgentId as string,
      workspaceId,
    )("POST", "stage-questions", { question: "Too late?" });

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "turn_closed" } });
  });

  it("keeps the run readable after retention deleted the closed chat that was asked", async () => {
    const DAY = 86_400_000;
    const START = 1_700_000_000_000;
    const home = join(scratch, "home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "settings.json"), JSON.stringify({ retention: { days: 30 } }));
    const env = scriptEnv({ worker: [ASK, DONE] });
    const first = await start({ home, env, startAt: START });
    const { workspaceId, agentId } = await workspace(first, "gonechat");
    userPipeline(home, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(first, workspaceId), 201);
    await openQuestion(first, run.id);
    // The chat is busy with the question message for a moment; it can be closed once it is idle.
    await until(
      async () => (await first.request("POST", `/api/agents/${agentId}/close`)).status === 200,
    );
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, startAt: START + 31 * DAY, firstId: 1_000 });
    await until(async () => (await second.request("GET", `/api/agents/${agentId}`)).status === 404);

    const read = await json<{ run: PipelineRun }>(
      await second.request("GET", `/api/pipelines/runs/${run.id}`),
    );
    const listed = await json<{ runs: PipelineRun[] }>(
      await second.request("GET", `/api/pipelines/workspaces/${workspaceId}/runs`),
    );
    expect(read.run.turns.at(-1)?.question).toMatchObject({
      question: "Which color?",
      askedAgentId: agentId,
      askedTitle: agentId,
    });
    expect(listed.runs).toHaveLength(1);
  });

  it("sends no restart reminder for an open question, and the answer lets the run pass", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({ worker: [ASK, DONE] });
    const first = await start({ home, env });
    const { workspaceId, agentId } = await workspace(first, "restartask");
    userPipeline(home, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(first, workspaceId), 201);
    const question = await openQuestion(first, run.id);
    const { workerAgentId, turns } = await getRun(first, run.id);
    const turnId = (turns[0] as PipelineTurn).id;
    await until(async () =>
      (await chat(first, workerAgentId as string)).some((line) =>
        line.startsWith("assistant: asked:"),
      ),
    );
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000 });
    const stageJob = () =>
      second.services.jobs.list({
        kind: "pipelines.stage",
        states: ["running", "waiting"],
      })[0] as JobView;
    await until(() => stageJob().state === "waiting" && stageJob().step === "await");
    expect(await getRun(second, run.id)).toMatchObject({ state: "running" });
    await json(await answer(second, agentId, workspaceId, question.id));
    await until(async () => (await getRun(second, run.id)).state === "passed");

    const worker = await chat(second, workerAgentId as string);
    expect(worker).not.toContain(restartOf(turnId));
    expect(worker).not.toContain(reminderOf(turnId));
  });
});
