import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentsModuleOptions } from "@pi-spore/mod-agents/server";
import type { JobView } from "@pi-spore/module-api";
import type { TestServer } from "@pi-spore/server-core/testing";
import type { Approval, PipelineEvent, PipelineRun, PipelineTurn } from "@pi-spore/shared";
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
  LIMIT,
  modelOf,
  REVISE,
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
  untilState,
  userPipeline,
  withReview,
  workspace,
  writeTiers,
} from "./pipelines-testing.js";
import { asAgent, chat, json, until } from "./testing.js";

beforeEach(setUp);
afterEach(tearDown);

const withAdversarial = (...lines: string[]) =>
  `${IMPLEMENT}\n[[stage]]\nname = "adversarial"\nrole = "adversarial-reviewer"\n${lines.join("\n")}\n`;

describe("a stage agent whose turn failed", () => {
  /** A model server failure of the moment: Pi is alive, and its next request works. */
  const ENGINE = "the engine stopped unexpectedly (exit code 1); the next request restarts it";
  const APPROVE = { summary: "Good", verdict: "approve" };

  const launches = () =>
    readFileSync(join(scratch, "record.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string> });

  /** The provider the fake Pi writes on the agent's assistant messages: its `--provider`, else "fake". */
  const providerOf = (agentId: string) => {
    const argv = launches().find((entry) => entry.env.PI_SPORE_AGENT_ID === agentId)?.argv ?? [];
    return argv.includes("--provider") ? argv[argv.indexOf("--provider") + 1] : "fake";
  };

  const agentOf = async (server: TestServer, agentId: string) =>
    (
      await json<{ agent: { title: string; deliveryError?: string } }>(
        await server.request("GET", `/api/agents/${agentId}`),
      )
    ).agent;

  /** Starts a run of `pipeline` and waits until a stage blocks it. */
  async function blockedRun(server: TestServer, name: string, pipeline: string) {
    const { workspaceId } = await workspace(server, name);
    userPipeline(server.paths.root, "p", pipeline);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);
    return { workspaceId, run: await getRun(server, run.id) };
  }

  const retry = async (server: TestServer, runId: string) =>
    json(await server.request("POST", `/api/pipelines/runs/${runId}/retry`));
  const freshAgent = async (server: TestServer, runId: string) =>
    json(await server.request("POST", `/api/pipelines/runs/${runId}/fresh`));

  it("blocks the stage on a reviewer turn the provider refused", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ error: LIMIT }] }),
    });

    const { run } = await blockedRun(server, "refused", withReview());

    const review = run.turns[1] as PipelineTurn;
    expect(run.state).toBe("running");
    expect(run.blocked).toBe(
      `stage review: the model server ${providerOf(review.agentId)} failed for the reviewer agent "Review 1": ${LIMIT}. Retry tells the same agent to continue. Fresh agent starts a fresh reviewer agent for this turn.`,
    );
    expect(review).toMatchObject({ kind: "review", round: 1 });
    expect(review.report).toBeUndefined();
    expect(review.error).toBeUndefined();
  });

  it("starts a fresh reviewer on the role default of the retry for the same round, and passes", async () => {
    let reviewerModel = "before";
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ error: LIMIT }, APPROVE] }),
      roleDefaults: async (role) =>
        role === "reviewer" ? { provider: "fake", modelId: reviewerModel } : {},
    });
    const { workspaceId, run } = await blockedRun(server, "fresh-reviewer", withReview());
    const failed = run.turns[1] as PipelineTurn;

    reviewerModel = "after";
    await freshAgent(server, run.id);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const passed = await getRun(server, run.id);
    expect(passed.blocked).toBeUndefined();
    expect(kinds(passed)).toEqual(["task1", "review1", "review1"]);
    const fresh = passed.turns[2] as PipelineTurn;
    expect(fresh.agentId).not.toBe(failed.agentId);
    expect(fresh.report?.verdict).toBe("approve");
    expect(passed.turns[1]?.error).toBe(run.blocked);
    expect((await agentOf(server, failed.agentId)).title).toBe("Review 1 (failed)");
    const { agents } = await json<{ agents: { id: string }[] }>(
      await server.request("GET", `/api/agents?workspaceId=${workspaceId}`),
    );
    expect(agents.map((agent) => agent.id)).toContain(failed.agentId);
    const argv = launches().find((entry) => entry.env.PI_SPORE_AGENT_ID === fresh.agentId)
      ?.argv as string[];
    expect(argv[argv.indexOf("--model") + 1]).toBe("after");
  });

  it("retries a blocked run whose stage job a stray wake is running again", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ error: LIMIT }, APPROVE] }),
    });
    const { workspaceId, run } = await blockedRun(server, "stray-wake", withReview());

    // The job runs `await` again and still has its error, so the run shows `blocked` and Retry must work.
    server.services.jobs.wake("pipelines.stage", workspaceId);
    await freshAgent(server, run.id);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    expect(kinds(await getRun(server, run.id))).toEqual(["task1", "review1", "review1"]);
  });

  it("starts a fresh worker for a crashed task turn, and the run passes", async () => {
    const server = await start({ env: scriptEnv({ worker: ["crash", DONE] }) });
    const { run } = await blockedRun(server, "crashed", IMPLEMENT);
    const failed = run.turns[0] as PipelineTurn;
    expect(run.blocked).toContain("boom");
    expect(run.workerAgentId).toBe(failed.agentId);

    await freshAgent(server, run.id);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const passed = await getRun(server, run.id);
    expect(kinds(passed)).toEqual(["task1", "task1"]);
    expect(passed.turns[1]?.agentId).not.toBe(failed.agentId);
    expect(passed.workerAgentId).toBe(passed.turns[1]?.agentId);
    expect((await agentOf(server, failed.agentId)).title).toBe("implement (failed)");
  });

  it("blocks the stage when Pi refuses the task, and Fresh agent gives it to a fresh worker", async () => {
    const NO_KEY =
      "No API key found for anthropic. Use /login to log into a provider via OAuth or API key.";
    const refuse = join(scratch, "refuse");
    writeFileSync(refuse, NO_KEY);
    const server = await start({
      env: { ...scriptEnv({ worker: [DONE] }), FAKE_PI_REFUSE_FILE: refuse },
    });
    const { run } = await blockedRun(server, "no-key", IMPLEMENT);
    const failed = run.turns[0] as PipelineTurn;
    expect(run.blocked).toBe(
      `stage implement: the worker agent "implement" failed: ${NO_KEY}. Retry tells the same agent to continue. Fresh agent starts a fresh worker agent for this turn.`,
    );

    rmSync(refuse);
    await freshAgent(server, run.id);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const passed = await getRun(server, run.id);
    expect(kinds(passed)).toEqual(["task1", "task1"]);
    expect(passed.turns[1]?.agentId).not.toBe(failed.agentId);
    expect((await agentOf(server, failed.agentId)).title).toBe("implement (failed)");
    // Retry drops the old agent's refused task, so it never gets it later, such as when the workspace is resumed.
    expect((await agentOf(server, failed.agentId)).deliveryError).toBeUndefined();
  });

  it("gives a refused fix turn to a fresh worker, and the next review round runs", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, { error: LIMIT }, FIX],
        reviewer: [{ summary: "Not yet", verdict: "revise", findings: [FINDING] }, APPROVE],
      }),
    });
    const { run } = await blockedRun(server, "refused-fix", withReview("rounds = 2"));
    expect(kinds(run)).toEqual(["task1", "review1", "fix1"]);

    await freshAgent(server, run.id);
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const passed = await getRun(server, run.id);
    expect(kinds(passed)).toEqual(["task1", "review1", "fix1", "fix1", "review2"]);
    const [task, , failedFix, fix] = passed.turns as PipelineTurn[];
    expect(failedFix?.error).toContain(LIMIT);
    expect(fix?.agentId).not.toBe(task?.agentId);
    expect(passed.workerAgentId).toBe(fix?.agentId);
    expect(fix?.report?.summary).toBe(FIX.summary);
  });

  const NPM_TEST = { error: LIMIT, calls: [{ name: "bash", arguments: { command: "npm test" } }] };
  const firstMessage = async (server: TestServer, agentId: string) =>
    (await chat(server, agentId)).find((message) => message.startsWith("user: ")) as string;
  const sessionOf = (server: TestServer, agentId: string) =>
    server.store.get<{ session_file: string }>(
      "SELECT session_file FROM agents_agents WHERE id = ?",
      agentId,
    )?.session_file as string;

  it("gives the fresh worker of a task turn a handoff note, and counts the attempt", async () => {
    const server = await start({ env: scriptEnv({ worker: [NPM_TEST, DONE] }) });
    const { workspaceId, folder } = await workspace(server, "handoff", { git: true });
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);
    const failed = (await getRun(server, run.id)).turns[0] as PipelineTurn;

    // Committed, so the uncommitted check lets the fresh worker's report through.
    writeFileSync(join(folder, "half-done.txt"), "the failed agent's work\n");
    execFileSync("git", ["add", "half-done.txt"], { cwd: folder });
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "half"],
      { cwd: folder },
    );
    await freshAgent(server, run.id);
    const passed = await passedRun(server, run.id);

    const fresh = passed.turns[1] as PipelineTurn;
    expect(fresh.agentId).not.toBe(failed.agentId);
    expect(fresh.attempts).toBe(2);
    const note = await firstMessage(server, fresh.agentId);
    expect(note).toContain("This is attempt 2 of this turn.");
    expect(note).toContain('The last agent "implement');
    expect(note).toContain(`Its session file: ${sessionOf(server, failed.agentId)}`);
    expect(note).toContain('- bash {"command":"npm test"}');
    expect(note).toContain("Committed since main:\n- added half-done.txt (+1 -0)");
    expect(note).toContain("Uncommitted:\n(none)");
    expect(note).toContain("## Brief");
    expect(note).not.toContain("Retry tells the same agent");
  });

  it("gives the fresh worker of a fix turn a handoff note before the findings", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, NPM_TEST, FIX],
        reviewer: [{ summary: "Not yet", verdict: "revise", findings: [FINDING] }, APPROVE],
      }),
    });
    const { run } = await blockedRun(server, "handoff-fix", withReview("rounds = 2"));

    await freshAgent(server, run.id);
    const passed = await passedRun(server, run.id);

    const fix = passed.turns[3] as PipelineTurn;
    expect(fix).toMatchObject({ kind: "fix", attempts: 2 });
    const note = await firstMessage(server, fix.agentId);
    expect(note).toContain("This is attempt 2 of this turn.");
    expect(note).toContain('- bash {"command":"npm test"}');
    expect(note).toContain("(no version control shows the changes)");
    expect(note).toContain('The reviewer of stage "review" asked for changes.');
    expect(note).toContain("1. [important] Missing null check (a.txt:2)");
  });

  it("hands the latest failed fix worker's work to the next fresh worker", async () => {
    const CHECK = {
      error: LIMIT,
      calls: [{ name: "bash", arguments: { command: "npm run check" } }],
    };
    const server = await start({
      env: scriptEnv({
        worker: [DONE, NPM_TEST, CHECK, FIX],
        reviewer: [{ summary: "Not yet", verdict: "revise", findings: [FINDING] }, APPROVE],
      }),
    });
    const { run } = await blockedRun(server, "handoff-fix-twice", withReview("rounds = 2"));
    await freshAgent(server, run.id);
    await until(async () => {
      const again = await getRun(server, run.id);
      return again.turns.length === 4 && again.blocked !== undefined;
    });
    const second = (await getRun(server, run.id)).turns[3] as PipelineTurn;

    await freshAgent(server, run.id);
    const passed = await passedRun(server, run.id);

    expect(kinds(passed)).toEqual(["task1", "review1", "fix1", "fix1", "fix1", "review2"]);
    const fix = passed.turns[4] as PipelineTurn;
    expect(fix).toMatchObject({ kind: "fix", attempts: 3 });
    const note = await firstMessage(server, fix.agentId);
    expect(note).toContain("This is attempt 3 of this turn.");
    expect(note).toContain(`Its session file: ${sessionOf(server, second.agentId)}`);
    expect(note).toContain('- bash {"command":"npm run check"}');
    expect(note).not.toContain('"npm test"');
    expect((await agentOf(server, second.agentId)).title).toBe("review (failed)");
    const first = passed.turns[2] as PipelineTurn;
    expect((await agentOf(server, first.agentId)).title).toBe("implement (failed)");
  });

  const continueOf = (turnId: string, failure: string, attempt: number) =>
    [
      `user: Your last turn failed: ${failure}. This is attempt ${attempt} of this turn.`,
      "Check where you stopped (git status, your last tool results), then finish the turn and call report with this turn as before.",
      "",
      `Turn: ${turnId}`,
    ].join("\n");
  const continues = async (server: TestServer, agentId: string) =>
    (await chat(server, agentId)).filter((message) =>
      message.startsWith("user: Your last turn failed: "),
    );
  const nudgeOf = (turnId: string, failure: string) =>
    [
      `user: Your model call failed: ${failure}.`,
      "Check where you stopped (git status, your last tool results), then finish the turn and call report with this turn.",
      "",
      `Turn: ${turnId}`,
    ].join("\n");
  const nudges = async (server: TestServer, agentId: string) =>
    (await chat(server, agentId)).filter((message) =>
      message.startsWith("user: Your model call failed: "),
    );
  const passedRun = async (server: TestServer, runId: string) => {
    await until(async () => (await getRun(server, runId)).state === "passed");
    return getRun(server, runId);
  };

  it("names the model server, and Retry tells the same worker to continue the turn", async () => {
    const server = await start({ env: scriptEnv({ worker: [{ error: LIMIT }, DONE] }) });
    const { run } = await blockedRun(server, "continue", IMPLEMENT);
    const turn = run.turns[0] as PipelineTurn;
    expect(run.blocked).toBe(
      `stage implement: the model server ${providerOf(turn.agentId)} failed for the worker agent "implement": ${LIMIT}. Retry tells the same agent to continue. Fresh agent starts a fresh worker agent for this turn.`,
    );

    await retry(server, run.id);
    const passed = await passedRun(server, run.id);

    expect(kinds(passed)).toEqual(["task1"]);
    const [continued] = passed.turns as PipelineTurn[];
    expect(continued).toMatchObject({ id: turn.id, agentId: turn.agentId, attempts: 2 });
    expect(continued?.error).toBeUndefined();
    expect(continued?.report?.summary).toBe("Done");
    expect(await continues(server, turn.agentId)).toEqual([continueOf(turn.id, LIMIT, 2)]);
    expect((await agentOf(server, turn.agentId)).title).toBe("implement");
    // A usage limit blocks at once: a nudge would fail the same way.
    expect(await nudges(server, turn.agentId)).toEqual([]);
  });

  it("nudges the worker once on a model server error, and the run passes with no Retry", async () => {
    const server = await start({ env: scriptEnv({ worker: [{ error: ENGINE }, DONE] }) });
    const { workspaceId } = await workspace(server, "nudge");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    const passed = await passedRun(server, run.id);

    expect(passed.blocked).toBeUndefined();
    expect(kinds(passed)).toEqual(["task1"]);
    const task = passed.turns[0] as PipelineTurn;
    // The same agent went on: one turn with one attempt (the view omits `attempts` then), still the run's worker.
    expect(task).toMatchObject({ agentId: passed.workerAgentId as string });
    expect(task.attempts).toBeUndefined();
    expect(task.report?.summary).toBe("Done");
    expect((await agentOf(server, task.agentId)).title).toBe("implement");
    expect(await nudges(server, task.agentId)).toEqual([nudgeOf(task.id, ENGINE)]);
  });

  it("blocks on the second model server error, and Retry gives the turn a fresh nudge", async () => {
    const server = await start({
      env: scriptEnv({ worker: [{ error: ENGINE }, { error: ENGINE }, { error: ENGINE }, DONE] }),
    });
    const { run } = await blockedRun(server, "nudge-twice", IMPLEMENT);
    const turn = run.turns[0] as PipelineTurn;
    expect(run.blocked).toBe(
      `stage implement: the model server ${providerOf(turn.agentId)} failed for the worker agent "implement": ${ENGINE}. Retry tells the same agent to continue. Fresh agent starts a fresh worker agent for this turn.`,
    );
    expect(await nudges(server, turn.agentId)).toEqual([nudgeOf(turn.id, ENGINE)]);

    await retry(server, run.id);
    const passed = await passedRun(server, run.id);

    expect(kinds(passed)).toEqual(["task1"]);
    expect(passed.turns[0]).toMatchObject({ id: turn.id, agentId: turn.agentId, attempts: 2 });
    expect(await continues(server, turn.agentId)).toEqual([continueOf(turn.id, ENGINE, 2)]);
    // The Retry reset the nudge, so the third error got one more.
    expect(await nudges(server, turn.agentId)).toEqual([
      nudgeOf(turn.id, ENGINE),
      nudgeOf(turn.id, ENGINE),
    ]);
  });

  it("restarts the same worker on its session file when its Pi process exited", async () => {
    const server = await start({ env: scriptEnv({ worker: ["crash", DONE] }) });
    const { run } = await blockedRun(server, "continue-crash", IMPLEMENT);
    const turn = run.turns[0] as PipelineTurn;

    await retry(server, run.id);
    const passed = await passedRun(server, run.id);

    expect(passed.turns).toHaveLength(1);
    expect(passed.turns[0]).toMatchObject({ id: turn.id, agentId: turn.agentId, attempts: 2 });
    const own = launches().filter((entry) => entry.env.PI_SPORE_AGENT_ID === turn.agentId);
    expect(own).toHaveLength(2);
    const argv = own[1]?.argv as string[];
    const session = server.store.get<{ session_file: string }>(
      "SELECT session_file FROM agents_agents WHERE id = ?",
      turn.agentId,
    )?.session_file;
    expect(argv[argv.indexOf("--session") + 1]).toBe(session);
  });

  it("counts one attempt more for each Retry", async () => {
    const server = await start({
      env: scriptEnv({ worker: [{ error: LIMIT }, { error: LIMIT }, DONE] }),
    });
    const { run } = await blockedRun(server, "attempts", IMPLEMENT);
    const turn = run.turns[0] as PipelineTurn;

    await retry(server, run.id);
    await until(async () => {
      const again = await getRun(server, run.id);
      return again.turns[0]?.attempts === 2 && again.blocked !== undefined;
    });
    await retry(server, run.id);
    const passed = await passedRun(server, run.id);

    expect(passed.turns).toHaveLength(1);
    expect(passed.turns[0]).toMatchObject({ id: turn.id, agentId: turn.agentId, attempts: 3 });
    expect(await continues(server, turn.agentId)).toEqual([
      continueOf(turn.id, LIMIT, 2),
      continueOf(turn.id, LIMIT, 3),
    ]);
  });

  it("continues the same reviewer on Retry", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [{ error: LIMIT }, APPROVE] }),
    });
    const { run } = await blockedRun(server, "continue-review", withReview());
    const review = run.turns[1] as PipelineTurn;

    await retry(server, run.id);
    const passed = await passedRun(server, run.id);

    expect(kinds(passed)).toEqual(["task1", "review1"]);
    expect(passed.turns[1]).toMatchObject({ id: review.id, agentId: review.agentId, attempts: 2 });
    expect(passed.turns[1]?.report?.verdict).toBe("approve");
  });

  it("continues the same worker in a fix turn on Retry", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, { error: LIMIT }, FIX],
        reviewer: [{ summary: "Not yet", verdict: "revise", findings: [FINDING] }, APPROVE],
      }),
    });
    const { run } = await blockedRun(server, "continue-fix", withReview("rounds = 2"));
    const fix = run.turns[2] as PipelineTurn;

    await retry(server, run.id);
    const passed = await passedRun(server, run.id);

    expect(kinds(passed)).toEqual(["task1", "review1", "fix1", "review2"]);
    expect(passed.turns[2]).toMatchObject({ id: fix.id, agentId: fix.agentId, attempts: 2 });
    expect(fix.agentId).toBe(run.turns[0]?.agentId);
    expect(passed.turns[2]?.report?.summary).toBe(FIX.summary);
  });

  it("continues a worker that ended its turn twice without a report", async () => {
    const server = await start({ env: scriptEnv({ worker: ["silent", "silent", DONE] }) });
    const { run } = await blockedRun(server, "continue-silent", IMPLEMENT);
    const turn = run.turns[0] as PipelineTurn;

    await retry(server, run.id);
    const passed = await passedRun(server, run.id);

    expect(passed.turns).toHaveLength(1);
    expect(passed.turns[0]).toMatchObject({ id: turn.id, agentId: turn.agentId, attempts: 2 });
    expect(await continues(server, turn.agentId)).toEqual([
      continueOf(turn.id, "you ended your turn twice without a report", 2),
    ]);
  });

  it("sends the continue message of a Retry on a paused run only after Resume", async () => {
    const server = await start({ env: scriptEnv({ worker: [{ error: LIMIT }, DONE] }) });
    const { workspaceId, run } = await blockedRun(server, "continue-paused", IMPLEMENT);
    const turn = run.turns[0] as PipelineTurn;
    const stageJob = () =>
      server.services.jobs.list({ kind: "pipelines.stage", key: workspaceId }).at(-1) as JobView;
    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/pause`));

    const before = stageJob().updatedAt;
    await retry(server, run.id);
    await until(() => stageJob().state === "waiting" && stageJob().updatedAt > before);
    expect(await continues(server, turn.agentId)).toEqual([]);

    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/resume`));
    const passed = await passedRun(server, run.id);

    expect(passed.turns[0]).toMatchObject({ id: turn.id, attempts: 2 });
    expect(await continues(server, turn.agentId)).toEqual([continueOf(turn.id, LIMIT, 2)]);
    expect((await chat(server, turn.agentId)).filter((m) => m === resumeMessage(turn.id))).toEqual(
      [],
    );
  });

  it("stays blocked after a restart and starts no new stage agent", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({ worker: [DONE], reviewer: [{ error: LIMIT }, APPROVE] });
    const first = await start({ home, env });
    const { workspaceId, run } = await blockedRun(first, "restart-blocked", withReview());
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

    const after = await getRun(second, run.id);
    expect(after.blocked).toBe(run.blocked);
    // An open turn's model is its agent's live one, and the new server has no process for the stage agent that
    // already ended. Every stored field of the turns is the same.
    const stored = (turns: PipelineTurn[]) => turns.map((turn) => ({ ...turn, model: undefined }));
    expect(stored(after.turns)).toEqual(stored(run.turns));
    expect(launches().filter((launch) => launch.env.PI_SPORE_CHAT_KIND === "stage")).toHaveLength(
      2,
    );
  });
});

describe("a stage agent that ends its turn without a report", () => {
  const reminders = async (server: TestServer, agentId: string, turnId: string) =>
    (await chat(server, agentId)).filter((message) => message === reminderOf(turnId));

  /** Starts a run of IMPLEMENT and waits until a stage blocks it. */
  async function blockedRun(server: TestServer, name: string) {
    const { workspaceId, agentId } = await workspace(server, name);
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);
    return { agentId, run: await getRun(server, run.id) };
  }

  it("reminds the worker once, and the run passes when it reports after that", async () => {
    const server = await start({ env: scriptEnv({ worker: ["silent", DONE] }) });
    const { workspaceId } = await workspace(server, "reminded");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    await until(async () => (await getRun(server, run.id)).state === "passed");

    const passed = await getRun(server, run.id);
    const [turn] = passed.turns as PipelineTurn[];
    expect(passed.turns).toHaveLength(1);
    expect(turn?.report?.summary).toBe("Done");
    expect(
      await reminders(server, passed.workerAgentId as string, turn?.id as string),
    ).toHaveLength(1);
  });

  it("blocks the run when the worker ends its turn twice without a report, and tells the asking chat once", async () => {
    const server = await start({ env: scriptEnv({ worker: ["silent", "silent"] }) });

    const { agentId, run } = await blockedRun(server, "twice");

    const [turn] = run.turns as PipelineTurn[];
    expect(run.state).toBe("running");
    expect(run.blocked).toBe(
      'stage implement: the worker agent "implement" ended its turn twice without a report. Retry tells the same agent to continue. Fresh agent starts a fresh worker agent for this turn.',
    );
    expect(await reminders(server, run.workerAgentId as string, turn?.id as string)).toHaveLength(
      1,
    );
    const messages = async () =>
      (await chat(server, agentId)).filter(
        (line) => line.startsWith("user: ") && line.includes("is blocked at stage"),
      );
    await until(async () => (await messages()).length > 0);
    expect(await messages()).toHaveLength(1);
    expect((await messages())[0]).toContain("ended its turn twice without a report");
  });

  it("starts a fresh worker on Fresh agent, and the run passes", async () => {
    const server = await start({ env: scriptEnv({ worker: ["silent", "silent", DONE] }) });
    const { run } = await blockedRun(server, "retry");
    const stuck = run.workerAgentId as string;

    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/fresh`));
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const passed = await getRun(server, run.id);
    const last = passed.turns.at(-1) as PipelineTurn;
    expect(last.agentId).not.toBe(stuck);
    expect(last.report?.summary).toBe("Done");
    const { agent } = await json<{ agent: { title: string } }>(
      await server.request("GET", `/api/agents/${stuck}`),
    );
    expect(agent.title).toBe("implement (failed)");
  });

  it("keeps the reminder across a restart, so the next end without a report blocks", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({ worker: ["silent", "hang", "silent"] });
    const first = await start({ home, env });
    const { workspaceId } = await workspace(first, "restart");
    userPipeline(home, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(first, workspaceId), 201);
    await until(async () => (await getRun(first, run.id)).turns.length > 0);
    const { workerAgentId, turns } = await getRun(first, run.id);
    const turnId = turns[0]?.id as string;
    await until(async () => (await reminders(first, workerAgentId as string, turnId)).length > 0);
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000 });
    await until(async () => (await getRun(second, run.id)).blocked !== undefined);

    expect((await getRun(second, run.id)).blocked).toContain(
      "ended its turn twice without a report",
    );
    expect(await reminders(second, workerAgentId as string, turnId)).toHaveLength(1);
  });
});

const resumeMessage = (turnId: string) =>
  `user: The user resumed the pipeline. Finish the work, then call report with this turn.\n\nTurn: ${turnId}`;

describe("pause and resume", () => {
  const APPROVE = { summary: "Good", verdict: "approve" };
  const pause = (server: TestServer, runId: string) =>
    server.request("POST", `/api/pipelines/runs/${runId}/pause`);
  const resume = (server: TestServer, runId: string) =>
    server.request("POST", `/api/pipelines/runs/${runId}/resume`);
  const stageJob = (server: TestServer, workspaceId: string) =>
    server.services.jobs.list({ kind: "pipelines.stage", key: workspaceId }).at(-1) as JobView;
  /** Runs `act`, then waits until the stage job has taken a step and waits again, so a missing pause shows up. */
  async function settleAfter(server: TestServer, workspaceId: string, act: () => Promise<unknown>) {
    const before = stageJob(server, workspaceId).updatedAt;
    await act();
    await until(() => {
      const job = stageJob(server, workspaceId);
      return job.state === "waiting" && job.updatedAt > before;
    });
  }
  const reportAs = async (server: TestServer, turn: PipelineTurn, body: object, ws: string) =>
    json(await asAgent(server, turn.agentId, ws)("POST", "reports", { turn: turn.id, ...body }));

  it("starts no round 2 reviewer while a fix turn's report waits, and goes on after Resume", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, "hang"], reviewer: [REVISE, APPROVE] }),
    });
    const { workspaceId } = await workspace(server, "pause-fix");
    userPipeline(server.paths.root, "p", withReview("rounds = 2"));
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).turns.length === 3);

    const paused = await json<{ run: PipelineRun }>(await pause(server, run.id));
    expect(paused.run).toMatchObject({ state: "running", paused: true });
    const fix = (await getRun(server, run.id)).turns[2] as PipelineTurn;
    await settleAfter(server, workspaceId, () =>
      reportAs(server, fix, { summary: "Fixed" }, workspaceId),
    );

    const held = await getRun(server, run.id);
    expect(kinds(held)).toEqual(["task1", "review1", "fix1"]);
    expect(held).toMatchObject({ state: "running", paused: true });
    expect(held.turns[2]?.report?.summary).toBe("Fixed");

    const resumed = await json<{ run: PipelineRun }>(await resume(server, run.id));
    expect(resumed.run.paused).toBeUndefined();
    await until(async () => (await getRun(server, run.id)).state === "passed");
    expect(kinds(await getRun(server, run.id))).toEqual(["task1", "review1", "fix1", "review2"]);
  });

  it("starts no fix turn while a review's report waits, and starts it after Resume", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE, { summary: "Fixed" }], reviewer: ["hang", APPROVE] }),
    });
    const { workspaceId } = await workspace(server, "pause-review");
    userPipeline(server.paths.root, "p", withReview("rounds = 2"));
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).turns.length === 2);
    await json(await pause(server, run.id));
    const review = (await getRun(server, run.id)).turns[1] as PipelineTurn;
    await until(() => said(server, review.agentId).some((m) => m.startsWith("assistant:")));

    await settleAfter(server, workspaceId, () => reportAs(server, review, REVISE, workspaceId));

    const held = await getRun(server, run.id);
    expect(kinds(held)).toEqual(["task1", "review1"]);
    expect(held.paused).toBe(true);

    await json(await resume(server, run.id));
    await until(async () => (await getRun(server, run.id)).state === "passed");
    expect(kinds(await getRun(server, run.id))).toEqual(["task1", "review1", "fix1", "review2"]);
  });

  it("stays paused and starts nothing after a restart, and Resume goes on to the end", async () => {
    const home = join(scratch, "home");
    const env = scriptEnv({
      worker: [DONE, "hang", { summary: "Fixed after resume" }],
      reviewer: [REVISE, APPROVE],
    });
    const first = await start({ home, env });
    const { workspaceId } = await workspace(first, "pause-restart");
    userPipeline(home, "p", withReview("rounds = 2"));
    const { run } = await json<{ run: PipelineRun }>(await startRun(first, workspaceId), 201);
    await until(async () => (await getRun(first, run.id)).turns.length === 3);
    await json(await pause(first, run.id));
    const entry = servers.pop();
    await entry?.agents.manager().stopAll();
    entry?.server.close();

    const second = await start({ home, env, firstId: 1_000, startAt: 1_700_000_100_000 });
    await until(() => stageJob(second, workspaceId).state === "waiting");

    const held = await getRun(second, run.id);
    expect(held).toMatchObject({ state: "running", paused: true });
    expect(kinds(held)).toEqual(["task1", "review1", "fix1"]);
    expect(held.blocked).toBeUndefined();

    await json(await resume(second, run.id));
    await until(async () => (await getRun(second, run.id)).state === "passed");
    expect(kinds(await getRun(second, run.id))).toEqual(["task1", "review1", "fix1", "review2"]);
  });

  it("sends no reminder to a turn that ends without a report during the pause, and one resume message after Resume", async () => {
    const server = await start({ env: scriptEnv({ worker: ["silent", DONE] }) });
    const { workspaceId, folder } = await workspace(server, "pause-silent");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    // The worker holds its first turn until the run is paused, so its silent end falls in the pause.
    const hold = join(folder, ".fake-pi-hold-turn");
    writeFileSync(hold, "");
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).workerAgentId !== undefined);
    const { workerAgentId, turns } = await getRun(server, run.id);
    const workerId = workerAgentId as string;
    const turnId = turns[0]?.id as string;
    await json(await pause(server, run.id));

    rmSync(hold);
    await until(() => said(server, workerId).some((message) => message.startsWith("assistant:")));
    await until(
      async () =>
        (
          await json<{ agent: { status: string } }>(
            await server.request("GET", `/api/agents/${workerId}`),
          )
        ).agent.status === "idle",
    );
    await settleAfter(server, workspaceId, async () =>
      server.services.jobs.wake("pipelines.stage", workspaceId),
    );

    const held = await getRun(server, run.id);
    expect(held).toMatchObject({ state: "running", paused: true });
    expect(held.blocked).toBeUndefined();
    expect(await chat(server, workerId)).not.toContain(reminderOf(turnId));

    await json(await resume(server, run.id));
    await until(async () => (await getRun(server, run.id)).state === "passed");
    const messages = await chat(server, workerId);
    expect(messages.filter((message) => message === resumeMessage(turnId))).toHaveLength(1);
    expect(messages).not.toContain(reminderOf(turnId));
  });

  it("starts no reviewer when Pause lands while the advance step reads, and starts it after Resume", async () => {
    let entered = false;
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [APPROVE] }),
      roleDefaults: async (role) => {
        if (role === "reviewer") {
          entered = true;
          await released;
        }
        return {};
      },
    });
    const { workspaceId } = await workspace(server, "pause-advance");
    userPipeline(server.paths.root, "p", withReview());
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(() => entered);
    await json(await pause(server, run.id));
    const before = stageJob(server, workspaceId).updatedAt;

    release();
    await until(() => {
      const job = stageJob(server, workspaceId);
      return job.state === "waiting" && job.updatedAt > before;
    });

    const held = await getRun(server, run.id);
    expect(kinds(held)).toEqual(["task1"]);
    expect(held).toMatchObject({ state: "running", paused: true });

    await json(await resume(server, run.id));
    await until(async () => (await getRun(server, run.id)).state === "passed");
    expect(kinds(await getRun(server, run.id))).toEqual(["task1", "review1"]);
  });

  it("starts no fresh fix worker when Pause lands while the handoff note reads, and starts it after Resume", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, { error: LIMIT }, FIX],
        reviewer: [{ summary: "Not yet", verdict: "revise", findings: [FINDING] }, APPROVE],
      }),
    });
    const manager = (servers.at(-1) as (typeof servers)[number]).agents.manager();
    const real = manager.handoff.bind(manager);
    let entered = false;
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    manager.handoff = async (id) => {
      entered = true;
      await released;
      return real(id);
    };
    const { workspaceId } = await workspace(server, "pause-handoff");
    userPipeline(server.paths.root, "p", withReview("rounds = 2"));
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);
    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/fresh`));
    await until(() => entered);
    await json(await pause(server, run.id));
    const before = stageJob(server, workspaceId).updatedAt;

    release();
    await until(() => {
      const job = stageJob(server, workspaceId);
      return job.state === "waiting" && job.updatedAt > before;
    });

    const held = await getRun(server, run.id);
    expect(kinds(held)).toEqual(["task1", "review1", "fix1"]);
    expect(held).toMatchObject({ state: "running", paused: true });
    await json(await resume(server, run.id));
    await until(async () => (await getRun(server, run.id)).state === "passed");
    expect(kinds(await getRun(server, run.id))).toEqual([
      "task1",
      "review1",
      "fix1",
      "fix1",
      "review2",
    ]);
  });

  /**
   * Holds `endedRun` from its `from`-th true answer on, until `release`: the pipeline's `await` step is then mid-read
   * when the test pauses.
   */
  function holdEndedRun(from: number) {
    const manager = (servers.at(-1) as (typeof servers)[number]).agents.manager();
    const real = manager.endedRun.bind(manager);
    let ended = 0;
    let entered = false;
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    manager.endedRun = async (id) => {
      if (!(await real(id))) return false;
      ended += 1;
      if (ended >= from) {
        entered = true;
        await released;
      }
      return true;
    };
    return { entered: () => entered, release: () => release() };
  }

  /** Starts a run of IMPLEMENT, pauses it while `endedRun` is held, and releases the read; the job settles. */
  async function pauseDuringEndedRun(server: TestServer, name: string, from: number) {
    const held = holdEndedRun(from);
    const { workspaceId } = await workspace(server, name);
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(() => held.entered());
    await json(await pause(server, run.id));
    const before = stageJob(server, workspaceId).updatedAt;
    held.release();
    await until(() => {
      const job = stageJob(server, workspaceId);
      return job.state === "waiting" && job.updatedAt > before;
    });
    const stopped = await getRun(server, run.id);
    return { run: stopped, workerId: stopped.workerAgentId as string, workspaceId };
  }

  it("sends no reminder when Pause lands while await reads whether the turn ended", async () => {
    const server = await start({ env: scriptEnv({ worker: ["silent", DONE] }) });

    const { run, workerId } = await pauseDuringEndedRun(server, "pause-reminder", 1);

    const turnId = run.turns[0]?.id as string;
    expect(run).toMatchObject({ state: "running", paused: true });
    expect(await chat(server, workerId)).not.toContain(reminderOf(turnId));
    await json(await resume(server, run.id));
    await until(async () => (await getRun(server, run.id)).state === "passed");
    const messages = await chat(server, workerId);
    expect(messages.filter((message) => message === resumeMessage(turnId))).toHaveLength(1);
    expect(messages).not.toContain(reminderOf(turnId));
  });

  it("raises no missing-report block when Pause lands while await reads the second end of a turn", async () => {
    const server = await start({ env: scriptEnv({ worker: ["silent", "silent", DONE] }) });

    const { run, workspaceId } = await pauseDuringEndedRun(server, "pause-block", 2);

    expect(run).toMatchObject({ state: "running", paused: true });
    // A later step run clears a block at once, so the events the browser saw are the record of one.
    const seen = (server.events.eventsOf(`pipelines:${workspaceId}`) as PipelineEvent[]).flatMap(
      (event) => (event.type === "runs" ? event.runs.filter((entry) => entry.blocked) : []),
    );
    expect(seen).toEqual([]);
    await json(await resume(server, run.id));
    await until(async () => (await getRun(server, run.id)).state === "passed");
    expect((await getRun(server, run.id)).blocked).toBeUndefined();
  });

  it("answers 409 to Pause on an ended run and to Resume on a run that is not paused", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang", DONE] }) });
    const { workspaceId } = await workspace(server, "pause-409");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { runId } = await startAndWork(server, workspaceId);

    const notPaused = await resume(server, runId);
    expect(notPaused.status).toBe(409);
    expect(await notPaused.json()).toMatchObject({ error: { code: "run_not_paused" } });
    await json(await server.request("POST", `/api/pipelines/runs/${runId}/cancel`));

    const ended = await pause(server, runId);
    expect(ended.status).toBe(409);
    expect(await ended.json()).toMatchObject({ error: { code: "run_not_running" } });
  });

  it("makes a repeated Pause a no-op", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId } = await workspace(server, "pause-twice");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { runId } = await startAndWork(server, workspaceId);

    await json(await pause(server, runId));
    const again = await json<{ run: PipelineRun }>(await pause(server, runId));

    expect(again.run.paused).toBe(true);
  });

  it("labels the asking chat Pipeline paused, and lists it as working", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId, agentId } = await workspace(server, "pause-label");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { runId } = await startAndWork(server, workspaceId);
    const label = async () =>
      (
        await json<{ agent: { workingFor?: string } }>(
          await server.request("GET", `/api/agents/${agentId}`),
        )
      ).agent.workingFor;
    await until(async () => (await label()) === "Pipeline: implement");

    await json(await pause(server, runId));
    await until(async () => (await label()) === "Pipeline paused");

    await json(await resume(server, runId));
    await until(async () => (await label()) === "Pipeline: implement");
  });
});

describe("uncommitted work", () => {
  const commitAll = (folder: string) => {
    execFileSync("git", ["add", "."], { cwd: folder });
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "work"],
      { cwd: folder },
    );
  };
  const blockedFor = (name: string, files: string) =>
    `uncommitted changes in workspace "${name}": 1 file (${files}). Commit them, then Retry.`;
  const refusals = async (server: TestServer, agentId: string) =>
    (await chat(server, agentId)).filter((message) =>
      message.startsWith("assistant: report failed: 409 uncommitted_changes"),
    );

  /** A git workspace with an untracked `extra.txt`, and a run of IMPLEMENT whose worker reports twice. */
  async function dirtyRun(server: TestServer, name: string) {
    const { workspaceId, folder } = await workspace(server, name, { git: true });
    writeFileSync(join(folder, "extra.txt"), "left over\n");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
    await until(async () => (await getRun(server, run.id)).blocked !== undefined);
    return { folder, run: await getRun(server, run.id) };
  }

  it("refuses the worker's first report once, naming the uncommitted file", async () => {
    const server = await start({ env: scriptEnv({ worker: ["hang"] }) });
    const { workspaceId, folder } = await workspace(server, "refused", { git: true });
    writeFileSync(join(folder, "extra.txt"), "left over\n");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { runId, workerId } = await startAndWork(server, workspaceId);
    const turn = (await getRun(server, runId)).turns[0] as PipelineTurn;
    const worker = asAgent(server, workerId, workspaceId);
    holdJobs(server);

    const first = await worker("POST", "reports", { turn: turn.id, summary: "Done" });
    const second = await worker("POST", "reports", { turn: turn.id, summary: "Done" });

    expect(first.status).toBe(409);
    expect(await first.json()).toEqual({
      error: {
        code: "uncommitted_changes",
        message: `The workspace has uncommitted files: extra.txt. Commit them, then call report again with turn ${turn.id}.`,
      },
    });
    expect((await json<{ turn: PipelineTurn }>(second)).turn.report?.summary).toBe("Done");
  });

  it("blocks the run when the worker reports again with the file still there", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE, DONE] }) });

    const { run } = await dirtyRun(server, "dirty");

    expect(run.state).toBe("running");
    expect(run.blocked).toBe(blockedFor("dirty", "extra.txt"));
    expect(run.turns).toHaveLength(1);
    expect(run.turns[0]?.report?.summary).toBe("Done");
    expect(await refusals(server, run.workerAgentId as string)).toEqual([
      `assistant: report failed: 409 uncommitted_changes: The workspace has uncommitted files: extra.txt. Commit them, then call report again with turn ${run.turns[0]?.id}.`,
    ]);
  });

  it("blocks the run for a staged change that the working copy undid", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE, DONE] }) });
    const { workspaceId, folder } = await workspace(server, "staged", { git: true });
    writeFileSync(join(folder, "a.txt"), "one\nstaged line\n");
    execFileSync("git", ["add", "a.txt"], { cwd: folder });
    writeFileSync(join(folder, "a.txt"), "one\n");
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    await until(async () => (await getRun(server, run.id)).blocked !== undefined);

    const blocked = await getRun(server, run.id);
    expect(blocked.blocked).toBe(blockedFor("staged", "a.txt"));
    expect(await refusals(server, blocked.workerAgentId as string)).toHaveLength(1);
  });

  it("passes on Retry after the file is committed", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE, DONE] }) });
    const { folder, run } = await dirtyRun(server, "retried");

    commitAll(folder);
    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/retry`));

    await untilState(server, run.id, "passed");
  });

  it("passes a clean workspace with no refusal", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const { workspaceId, folder } = await workspace(server, "clean", { git: true });
    writeFileSync(join(folder, "work.txt"), "committed\n");
    commitAll(folder);
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    await untilState(server, run.id, "passed");

    const passed = await getRun(server, run.id);
    expect(await refusals(server, passed.workerAgentId as string)).toEqual([]);
    expect(passed.turns).toHaveLength(1);
  });

  it("blocks the run at decide for a file a gate left", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    const write = `require("node:fs").writeFileSync("left.txt", "")`;
    const { workspaceId } = await workspace(server, "gated", {
      git: true,
      config: `[actions.check]\nrun = ${JSON.stringify([process.execPath, "-e", write])}\n`,
    });
    userPipeline(
      server.paths.root,
      "p",
      `${IMPLEMENT}\n[[stage]]\nname = "gates"\ngates = ["check"]\n`,
    );
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    await until(async () => (await getRun(server, run.id)).blocked !== undefined);

    const blocked = await getRun(server, run.id);
    expect(blocked).toMatchObject({ state: "running", stageIndex: 1 });
    expect(blocked.blocked).toBe(blockedFor("gated", "left.txt"));
    expect(await refusals(server, blocked.workerAgentId as string)).toEqual([]);
  });
});

describe("the local implementer question", () => {
  const PINNED = `id = "p"

[[stage]]
name = "implement"
role = "worker"
model = "claude-bridge/claude-sonnet-5-5"
`;
  const ROUTED = PINNED.replace('model = "claude-bridge/claude-sonnet-5-5"', 'tier = "route"');

  /** A fresh Claude plan snapshot: the test clock starts at the default `startAt`, so this is seen now. */
  const writeClaude = (home: string, weekly: number) => {
    mkdirSync(join(home, "usage"), { recursive: true });
    writeFileSync(
      join(home, "usage", "claude.json"),
      JSON.stringify({
        plan: "claude",
        source: "test",
        seenAt: 1_700_000_000_000,
        windows: { "7d": { utilization: weekly, seenAt: 1_700_000_000_000 } },
      }),
    );
  };

  const openApprovals = async (server: TestServer) =>
    (
      await json<{ approvals: Approval[] }>(
        await server.request("GET", "/api/attention/approvals?state=open"),
      )
    ).approvals;

  const decide = async (server: TestServer, how: "approve" | "decline") => {
    const [approval] = await openApprovals(server);
    await json(await server.request("POST", `/api/attention/approvals/${approval?.id}/${how}`, {}));
  };

  it("files one approval and starts no worker while it is open, even after a retry", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    writeClaude(server.paths.root, 0.8);
    const { run } = await runUntil(server, "ask", PINNED, "waiting_user");

    const stageJob = () =>
      server.services.jobs.list({
        kind: "pipelines.stage",
        states: ["running", "waiting"],
      })[0] as JobView;
    await until(() => stageJob().state === "waiting");
    await json(await server.request("POST", `/api/jobs/${stageJob().id}/retry`));
    await until(() => stageJob().state === "waiting");

    const approvals = await openApprovals(server);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      kind: "pipeline-local-implementer",
      title: 'Switch stage "implement" to the local implementer?',
      subject: { runId: run.id },
      agentId: run.askingAgentId,
    });
    expect(approvals[0]?.reason).toContain("claude-bridge/claude-sonnet-5-5");
    expect(approvals[0]?.reason).toContain("claude 7d 80%");
    expect(await getRun(server, run.id)).toMatchObject({ state: "waiting_user", turns: [] });
    expect((await getRun(server, run.id)).workerAgentId).toBeUndefined();
    expect(existsSync(join(scratch, "record.jsonl"))).toBe(false);
  });

  it("runs the stage on spore/auto when the user approves", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    writeClaude(server.paths.root, 0.8);
    const { run } = await runUntil(server, "approve", PINNED, "waiting_user");

    await decide(server, "approve");
    await until(async () => (await getRun(server, run.id)).state === "passed");

    expect(modelOf((await getRun(server, run.id)).workerAgentId as string)).toBe("spore/auto");
    expect(await openApprovals(server)).toHaveLength(0);
  });

  it("keeps the pinned model when the user declines, and never changes settings", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    writeTiers(server.paths.root, TIERS);
    const settings = readFileSync(join(server.paths.root, "settings.json"), "utf8");
    writeClaude(server.paths.root, 0.8);
    const { run } = await runUntil(server, "decline", PINNED, "waiting_user");

    await decide(server, "decline");
    await until(async () => (await getRun(server, run.id)).state === "passed");

    expect(modelOf((await getRun(server, run.id)).workerAgentId as string)).toBe(
      "claude-bridge/claude-sonnet-5-5",
    );
    expect(readFileSync(join(server.paths.root, "settings.json"), "utf8")).toBe(settings);
  });

  it("asks nothing without plan pressure", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    writeClaude(server.paths.root, 0.5);

    const { run } = await runUntil(server, "calm", PINNED, "passed");

    expect(modelOf(run.workerAgentId as string)).toBe("claude-bridge/claude-sonnet-5-5");
    expect(await openApprovals(server)).toHaveLength(0);
  });

  it("asks nothing for a stage that already routes, even under pressure", async () => {
    const server = await start({ env: scriptEnv({ worker: [DONE] }) });
    writeClaude(server.paths.root, 0.8);

    const { run } = await runUntil(server, "routed", ROUTED, "passed");

    expect(modelOf(run.workerAgentId as string)).toBe("spore/auto");
    expect(await openApprovals(server)).toHaveLength(0);
  });
});

describe("a reviewer default on a full plan", () => {
  const NOW = 1_700_000_000_000;
  const RESETS = NOW + 3_600_000;
  const APPROVE = { summary: "Good", verdict: "approve" };

  /** Three ladders. Plan `gamma` has no usage file unless a test writes one, so it reads as room. */
  const writeSettings = (home: string, tiers: Record<string, string> = {}) =>
    writeFileSync(
      join(home, "settings.json"),
      JSON.stringify({
        tiers: {
          "spore/auto": "local",
          "alpha/low": "light",
          "alpha/mid": "medium",
          "alpha/high": "heavy",
          "beta/low": "light",
          "beta/mid": "medium",
          "beta/high": "heavy",
          "gamma/low": "light",
          "gamma/high": "heavy",
          ...tiers,
        },
        router: {
          plans: { alpha: "alpha", beta: "beta", gamma: "gamma" },
          ladders: ["alpha", "beta", "gamma"].map((plan) => ({
            plan,
            rungs: (plan === "gamma" ? ["low", "high", "high"] : ["low", "mid", "high"]).map(
              (rung) => ({ model: `${plan}/${rung}`, thinking: "high" }),
            ),
          })),
        },
      }),
    );

  /** A plan's 5-hour window seen now by the test clock; `utilization` 1 is full. */
  const writeUsage = (home: string, plan: string, utilization: number) => {
    mkdirSync(join(home, "usage"), { recursive: true });
    writeFileSync(
      join(home, "usage", `${plan}.json`),
      JSON.stringify({
        plan,
        source: "test",
        seenAt: NOW,
        windows: { "5h": { utilization, resetsAt: RESETS, seenAt: NOW } },
      }),
    );
  };

  const reviewerDefault = (model: string): AgentsModuleOptions["roleDefaults"] => {
    const [provider, modelId] = model.split("/") as [string, string];
    return async (role) => (role === "reviewer" ? { provider, modelId } : {});
  };

  const reviewTurn = (run: PipelineRun) => run.turns.find((turn) => turn.kind === "review");

  it("starts the reviewer on the next same-tier ladder model and notes the swap", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [APPROVE] }),
      roleDefaults: reviewerDefault("alpha/mid"),
    });
    writeSettings(server.paths.root);
    writeUsage(server.paths.root, "alpha", 1);
    writeUsage(server.paths.root, "beta", 0.5);
    const settings = readFileSync(join(server.paths.root, "settings.json"), "utf8");

    const { run } = await runUntil(server, "swap", withReview(), "passed");

    const review = reviewTurn(run) as PipelineTurn;
    expect(modelOf(review.agentId)).toBe("beta/mid");
    expect(review.modelNote).toBe(
      `alpha/mid: plan alpha is full until ${new Date(RESETS).toISOString()}; took beta/mid`,
    );
    expect(readFileSync(join(server.paths.root, "settings.json"), "utf8")).toBe(settings);
  });

  it("takes a higher tier when every same-tier model is full, in ladder order", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [APPROVE] }),
      roleDefaults: reviewerDefault("alpha/mid"),
    });
    writeSettings(server.paths.root);
    writeUsage(server.paths.root, "alpha", 1);
    writeUsage(server.paths.root, "beta", 1);

    const { run } = await runUntil(server, "higher", withReview(), "passed");

    const review = reviewTurn(run) as PipelineTurn;
    expect(modelOf(review.agentId)).toBe("gamma/high");
    expect(review.modelNote).toContain("took gamma/high");
  });

  it("takes a same-tier model of a later ladder before a higher tier of an earlier one", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [APPROVE] }),
      roleDefaults: reviewerDefault("alpha/mid"),
    });
    writeSettings(server.paths.root, { "beta/mid": "heavy", "gamma/low": "medium" });
    writeUsage(server.paths.root, "alpha", 1);
    writeUsage(server.paths.root, "beta", 0.5);

    const { run } = await runUntil(server, "same-tier-first", withReview(), "passed");

    expect(modelOf((reviewTurn(run) as PipelineTurn).agentId)).toBe("gamma/low");
  });

  const keepCases = [
    {
      title: "keeps the default when its plan has room",
      defaultModel: "alpha/mid",
      usage: 0.5,
      pipeline: withReview(),
      kept: "alpha/mid",
    },
    {
      title: "keeps the default when its plan has no usage file",
      defaultModel: "gamma/high",
      usage: 1,
      pipeline: withReview(),
      kept: "gamma/high",
    },
    {
      title: "keeps a stage model on a full plan",
      defaultModel: "beta/mid",
      usage: 1,
      pipeline: withReview('model = "alpha/mid"'),
      kept: "alpha/mid",
    },
  ];

  it.each(keepCases)("$title", async (testCase) => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [APPROVE] }),
      roleDefaults: reviewerDefault(testCase.defaultModel),
    });
    writeSettings(server.paths.root);
    writeUsage(server.paths.root, "alpha", testCase.usage);

    const { run } = await runUntil(server, "keep", testCase.pipeline, "passed");

    const review = reviewTurn(run) as PipelineTurn;
    expect(modelOf(review.agentId)).toBe(testCase.kept);
    expect(review.modelNote).toBeUndefined();
  });

  it("blocks with the plan and its reset when no candidate has room, and Retry reads usage again", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [APPROVE] }),
      roleDefaults: reviewerDefault("alpha/mid"),
    });
    writeSettings(server.paths.root);
    for (const plan of ["alpha", "beta", "gamma"]) writeUsage(server.paths.root, plan, 1);
    const { workspaceId } = await workspace(server, "all-full");
    userPipeline(server.paths.root, "p", withReview());
    const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);

    await until(async () => (await getRun(server, run.id)).blocked !== undefined);

    const blocked = await getRun(server, run.id);
    expect(blocked.state).toBe("running");
    expect(blocked.blocked).toBe(
      `stage review: the reviewer default alpha/mid is on plan alpha, which is full until ${new Date(RESETS).toISOString()}; no ladder model of tier medium or higher has room. Retry after the reset, or set another reviewer model in the pi-subagents settings.`,
    );
    expect(kinds(blocked)).toEqual(["task1"]);

    writeUsage(server.paths.root, "alpha", 0.5);
    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/retry`));
    await until(async () => (await getRun(server, run.id)).state === "passed");

    const review = reviewTurn(await getRun(server, run.id)) as PipelineTurn;
    expect(modelOf(review.agentId)).toBe("alpha/mid");
  });

  it("chooses the quota replacement by reviewer tier even below the worker's tier", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: [APPROVE] }),
      roleDefaults: reviewerDefault("alpha/low"),
    });
    writeSettings(server.paths.root, { "spore/auto": "heavy", "gamma/low": "medium" });
    writeUsage(server.paths.root, "alpha", 1);
    writeUsage(server.paths.root, "beta", 1);

    const { run } = await runUntil(
      server,
      "strength",
      withReview('min_strength_over = "implement"'),
      "passed",
    );

    expect(modelOf((reviewTurn(run) as PipelineTurn).agentId)).toBe("gamma/low");
  });
});

describe("the Jev early stop", () => {
  const MINOR = { severity: "minor", title: "Naming" };
  const STOP = { stop: true, probability: 0.9 };
  const reviewer = (...entries: unknown[]) => scriptEnv({ worker: [DONE, FIX], reviewer: entries });

  it("ends the stage after one fix when Jev stops a REVISE with minor findings", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, LAST_FIX],
        reviewer: [{ summary: "Nits", verdict: "revise", findings: [MINOR], earlyStop: STOP }],
      }),
    });

    const { run } = await runUntil(
      server,
      "jev",
      withReview("rounds = 2", 'early_stop = "jev"'),
      "passed",
    );

    expect(kinds(run)).toEqual(["task1", "review1", "fix1"]);
    expect(run.turns[1]?.report?.earlyStop).toEqual(STOP);
    const prompt = (await chat(server, run.workerAgentId as string)).find((message) =>
      message.includes(`Turn: ${run.turns[2]?.id}`),
    );
    expect(prompt).toContain("This is the last fix");
  });

  it("runs round 2 when a finding is blocking (Jev cannot veto it)", async () => {
    const server = await start({
      env: reviewer(
        {
          summary: "Bad",
          verdict: "revise",
          findings: [{ ...MINOR, severity: "blocking" }],
          earlyStop: STOP,
        },
        { summary: "Good", verdict: "approve" },
      ),
    });

    const { run } = await runUntil(
      server,
      "veto",
      withReview("rounds = 2", 'early_stop = "jev"'),
      "passed",
    );

    expect(kinds(run)).toEqual(["task1", "review1", "fix1", "review2"]);
  });

  it("ignores earlyStop when the stage has no early_stop", async () => {
    const server = await start({
      env: reviewer(
        { summary: "Nits", verdict: "revise", findings: [MINOR], earlyStop: STOP },
        { summary: "Good", verdict: "approve" },
      ),
    });

    const { run } = await runUntil(server, "ignored", withReview("rounds = 2"), "passed");

    expect(kinds(run)).toEqual(["task1", "review1", "fix1", "review2"]);
  });
});

describe("an adversarial stage", () => {
  it("ends after one worker fix on REVISE, with no second adversarial reviewer", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, LAST_FIX],
        "adversarial-reviewer": [{ summary: "Broken", verdict: "revise", findings: [FINDING] }],
      }),
    });

    const { run } = await runUntil(
      server,
      "adversarial",
      withAdversarial("rounds = 1", "fix_passes = 1"),
      "passed",
    );

    expect(kinds(run)).toEqual(["task1", "review1", "fix1"]);
    const stage = await stageAgent(server, (run.turns[1] as PipelineTurn).agentId);
    expect(stage.agent).toMatchObject({ role: "adversarial-reviewer", title: "Adversarial 1" });
  });

  it("has both reviewers check the brief's scope and the adversarial one hunt harm only within it", async () => {
    const server = await start({
      env: scriptEnv({
        worker: [DONE, DONE],
        reviewer: [{ summary: "Good", verdict: "approve" }],
        "adversarial-reviewer": [{ summary: "Good", verdict: "approve" }],
      }),
    });

    const plain = await runUntil(server, "plain-paths", withReview(), "passed");
    const adversarial = await runUntil(server, "adv-paths", withAdversarial(), "passed");

    const plainPrompt = (await chat(server, (plain.run.turns[1] as PipelineTurn).agentId))[0];
    expect(plainPrompt).not.toContain("no test covers");
    const outOfScope = "Read the brief's Out of scope part";
    expect(plainPrompt).toContain(outOfScope);
    expect(plainPrompt).not.toContain("within the brief's scope");
    const prompt = (await chat(server, (adversarial.run.turns[1] as PipelineTurn).agentId))[0];
    expect(prompt).toContain(outOfScope);
    expect(prompt).toContain("within the brief's scope that is not handled or not tested");
    expect(prompt).toContain(
      "If you think the scope itself is wrong, say so in one minor finding addressed to the orchestrator, not as a fix.",
    );
    expect(prompt).not.toContain("no test covers");
    expect(prompt).toContain("Check that each test the brief suggests is there");
  });
});

describe("reviewer report rules", () => {
  it("refuses a report without a verdict and a report with tests, both with 400", async () => {
    const server = await start({
      env: scriptEnv({ worker: [DONE], reviewer: ["hang"] }),
    });
    const { workspaceId } = await workspace(server, "rules");
    userPipeline(server.paths.root, "p", withReview());
    const { run: started } = await json<{ run: PipelineRun }>(
      await startRun(server, workspaceId),
      201,
    );
    await until(async () => (await getRun(server, started.id)).turns.length === 2);
    const turn = (await getRun(server, started.id)).turns[1] as PipelineTurn;
    await until(() =>
      said(server, turn.agentId).some((message) => message.startsWith("assistant:")),
    );
    const reviewer = asAgent(server, turn.agentId, workspaceId);

    const noVerdict = await reviewer("POST", "reports", { turn: turn.id, summary: "Fine" });
    const withTests = await reviewer("POST", "reports", {
      turn: turn.id,
      summary: "Fine",
      verdict: "approve",
      tests: [{ name: "x", proof: "p.md" }],
    });

    expect(noVerdict.status).toBe(400);
    expect(await noVerdict.json()).toMatchObject({ error: { code: "bad_report" } });
    expect(withTests.status).toBe(400);
    expect(await withTests.json()).toMatchObject({ error: { code: "bad_report" } });
    expect((await getRun(server, started.id)).turns[1]?.report).toBeUndefined();
  });
});
