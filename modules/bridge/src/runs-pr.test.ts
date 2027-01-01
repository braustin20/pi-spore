import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ApiError } from "@pi-spore/module-api";
import type { TestServer } from "@pi-spore/server-core/testing";
import type {
  Lane,
  PipelineRun,
  RunPrSubject,
  StartLaneRequest,
  Workspace,
} from "@pi-spore/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRun as getPipeline, LIMIT, userPipeline, withReview } from "./pipelines-testing.js";
import {
  actions,
  artifacts,
  cards,
  counterLines,
  createRun,
  deliveredWith,
  gateConfig,
  getRun,
  ghState,
  git,
  LINT_PIPELINE,
  laneChanges,
  laneJob,
  laneOf,
  laneWorker,
  newWorkerChat,
  openApprovals,
  project,
  projects,
  runs,
  scratch,
  servers,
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

describe("the run PR", () => {
  const GREEN = { check: "pass", test: "pass" };
  const ghCalls = () =>
    (JSON.parse(readFileSync(ghState(), "utf8")) as { calls?: string[][] }).calls ?? [];
  const prCreates = () => ghCalls().filter((call) => call[0] === "pr" && call[1] === "create");
  const remoteHas = (origin: string, line: string) => git(origin, "branch", "--list", line) !== "";
  const decide = (server: TestServer, id: string, action: "approve" | "decline", body: object) =>
    server.request("POST", `/api/attention/approvals/${id}/${action}`, body);

  /** A run whose only lane is merged with green gates, in a project that has a bare `origin` for the push. */
  async function mergedRun(
    name: string,
    options: {
      withoutGithubPr?: boolean;
      gates?: Record<string, string>;
      script?: Record<string, unknown[]>;
    } = {},
  ) {
    const server = await start(options);
    const { projectId, folder } = await project(server, name, options.gates ?? GREEN);
    const origin = join(scratch, `${name}-origin.git`);
    git(scratch, "init", "-q", "--bare", origin);
    git(folder, "remote", "add", "origin", origin);
    git(folder, "push", "-q", "origin", "main");
    const { run, coordinator } = await createRun(server, projectId, name);
    const lane = await startLane(run, coordinator, "only");
    await laneChanges(server, run, lane.id, "a.txt", "feature\n");
    await runs.mergeLane(coordinator, { laneId: lane.id });
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "merged");
    return { server, run, coordinator, origin, lane, folder };
  }

  it("files one run-pr approval and opens nothing until the user approves", async () => {
    const { server, run, coordinator, origin } = await mergedRun("pr-file");

    const filed = await runs.requestPr(coordinator, {
      title: "Ship it",
      body: "All lanes merged.",
    });

    expect(await openApprovals(server)).toEqual([
      expect.objectContaining({
        id: filed.id,
        kind: "run-pr",
        agentId: run.coordinatorAgentId,
        subject: {
          runId: run.id,
          title: "Ship it",
          body: "All lanes merged.",
          base: "main",
          head: run.line,
        },
      }),
    ]);
    expect(ghCalls()).toEqual([]);
    expect(remoteHas(origin, run.line)).toBe(false);
  });

  // A run's gates run on the merged tree in its own workspace and only the merge is committed, so a file a gate's
  // tool changed there stays behind and later blocks archiving that workspace.
  it("refuses a run workspace with uncommitted files with 409 uncommitted_changes, and files nothing", async () => {
    const { server, run, coordinator } = await mergedRun("pr-dirty");
    const workspace = await workspaceOf(server, run.workspaceId);
    writeFileSync(join(workspace.path, "Packages.meta"), "new\n");

    await expect(runs.requestPr(coordinator, { title: "Ship it", body: "" })).rejects.toThrow(
      expect.objectContaining({
        status: 409,
        code: "uncommitted_changes",
        message: expect.stringContaining(
          `${workspace.path} has uncommitted files: Packages.meta. Ask the user to commit them`,
        ),
      }),
    );
    expect(await openApprovals(server)).toEqual([]);
  });

  it("opens the PR once on approve, with the edited title, and finishes the run", async () => {
    const { server, run, coordinator, origin } = await mergedRun("pr-approve");
    const filed = await runs.requestPr(coordinator, {
      title: "Ship it",
      body: "All lanes merged.",
    });

    await json(
      await decide(server, filed.id, "approve", {
        subject: { ...(filed.subject as RunPrSubject), title: "Edited" },
      }),
    );

    expect(prCreates()).toEqual([
      [
        "pr",
        "create",
        "--base=main",
        `--head=${run.line}`,
        "--title=Edited",
        "--body=All lanes merged.",
      ],
    ]);
    expect(remoteHas(origin, run.line)).toBe(true);
    expect((await getRun(server, run.id)).state).toBe("finished");
    const outcome = await deliveredWith(server, run.coordinatorAgentId, "Opened PR #1");
    expect(outcome).toContain(`from ${run.line} into main`);
    expect(outcome).toContain("never turns on auto-merge");
  });

  // The PR of a finished run can need more work, such as a conflict with its base. The chat the user starts for it
  // becomes the coordinator, so a lane's report reaches a chat that runs.
  it("hands a finished run to a new chat, which gets one report of a lane that failed its gate", async () => {
    const { server, run, coordinator } = await mergedRun("pr-more", {
      gates: { ...GREEN, lint: "fail" },
    });
    writeFileSync(join(server.paths.root, "pipelines", "lint.toml"), LINT_PIPELINE);
    const filed = await runs.requestPr(coordinator, { title: "Ship it", body: "" });
    await json(await decide(server, filed.id, "approve", {}));
    await deliveredWith(server, run.coordinatorAgentId, "Opened PR #1");
    await stopped(server, run.coordinatorAgentId);

    const chatId = await newWorkerChat(server, run.workspaceId);

    expect(await getRun(server, run.id)).toMatchObject({
      state: "finished",
      coordinatorAgentId: chatId,
    });
    expect(await deliveredWith(server, chatId, "coordinator of the run")).toContain(
      "Its PR is open.",
    );
    const lane = await startLane(
      run,
      { agentId: chatId, workspaceId: run.workspaceId },
      "conflicts",
      { pipeline: "lint" },
    );
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "running");
    const running = await laneOf(server, run.id, lane.id);
    const worker = await laneWorker(server, running);
    await json(
      await asAgent(server, worker.agentId, running.workspaceId as string)("POST", "reports", {
        turn: worker.turnId,
        summary: "Done",
      }),
    );

    const report = await deliveredWith(server, chatId, "failed its pipeline");
    expect(report).toContain(`"conflicts" (${lane.id})`);
    expect(report).toContain("gate lint failed");
    expect(report).toContain("gate output: boom");
    expect(report).toContain("revise_lane");
    await until(() => laneJob(server, lane.id).state === "done");
    // The fake agent echoes each message, so only the user lines count.
    const reports = (await chat(server, chatId)).filter(
      (line) => line.startsWith("user: ") && line.includes("failed its pipeline"),
    );
    expect(reports).toHaveLength(1);
    expect(await laneOf(server, run.id, lane.id)).toMatchObject({ state: "failed" });
  });

  async function finishedRun(name: string, script?: Record<string, unknown[]>) {
    const { server, run, coordinator, origin, folder } = await mergedRun(
      name,
      script ? { script } : {},
    );
    const filed = await runs.requestPr(coordinator, { title: "Ship it", body: "" });
    await json(await decide(server, filed.id, "approve", {}));
    await deliveredWith(server, run.coordinatorAgentId, "Opened PR #1");
    await stopped(server, run.coordinatorAgentId);
    const chatId = await newWorkerChat(server, run.workspaceId);
    const caller = { agentId: chatId, workspaceId: run.workspaceId };
    return { server, run, chatId, caller, origin, folder };
  }

  async function finishedRunWithLane(name: string) {
    const { server, run, chatId, caller, origin, folder } = await finishedRun(name);
    const lane = await startLane(run, caller, "more");
    await laneChanges(server, run, lane.id, "more.txt", "more\n");
    return { server, run, chatId, caller, origin, lane, folder };
  }

  const approve = { summary: "Both edits preserved", verdict: "approve" };
  const revise = {
    summary: "Wrong",
    verdict: "revise",
    findings: [{ severity: "blocking", title: "Wrong decision" }],
  };
  const script = {
    worker: ["hang", "hang"],
    reviewer: [approve],
    "adversarial-reviewer": [approve],
  };

  function makeLegacy(server: TestServer, workspace: Workspace) {
    const root = statSync(workspace.path, { bigint: true });
    const marker = statSync(join(workspace.path, ".git"), { bigint: true });
    const createdAt = Math.max(Number(root.birthtimeMs), Number(marker.birthtimeMs)) + 1;
    server.store.run(
      "UPDATE workspaces_workspaces SET checkout_identity = NULL, created_at = ? WHERE id = ?",
      createdAt,
      workspace.id,
    );
    server.store.run(
      "UPDATE core_migrations SET applied_at = ? WHERE module = 'workspaces' AND version = 11",
      createdAt + 1000,
    );
  }

  function diverge(folder: string, line: string, staleSnapshot = false) {
    const headOid = git(folder, "rev-parse", line);
    writeFileSync(join(folder, "a.txt"), "base edit\n");
    git(folder, "commit", "-qam", "base edit");
    git(folder, "push", "-q", "origin", "main");
    const baseOid = git(folder, "rev-parse", "main");
    const state = JSON.parse(readFileSync(ghState(), "utf8"));
    state.baseRef = {
      url: "https://api.github.com/repos/owner/repo/git/refs/heads/main",
      ref: "refs/heads/main",
      object: { type: "commit", sha: baseOid },
    };
    Object.assign(state.prs[0], {
      baseRefOid: staleSnapshot ? git(folder, "rev-parse", "main^") : baseOid,
      isCrossRepository: false,
      mergeable: "CONFLICTING",
    });
    writeFileSync(ghState(), JSON.stringify(state));
    const brief = `PR-conflict: ${JSON.stringify({ number: 1, base: "main", headOid, baseOid })}\nPreserve both edits.`;
    return { brief, baseOid, headOid };
  }

  async function repairLane({ reject = false, staleSnapshot = false } = {}) {
    const flow = await finishedRun("repair", reject ? { ...script, reviewer: [revise] } : script);
    const { server, run, folder, caller } = flow;
    const { brief, baseOid, headOid } = diverge(folder, run.line, staleSnapshot);
    const owner = { scope: "workspace" as const, id: run.workspaceId };
    await artifacts.write(owner, "repair.md", brief);
    const { id } = await runs.startLane(caller, {
      name: "repair",
      wave: 1,
      brief: "repair.md",
      ...(reject && { pipeline: "default" }),
    });
    const lane = () => laneOf(server, run.id, id);
    await until(async () => !!laneJob(server, id).error || (await lane()).state === "running");
    expect(laneJob(server, id).error).toBeFalsy();
    const started = await lane();
    const worker = await laneWorker(server, started);
    const { path, id: workspaceId } = await workspaceOf(server, started.workspaceId as string);
    expect(await deliveredWith(server, worker.agentId, "Server-verified PR conflict")).toContain(
      `git merge --no-ff --no-commit ${baseOid}`,
    );
    expect(git(path, "rev-parse", "HEAD")).toBe(headOid);
    expect(() => git(path, "merge", "--no-ff", "--no-commit", baseOid)).toThrow();
    expect(git(path, "status", "--porcelain")).toBe("UU a.txt");
    writeFileSync(join(path, "a.txt"), "feature + base edit\n");
    git(path, "commit", "-qam", "preserve both");
    const revision = git(path, "rev-parse", "HEAD");
    await json(
      await asAgent(server, worker.agentId, workspaceId)("POST", "reports", {
        turn: worker.turnId,
        summary: "Resolved",
      }),
    );
    await until(() => laneJob(server, id).state === "done");
    return { ...flow, lane: await lane(), owner, path, revision, headOid, baseOid };
  }

  it("reviews both sides of a finished PR conflict and pushes only the exact green merge", {
    timeout: 15_000,
  }, async () => {
    const { run, folder, origin, caller, owner, lane, revision, headOid, baseOid, server } =
      await repairLane({ staleSnapshot: true });
    expect(lane.state).toBe("passed");
    expect(lane.pipeline).toBe("pr-conflict");
    const review = await artifacts.read(
      { scope: "workspace", id: lane.workspaceId as string },
      `pipelines/${lane.pipelineRunId}/review-1.diff`,
    );
    const evidence = review.bytes.toString();
    expect(evidence).toContain(`Committed since ${baseOid}`);
    expect(evidence).toContain("-base edit\n+feature + base edit");
    expect(evidence).toContain(`Committed since ${headOid}`);
    expect(evidence).toContain("-feature\n+feature + base edit");
    expect(
      (await artifacts.read(owner, `runs/${run.id}/lanes/${lane.id}.diff`)).bytes.toString(),
    ).toBe(evidence);
    expect(git(origin, "rev-parse", run.line)).toBe(headOid);
    expect(git(folder, "show", "-s", "--format=%P", revision)).toBe(`${headOid} ${baseOid}`);
    await expect(
      runs.reviseLane(caller, { laneId: lane.id, brief: "repair.md" }),
    ).rejects.toMatchObject({ code: "conflict_bound" });
    const publish = projects.vcsFor(await projects.get(run.projectId)).publish;
    if (!publish) throw new Error("Missing Git publisher");
    const push = publish.push.bind(publish);
    vi.spyOn(publish, "push").mockImplementationOnce(async (location, line, pin) => {
      git(location.path, "commit", "--allow-empty", "-qm", "unreviewed owner change");
      return push(location, line, pin);
    });
    await runs.mergeLane(caller, { laneId: lane.id });
    await until(async () => (await laneOf(server, run.id, lane.id)).state === "merged");
    expect(git(origin, "rev-parse", run.line)).toBe(git(folder, "rev-parse", `${run.line}^`));
    expect(counterLines()).toEqual(["check", "test", "check", "test", "check", "test"]);
    expect(git(origin, "show", "-s", "--format=%P", run.line)).toBe(`${headOid} ${revision}`);
    expect(git(origin, "show", `${run.line}:a.txt`)).toBe("feature + base edit");
    expect(git(origin, "merge-base", run.line, "main")).toBe(baseOid);
    expect(git(folder, "rev-parse", "main")).toBe(baseOid);
    expect(prCreates()).toHaveLength(1);
  });

  it("refuses missing ownership for both the integration owner and its finished-run lane", async () => {
    const { server, run, folder, caller } = await finishedRun("missing-ownership");
    const { brief } = diverge(folder, run.line);
    await artifacts.write({ scope: "workspace", id: run.workspaceId }, "repair.md", brief);
    makeLegacy(server, await workspaceOf(server, run.workspaceId));
    const { id } = await startLane(run, caller, "repair", {
      brief: "repair.md",
      pipeline: "default",
    });
    const job = () => laneJob(server, id);
    await until(() => !!job().error);
    expect(job().error).toContain(
      "integration owner worktree: its legacy ownership record is missing",
    );
    const lane = await laneOf(server, run.id, id);
    expect(lane).toMatchObject({
      state: "starting",
      launchJobId: job().id,
      blocked: expect.stringMatching(/ownership.*Retry/),
    });
    const workspace = await workspaceOf(server, lane.workspaceId as string);
    makeLegacy(server, workspace);
    server.services.jobs.retry(job().id);
    await until(() => !!job().error && job().state === "waiting");
    expect(job().error).toContain("lane worktree: its legacy ownership record is missing");
    expect(await openApprovals(server)).toEqual([]);
    expect(server.services.jobs.list({ kind: "pipelines.stage", key: workspace.id })).toEqual([]);
  });

  it("notifies the current coordinator per refused launch and verifies the same target on Retry", async () => {
    const { server, run, caller, folder, chatId } = await finishedRun("retry");
    const { brief, baseOid } = diverge(folder, run.line);
    await artifacts.write({ scope: "workspace", id: run.workspaceId }, "repair.md", brief);
    const vcs = projects.vcsFor(await projects.get(run.projectId));
    const refusal = new Error("private verifier output");
    vi.spyOn(vcs, "verifyConflict").mockRejectedValueOnce(refusal).mockRejectedValueOnce(refusal);
    const { id } = await startLane(run, caller, "repair", {
      brief: "repair.md",
      pipeline: "default",
    });
    const job = () => laneJob(server, id);
    const lane = () => laneOf(server, run.id, id);
    const retry = async () => json(await server.request("POST", `/api/jobs/${job().id}/retry`));
    await until(() => job().attempts === 1);
    const blocked = await lane();
    expect(blocked.blocked).toMatch(/approval.*Retry/);
    const notice = await deliveredWith(server, chatId, "Launch blocked");
    expect(notice).toContain(id);
    expect(notice).toContain(blocked.blocked);
    expect(notice).not.toContain(refusal.message);
    await stopped(server, chatId);
    const next = await newWorkerChat(server, run.workspaceId);
    await deliveredWith(server, next, "coordinator of the run");
    await retry();
    expect(job()).toMatchObject({ state: "running", attempts: 1, error: null });
    expect((await lane()).blocked).toBeUndefined();
    await until(() => job().attempts === 2);
    await deliveredWith(server, next, "Launch blocked");
    await retry();
    await until(async () => (await lane()).state === "running");
    const started = await lane();
    expect(started.blocked).toBeUndefined();
    expect(started).not.toHaveProperty("launchJobId");
    const worker = await laneWorker(server, started);
    expect(await deliveredWith(server, worker.agentId, "Server-verified PR conflict")).toContain(
      baseOid,
    );
    const { runs } = await json<{ runs: PipelineRun[] }>(
      await server.request("GET", `/api/pipelines/workspaces/${started.workspaceId}/runs`),
    );
    expect(runs).toHaveLength(1);
    expect(runs[0]?.turns).toHaveLength(1);
    for (const agent of [chatId, next]) {
      expect(
        (await chat(server, agent)).filter(
          (line) => line.startsWith("user: ") && line.includes("Launch blocked"),
        ),
      ).toHaveLength(1);
    }
  });

  it("does not integrate a resolution rejected by review", { timeout: 15_000 }, async () => {
    const { run, origin, lane, caller, headOid } = await repairLane({ reject: true });
    expect(lane.state).toBe("failed");
    await expect(runs.mergeLane(caller, { laneId: lane.id })).rejects.toMatchObject({
      code: "lane_not_mergeable",
    });
    expect(git(origin, "rev-parse", run.line)).toBe(headOid);
  });

  it("blocks a moved lane and a staged substitution before commit or push", {
    timeout: 15_000,
  }, async () => {
    const {
      server,
      run,
      origin,
      lane,
      caller,
      folder,
      headOid,
      path: lanePath,
      revision,
    } = await repairLane();
    const { path } = await workspaceOf(server, run.workspaceId);
    const wait = actions.wait.bind(actions);
    vi.spyOn(actions, "wait")
      .mockImplementationOnce(wait)
      .mockImplementationOnce(async (id) => {
        const gate = await wait(id);
        writeFileSync(join(path, "a.txt"), "substitution\n");
        git(path, "add", "a.txt");
        return gate;
      });
    const blocked = () =>
      server.services.jobs.list({ kind: "runs.merge" }).find((job) => job.error);
    git(lanePath, "commit", "--allow-empty", "-qm", "unreviewed");
    await runs.mergeLane(caller, { laneId: lane.id });
    await until(() => blocked()?.step === "merge");
    expect(git(path, "status", "--porcelain")).toBe("");
    git(lanePath, "reset", "--hard", revision);
    server.services.jobs.retry(blocked()?.id as string);
    await until(() => blocked()?.step === "finish");
    expect(blocked()?.error).toContain("reviewed lane merge");
    expect(git(folder, "rev-parse", run.line)).toBe(headOid);
    expect(git(origin, "rev-parse", run.line)).toBe(headOid);
  });

  it("accepts an ordinary PR resolution in one pass and refuses reversed parents", {
    timeout: 15_000,
  }, async () => {
    const server = await start({ script: { ...script, reviewer: [approve] } });
    const { projectId, folder } = await project(server, "ordinary", GREEN);
    const origin = join(scratch, "ordinary.git");
    git(scratch, "init", "-q", "--bare", origin);
    git(folder, "remote", "add", "origin", origin);
    git(folder, "push", "-q", "origin", "main");
    const { workspace } = await json<{ workspace: Workspace }>(
      await server.request("POST", "/api/workspaces", {
        projectId,
        name: "ordinary",
        isolation: "new",
      }),
      201,
    );
    const { path, id } = workspace;
    writeFileSync(join(path, "a.txt"), "feature\n");
    git(path, "commit", "-qam", "feature");
    await json(
      await server.request("POST", `/api/github-pr/workspaces/${id}/publish`, {
        title: "feature",
        body: "",
        base: "main",
        confirm: true,
      }),
      201,
    );
    const { brief, headOid, baseOid } = diverge(folder, workspace.line as string);
    const startTask = (pipeline: string, text = brief) =>
      server.request("POST", `/api/pipelines/workspaces/${id}/runs`, { pipeline, brief: text });
    expect((await startTask("p")).status).toBe(422);
    const call = asAgent(server, await newWorkerChat(server, id), id);
    await artifacts.write({ scope: "workspace", id }, "repair.md", brief);
    for (const reversed of [true, false]) {
      const { run } = await json<{ run: PipelineRun }>(
        await call("POST", "pipelines", { brief: "repair.md" }),
        201,
      );
      expect(run.pipelineId).toBe("pr-conflict");
      expect(run.stages).toMatchObject([
        { role: "worker", tier: "route" },
        { role: "reviewer" },
        { gates: ["check", "test"], with_previous: true },
      ]);
      const status = async () =>
        (
          await json<{ run: PipelineRun }>(
            await server.request("GET", `/api/pipelines/runs/${run.id}`),
          )
        ).run;
      await until(async () => !!(await status()).workerAgentId);
      const [turn] = (await status()).turns;
      if (!turn) throw new Error("Missing worker");
      await deliveredWith(server, turn.agentId, "Server-verified PR conflict");
      writeFileSync(join(path, "a.txt"), "feature + base edit\n");
      git(path, "add", "a.txt");
      const tree = git(path, "write-tree");
      const merge = git(
        path,
        "commit-tree",
        tree,
        "-p",
        reversed ? baseOid : headOid,
        "-p",
        reversed ? headOid : baseOid,
        "-m",
        "resolution",
      );
      git(path, "reset", "--hard", merge);
      const report = asAgent(server, turn.agentId, id);
      await json(await report("POST", "reports", { turn: turn.id, summary: "Resolved" }));
      if (!reversed) {
        await until(async () => (await status()).turns.at(-1)?.kind === "review");
        const reviewer = (await status()).turns.at(-1);
        if (!reviewer) throw new Error("Missing reviewer");
        await deliveredWith(server, reviewer.agentId, "Inspect the result against both");
      }
      await until(async () => (await status()).state !== "running");
      expect((await status()).state).toBe(reversed ? "failed" : "passed");
      if (reversed) {
        expect((await startTask("light", "Continue without a marker")).status).toBe(409);
        git(path, "reset", "--hard", headOid);
      }
    }
    expect(git(origin, "rev-parse", workspace.line as string)).toBe(headOid);
  });

  async function legacyConflict(
    server: TestServer,
    options: { pipeline?: string; repeatable?: boolean } = {},
  ) {
    const { projectId, folder } = await project(server, "legacy-ordinary", GREEN);
    if (options.repeatable) {
      writeFileSync(
        join(folder, ".pi-spore", "config.toml"),
        `${gateConfig({ check: "pass", test: "fail-twice" })}repeatable_test = true\n`,
      );
      git(folder, "commit", "-qam", "repeatable test");
    }
    const origin = join(scratch, "legacy-ordinary.git");
    git(scratch, "init", "-q", "--bare", origin);
    git(folder, "remote", "add", "origin", origin);
    git(folder, "push", "-q", "origin", "main");
    const { workspace } = await json<{ workspace: Workspace }>(
      await server.request("POST", "/api/workspaces", {
        projectId,
        name: "legacy-ordinary",
        isolation: "new",
      }),
      201,
    );
    const { path, id } = workspace;
    writeFileSync(join(path, "a.txt"), "feature\n");
    git(path, "commit", "-qam", "feature");
    await json(
      await server.request("POST", `/api/github-pr/workspaces/${id}/publish`, {
        title: "feature",
        body: "",
        base: "main",
        confirm: true,
      }),
      201,
    );
    const { brief, headOid, baseOid } = diverge(folder, workspace.line as string);
    makeLegacy(server, workspace);
    const started = await json<{ run: PipelineRun }>(
      await server.request("POST", `/api/pipelines/workspaces/${id}/runs`, {
        pipeline: options.pipeline ?? "light",
        brief,
      }),
      201,
    );
    expect(started.run.state).toBe("waiting_user");
    expect(started.run.workerAgentId).toBeUndefined();
    expect(server.services.jobs.list({ kind: "pipelines.stage", key: id })).toHaveLength(0);
    const filed = (await openApprovals(server)).find(
      (approval) => approval.kind === "pipeline-legacy-conflict",
    );
    if (!filed) throw new Error("Missing legacy conflict approval");
    return { projectId, folder, origin, workspace, brief, headOid, baseOid, started, filed };
  }

  async function legacyQuestion() {
    const server = await start({ script: { worker: [{ ask: "Keep both edits?" }, "hang"] } });
    const { origin, workspace, headOid, started, filed } = await legacyConflict(server);
    await json(await decide(server, filed.id, "approve", {}));
    const current = () => getPipeline(server, started.run.id);
    await until(async () => !!(await current()).turns[0]?.question);
    const turn = (await current()).turns[0];
    if (!turn?.question) throw new Error("Missing worker question");
    const post = asAgent(server, turn.question.askedAgentId, workspace.id);
    const questionId = turn.question.id;
    const answer = (answer: string) => post("POST", "stage-answers", { questionId, answer });
    const drift = () => git(origin, "update-ref", "refs/heads/main", headOid);
    return { server, workspace, current, turn, answer, drift };
  }

  it("stops without answering a legacy worker when the remote moves during its question", async () => {
    const { server, current, turn, answer, drift } = await legacyQuestion();
    drift();
    expect((await answer("Keep both edits")).status).toBe(409);
    expect((await current()).state).toBe("stopped");
    expect(
      (await chat(server, turn.agentId)).some((line) => line.includes("Answer: Keep both edits")),
    ).toBe(false);
  });

  it("stops on drift detected by a racing legacy answer even after the other answer wins", async () => {
    const { workspace, current, answer, drift } = await legacyQuestion();
    const vcs = projects.vcsFor(await projects.get(workspace.projectId));
    const verify = vcs.verifyConflict;
    if (!verify) throw new Error("Missing conflict verifier");
    let winner: Response | undefined;
    vi.spyOn(vcs, "verifyConflict").mockImplementationOnce(async (...args) => {
      winner = await answer("Keep both edits");
      drift();
      await verify(...args);
    });
    const loser = await answer("Retry");
    expect(winner?.status).toBe(200);
    expect(loser.status).toBe(409);
    expect((await current()).state).toBe("stopped");
  });

  async function reportResolution(
    server: TestServer,
    flow: Awaited<ReturnType<typeof legacyConflict>>,
  ) {
    const {
      workspace: { path, id },
      headOid,
      baseOid,
      started,
    } = flow;
    const current = () => getPipeline(server, started.run.id);
    await until(async () => !!(await current()).workerAgentId);
    const [turn] = (await current()).turns;
    if (!turn) throw new Error("Missing worker");
    await deliveredWith(server, turn.agentId, "Server-verified PR conflict");
    writeFileSync(join(path, "a.txt"), "feature + base edit\n");
    git(path, "add", "a.txt");
    const tree = git(path, "write-tree");
    const merge = git(path, "commit-tree", tree, "-p", headOid, "-p", baseOid, "-m", "resolution");
    git(path, "reset", "--hard", merge);
    await json(
      await asAgent(server, turn.agentId, id)("POST", "reports", {
        turn: turn.id,
        summary: "Resolved",
      }),
    );
    return current;
  }

  it("fails a legacy conflict at the review limit without offering an unreviewed fix", async () => {
    const server = await start({ script: { ...script, reviewer: [revise] } });
    userPipeline(
      server.paths.root,
      "p",
      `${withReview("rounds = 1")}\n[[stage]]\nname = "gates"\ngates = ["check", "test"]\nwith_previous = true`,
    );
    const flow = await legacyConflict(server, { pipeline: "p" });
    await json(await decide(server, flow.filed.id, "approve", {}));
    const current = await reportResolution(server, flow);
    await until(async () => (await current()).state !== "running");
    const ended = await current();
    expect(ended.state).toBe("failed");
    expect(ended.turns.map((turn) => turn.kind)).toEqual(["task", "review"]);
    expect(await openApprovals(server)).toEqual([]);
  });

  async function legacyRecheck() {
    const server = await start({ script });
    const flow = await legacyConflict(server, { repeatable: true });
    await json(await decide(server, flow.filed.id, "approve", {}));
    const current = await reportResolution(server, flow);
    await until(async () => !!(await current()).recheck);
    return { server, flow, workspace: flow.workspace, current };
  }

  it.each(["answer", "recheck"])(
    "leaves legacy recovery unchanged when the %s grant expires during conflict verification",
    { timeout: 15_000 },
    async (operation) => {
      const { server, workspace, current } =
        operation === "answer" ? await legacyQuestion() : await legacyRecheck();
      const run = await current();
      const recovery = () =>
        server.store.get(
          "SELECT decided_at, failure, ended_at FROM pipelines_conflict_recovery WHERE run_id = ?",
          run.id,
        );
      const before = recovery();
      expect(before).toMatchObject({ decided_at: expect.any(Number), ended_at: null });
      const token = server.agentTokens.issue({
        workspaceId: workspace.id,
        agentId: run.askingAgentId,
        requireCurrent() {
          if (!server.agentTokens.find(token))
            throw new ApiError(403, "stale_workbench", "Revoked");
        },
      });
      const vcs = projects.vcsFor(await projects.get(workspace.projectId));
      const verify = vi.spyOn(vcs, "verifyConflict").mockImplementationOnce(async () => {
        server.agentTokens.revoke(token);
        throw new ApiError(409, "conflict_changed", "The target moved");
      });
      const answer = operation === "answer";
      const response = await server.request(
        "POST",
        `/api/bridge/${answer ? "stage-answers" : `pipelines/${run.id}/recheck`}`,
        answer
          ? { questionId: run.turns[0]?.question?.id, answer: "Keep both edits" }
          : { failureId: run.recheck?.failureId },
        { authorization: `Bearer ${token}` },
      );
      expect(verify).toHaveBeenCalledOnce();
      const after = await current();
      expect({ state: after.state, recovery: recovery() }).toEqual({
        state: "running",
        recovery: before,
      });
      expect(after.recheck).toEqual(run.recheck);
      expect(after.turns[0]?.question).toEqual(run.turns[0]?.question);
      expect(await json(response, 403)).toMatchObject({ error: { code: "stale_workbench" } });
    },
  );

  it("ends the legacy attempt when the remote moves before a gate recheck", {
    timeout: 15_000,
  }, async () => {
    const { server, flow, current } = await legacyRecheck();
    const { id, recheck } = await current();
    const retry = () =>
      server.request("POST", `/api/pipelines/runs/${id}/recheck`, {
        failureId: recheck?.failureId,
      });
    git(flow.origin, "update-ref", "refs/heads/main", flow.headOid);
    expect((await retry()).status).toBe(409);
    expect((await current()).state).toBe("stopped");
    git(flow.origin, "update-ref", "refs/heads/main", flow.baseOid);
    expect((await retry()).status).toBe(409);
    expect(counterLines()).toEqual(["check", "test", "test"]);
  });

  it("recovers one legacy ordinary conflict only after exact Home approval", {
    timeout: 15_000,
  }, async () => {
    const home = join(scratch, "legacy-home");
    let server = await start({ home, script });
    const flow = await legacyConflict(server);
    const { projectId, folder, origin, workspace, brief, headOid, baseOid, started, filed } = flow;
    const { id, path } = workspace;
    const current = () => getPipeline(server, started.run.id);
    expect(filed.subject).toEqual({ runId: started.run.id });
    expect(JSON.stringify(filed)).not.toContain(path);
    const stored = server.store.get<{ binding: string }>(
      "SELECT binding FROM pipelines_conflict_recovery WHERE run_id = ?",
      started.run.id,
    );
    const binding = JSON.parse(stored?.binding ?? "null") as Record<string, unknown>;
    expect(binding).toMatchObject({
      runId: started.run.id,
      approvalId: filed.id,
      brief,
      projectId,
      workspaceId: id,
      branch: workspace.line,
      prNumber: 1,
      headOid,
      baseOid,
    });
    expect(binding.fingerprint).toEqual(expect.any(String));
    expect(JSON.stringify(filed)).not.toContain(binding.fingerprint);
    const edited = await decide(server, filed.id, "approve", { subject: { runId: "other" } });
    expect(edited.status).toBe(422);
    expect((await current()).state).toBe("waiting_user");
    const entry = servers.pop();
    if (!entry) throw new Error("Missing first server");
    await entry.agents.manager().stopAll();
    entry.server.close();
    server = await start({
      home,
      firstId: 1000,
      script: { ...script, worker: [{ error: LIMIT }, "hang"] },
    });
    expect((await current()).state).toBe("waiting_user");
    expect(server.services.jobs.list({ kind: "pipelines.stage", key: id })).toHaveLength(0);
    await json(
      await decide(server, filed.id, "approve", { subject: { runId: started.run.id } }),
      200,
    );
    await until(async () => {
      const run = await current();
      return !!run.blocked || run.state !== "running";
    });
    expect((await current()).state).toBe("running");
    expect((await current()).blocked).toContain(LIMIT);
    await json(await server.request("POST", `/api/pipelines/runs/${started.run.id}/retry`));
    await until(async () => (await current()).turns[0]?.attempts === 2);
    expect(await openApprovals(server)).toEqual([]);
    await deliveredWith(server, (await current()).workerAgentId as string, "Your last turn failed");
    await reportResolution(server, flow);
    await until(async () => (await current()).state !== "running");
    expect((await current()).state).toBe("passed");
    expect(git(path, "show", "-s", "--format=%P", "HEAD")).toBe(`${headOid} ${baseOid}`);
    expect(git(path, "show", "HEAD:a.txt")).toBe("feature + base edit");
    expect(git(origin, "rev-parse", "main")).toBe(baseOid);
    expect(git(folder, "rev-parse", "main")).toBe(baseOid);
    expect(git(origin, "rev-parse", workspace.line as string)).toBe(headOid);
    expect(
      server.store.get<{ checkout_identity: string | null }>(
        "SELECT checkout_identity FROM workspaces_workspaces WHERE id = ?",
        id,
      )?.checkout_identity,
    ).toBeNull();
    expect((await current()).turns.filter((entry) => entry.kind === "task")).toHaveLength(1);
    expect((await decide(server, filed.id, "approve", {})).status).toBe(409);
  });

  // The user approved this branch on GitHub when they approved the PR, so pi-spore pushes each green merge.
  it("pushes a lane merged into a finished run to its open PR, and does not ask for open_run_pr", async () => {
    const { server, run, chatId, caller, origin, lane, folder } =
      await finishedRunWithLane("pr-push");

    await runs.mergeLane(caller, { laneId: lane.id });

    const delivery = await deliveredWith(server, chatId, `"more" (${lane.id}) is merged`);
    expect(git(origin, "rev-parse", run.line)).toBe(git(folder, "rev-parse", run.line));
    expect(git(origin, "show", `${run.line}:more.txt`)).toBe("more");
    expect(delivery).toContain(`pushed ${run.line}`);
    expect(delivery).toContain("PR is open");
    expect(delivery).not.toContain("open_run_pr");
    expect(prCreates()).toHaveLength(1);
    expect(git(folder, "rev-parse", "main")).toBe(git(origin, "rev-parse", "main"));
  });

  it("keeps the lane merged and tells the coordinator when the push to the open PR fails", async () => {
    const { server, run, chatId, caller, origin, lane } = await finishedRunWithLane("pr-push-fail");
    const other = join(scratch, "pr-push-fail-other");
    git(scratch, "clone", "-q", "--branch", run.line, origin, other);
    git(other, "commit", "-q", "--allow-empty", "-m", "someone else");
    git(other, "push", "-q", "origin", run.line);
    const remoteHead = git(origin, "rev-parse", run.line);

    await runs.mergeLane(caller, { laneId: lane.id });

    const delivery = await deliveredWith(server, chatId, `"more" (${lane.id}) is merged`);
    expect(delivery).toContain(`could not push ${run.line}`);
    expect(delivery).toContain("push_failed");
    expect(delivery).not.toContain("open_run_pr");
    expect(await laneOf(server, run.id, lane.id)).toMatchObject({ state: "merged" });
    expect(git(origin, "rev-parse", run.line)).toBe(remoteHead);
  });

  it("answers 409 pr_not_supported on approve without the github-pr module, and the approval stays open", async () => {
    const { server, coordinator } = await mergedRun("pr-no-module", { withoutGithubPr: true });
    const filed = await runs.requestPr(coordinator, { title: "Ship it", body: "" });

    const response = await decide(server, filed.id, "approve", {});

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "pr_not_supported" } });
    expect((await openApprovals(server)).map((approval) => approval.id)).toEqual([filed.id]);
  });

  it("refuses a second request while one is open with 409 run_pr_asked", async () => {
    const { coordinator } = await mergedRun("pr-twice");
    const filed = await runs.requestPr(coordinator, { title: "Ship it", body: "" });

    await expect(runs.requestPr(coordinator, { title: "Again", body: "" })).rejects.toThrow(
      expect.objectContaining({ status: 409, code: "run_pr_asked" }),
    );
    await expect(runs.requestPr(coordinator, { title: "Again", body: "" })).rejects.toThrow(
      filed.id,
    );
  });

  // The workspace check awaits, so both requests reach the file step; the fresh read is what keeps one approval.
  it("files one approval when two requests come in together, and the other answers run_pr_asked", async () => {
    const { server, coordinator } = await mergedRun("pr-race");

    const outcomes = await Promise.allSettled([
      runs.requestPr(coordinator, { title: "Ship it", body: "" }),
      runs.requestPr(coordinator, { title: "Again", body: "" }),
    ]);
    const filed = outcomes.flatMap((entry) => (entry.status === "fulfilled" ? [entry.value] : []));
    const codes = outcomes.flatMap((entry) =>
      entry.status === "rejected" ? [(entry.reason as { code: string }).code] : [],
    );

    expect(filed).toHaveLength(1);
    expect(codes).toEqual(["run_pr_asked"]);
    expect((await openApprovals(server)).map((approval) => approval.id)).toEqual([filed[0]?.id]);
  });

  // A cancel leaves its merged lanes merged, so only the fresh read before filing stops a request that was still
  // reading the workspace when the user cancelled. The row write stands for the one `cancelRun` makes, so it lands
  // inside that read.
  it("refuses with 409 run_cancelled a request whose workspace check ran across a cancel", async () => {
    const { server, run, coordinator } = await mergedRun("pr-cancel-midcheck");
    const asked = runs.requestPr(coordinator, { title: "Ship it", body: "" });
    server.store.run("UPDATE runs_runs SET state = 'cancelled' WHERE id = ?", run.id);

    await expect(asked).rejects.toThrow(
      expect.objectContaining({ status: 409, code: "run_cancelled" }),
    );
    expect(await openApprovals(server)).toEqual([]);
  });

  it("refuses a run with a lane that is not merged or declined with 409 run_not_finished", async () => {
    const server = await start();
    const { projectId } = await project(server, "pr-early", GREEN);
    const { run, coordinator } = await createRun(server, projectId, "pr-early");

    await expect(runs.requestPr(coordinator, { title: "x", body: "" })).rejects.toThrow(
      expect.objectContaining({
        status: 409,
        code: "run_not_finished",
        message: expect.stringContaining("No lane is merged yet"),
      }),
    );
    const lane = await startLane(run, coordinator, "early");
    await laneChanges(server, run, lane.id, "feature.txt", "x\n");

    await expect(runs.requestPr(coordinator, { title: "x", body: "" })).rejects.toThrow(
      expect.objectContaining({
        status: 409,
        code: "run_not_finished",
        message: expect.stringContaining(`"early" (${lane.id}) is passed`),
      }),
    );
    expect(await openApprovals(server)).toEqual([]);
  });

  it("gives the coordinator the decline note, opens nothing, and lets it ask again", async () => {
    const { server, run, coordinator, origin } = await mergedRun("pr-decline");
    const filed = await runs.requestPr(coordinator, { title: "Ship it", body: "" });

    await json(await decide(server, filed.id, "decline", { note: "Reword the title" }));

    const note = await deliveredWith(server, run.coordinatorAgentId, "The user declined");
    expect(note).toContain("Reword the title");
    expect(ghCalls()).toEqual([]);
    expect(remoteHas(origin, run.line)).toBe(false);
    expect((await getRun(server, run.id)).state).toBe("running");
    expect((await runs.requestPr(coordinator, { title: "Better", body: "" })).id).not.toBe(
      filed.id,
    );
  });

  it("keeps the approval open when approve changes the head, with 422 approval_run_changed", async () => {
    const { server, coordinator } = await mergedRun("pr-head");
    const filed = await runs.requestPr(coordinator, { title: "Ship it", body: "" });

    const response = await decide(server, filed.id, "approve", {
      subject: { ...(filed.subject as RunPrSubject), head: "main" },
    });

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "approval_run_changed" } });
    expect((await openApprovals(server)).map((approval) => approval.id)).toEqual([filed.id]);
    expect(ghCalls()).toEqual([]);
  });
});

describe("cards from a run's coordinator", () => {
  it("adds a card to the run's project in backlog with a from-run label, and lists only that project", async () => {
    const server = await start();
    const { projectId } = await project(server, "cards");
    const other = await project(server, "elsewhere");
    const { run, coordinator } = await createRun(server, projectId, "Settings Page");
    const foreign = (
      await json<{ card: { id: string } }>(
        await server.request("POST", "/api/kanban/cards", {
          title: "Not yours",
          projectId: other.projectId,
        }),
        201,
      )
    ).card;
    const call = asAgent(server, coordinator.agentId, coordinator.workspaceId);

    const { card } = await json<{ card: { id: string; labels: string[]; column: string } }>(
      await call("POST", "cards", {
        title: "Flaky staged comments test",
        body: "Why, steps, check",
        labels: ["plan:settings"],
        column: "ready",
      }),
      201,
    );

    expect(card.labels).toEqual(["plan:settings", "from-run:settings-page"]);
    expect(card.column).toBe("backlog");
    const { cards } = await json<{ cards: { id: string }[] }>(await call("GET", "cards"));
    expect(cards.map((entry) => entry.id)).toEqual([card.id]);
    expect(cards.map((entry) => entry.id)).not.toContain(foreign.id);
    expect(
      (
        await json<{ card: { projectId: string } }>(
          await server.request("GET", `/api/kanban/cards/${card.id}`),
        )
      ).card.projectId,
    ).toBe(run.projectId);
  });

  it("answers 403 when the coordinator changes or starts a card", async () => {
    const server = await start();
    const { projectId } = await project(server, "no-change");
    const { coordinator } = await createRun(server, projectId, "nochange");
    const call = asAgent(server, coordinator.agentId, coordinator.workspaceId);
    const { card } = await json<{ card: { id: string } }>(
      await call("POST", "cards", { title: "Follow-up" }),
      201,
    );

    const change = await call("POST", `cards/${card.id}`, { title: "Renamed" });
    const begin = await call("POST", `cards/${card.id}/start`, {
      target: { kind: "new", isolation: "new" },
      reason: "Go",
    });

    for (const response of [change, begin]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "run_coordinator" } });
    }
    expect(await openApprovals(server)).toEqual([]);
  });
});

describe("lanes that name their card", () => {
  interface BoardCard {
    id: string;
    column: string;
    workspaceId?: string;
  }
  const addCard = async (server: TestServer, projectId: string, title: string, column = "ready") =>
    (
      await json<{ card: BoardCard }>(
        await server.request("POST", "/api/kanban/cards", { title, projectId, column }),
        201,
      )
    ).card;
  const getCard = async (server: TestServer, id: string) =>
    json<{ card: BoardCard; history: { from?: string; to: string; reason: string }[] }>(
      await server.request("GET", `/api/kanban/cards/${id}`),
    );

  it("moves the lane's card to In progress, linked to the run workspace, and shows it on the lane", async () => {
    const server = await start();
    const { projectId } = await project(server, "card-lane");
    const { run, coordinator } = await createRun(server, projectId, "card-lane");
    const card = await addCard(server, projectId, "Day and night");

    const lane = await startLane(run, coordinator, "day", { cardId: card.id });

    expect(lane.cardId).toBe(card.id);
    expect((await laneOf(server, run.id, lane.id)).cardId).toBe(card.id);
    const { card: after, history } = await getCard(server, card.id);
    expect(after).toMatchObject({ column: "in-progress", workspaceId: run.workspaceId });
    expect(history.at(-1)).toMatchObject({
      from: "ready",
      to: "in-progress",
      reason: "lane-started",
    });
  });

  it("starts the lane through the bridge route with a cardId", async () => {
    const server = await start();
    const { projectId } = await project(server, "card-route");
    const { run, coordinator } = await createRun(server, projectId, "card-route");
    const card = await addCard(server, projectId, "Route card");
    await artifacts.write({ scope: "workspace", id: run.workspaceId }, "briefs/r.md", "Build r");

    const started = await json<{ lane: Lane }>(
      await asAgent(server, coordinator.agentId, run.workspaceId)("POST", "lanes", {
        name: "r",
        brief: "briefs/r.md",
        wave: 1,
        pipeline: "p",
        cardId: card.id,
      }),
      201,
    );

    expect(started.lane.cardId).toBe(card.id);
    expect((await getCard(server, card.id)).card.column).toBe("in-progress");
  });

  it("moves the lane's card to Review on the run's PR and to Done when the run workspace is archived", async () => {
    const server = await start();
    const { projectId } = await project(server, "card-follow");
    const { run, coordinator } = await createRun(server, projectId, "card-follow");
    const card = await addCard(server, projectId, "Follow the run");
    await startLane(run, coordinator, "follow", { cardId: card.id });

    cards.workChanged(run.workspaceId, "review", "pr-opened");
    expect((await getCard(server, card.id)).card.column).toBe("review");

    await json(await server.request("POST", `/api/workspaces/${run.workspaceId}/archive`));
    expect((await getCard(server, card.id)).card.column).toBe("done");
  });

  it("refuses an unknown card, another project's card, a done card, and a card linked elsewhere, and adds no lane", async () => {
    const server = await start();
    const { projectId } = await project(server, "card-refuse");
    const other = await project(server, "card-other");
    const { run, coordinator } = await createRun(server, projectId, "card-refuse");
    const foreign = await addCard(server, other.projectId, "Not yours");
    const done = await addCard(server, projectId, "Shipped", "done");
    const taken = await addCard(server, projectId, "Taken elsewhere");
    await json(
      await server.request("POST", `/api/kanban/cards/${taken.id}/start`, {
        isolation: "in-place",
      }),
      201,
    );

    await expect(startLane(run, coordinator, "a", { cardId: "nope" })).rejects.toMatchObject({
      status: 404,
      code: "card_not_found",
    });
    await expect(startLane(run, coordinator, "b", { cardId: foreign.id })).rejects.toMatchObject({
      status: 404,
      code: "card_not_found",
    });
    await expect(startLane(run, coordinator, "c", { cardId: done.id })).rejects.toMatchObject({
      status: 409,
      code: "card_done",
    });
    await expect(startLane(run, coordinator, "d", { cardId: taken.id })).rejects.toMatchObject({
      status: 409,
      code: "card_has_workspace",
      message: expect.stringContaining("Taken elsewhere"),
    });

    expect((await getRun(server, run.id)).lanes).toEqual([]);
    expect((await getCard(server, foreign.id)).card.column).toBe("ready");
    expect((await getCard(server, done.id)).card.column).toBe("done");
    expect((await getCard(server, taken.id)).card.workspaceId).not.toBe(run.workspaceId);
  });

  it("refuses a card another lane of the run names with 409 card_in_lane", async () => {
    const server = await start();
    const { projectId } = await project(server, "card-twice");
    const { run, coordinator } = await createRun(server, projectId, "card-twice");
    const card = await addCard(server, projectId, "Only once");
    const first = await startLane(run, coordinator, "first", { cardId: card.id });

    await expect(startLane(run, coordinator, "second", { cardId: card.id })).rejects.toMatchObject({
      status: 409,
      code: "card_in_lane",
      message: expect.stringContaining("first"),
    });
    expect((await getRun(server, run.id)).lanes.map((lane) => lane.id)).toEqual([first.id]);
  });

  it("leaves the cards alone for a lane with no cardId", async () => {
    const server = await start();
    const { projectId } = await project(server, "card-none");
    const { run, coordinator } = await createRun(server, projectId, "card-none");
    const card = await addCard(server, projectId, "Untouched");

    const lane = await startLane(run, coordinator, "plain");

    expect(lane.cardId).toBeUndefined();
    expect(lane.state).toBe("waiting");
    expect((await getCard(server, card.id)).card).toMatchObject({ column: "ready" });
    expect((await getCard(server, card.id)).card.workspaceId).toBeUndefined();
  });
});

// A lane carries a bug-fix flag, from the request or from a `bug` card, and gives it to every run it starts.
describe("a lane's bug fix flag", () => {
  const addCard = async (
    server: TestServer,
    projectId: string,
    title: string,
    labels: string[] = [],
  ) =>
    (
      await json<{ card: { id: string } }>(
        await server.request("POST", "/api/kanban/cards", { title, projectId, labels }),
        201,
      )
    ).card;

  /** The lane's first pipeline run, once `launch` started it. */
  const laneRun = async (server: TestServer, runId: string, laneId: string) => {
    let started: PipelineRun | undefined;
    await until(async () => {
      const lane = await laneOf(server, runId, laneId);
      if (!lane.workspaceId) return false;
      const { runs } = await json<{ runs: PipelineRun[] }>(
        await server.request("GET", `/api/pipelines/workspaces/${lane.workspaceId}/runs`),
      );
      started = runs[0];
      return started !== undefined;
    });
    return started as PipelineRun;
  };

  const bugFlagCases = [
    {
      title: "makes a lane whose card has the bug label a bug fix, and its run too",
      labels: ["bug", "playtest"],
      expected: true,
    },
    {
      title: "takes bugFix false on a bug card: neither the lane nor its run is a bug fix",
      labels: ["bug"],
      said: false,
      expected: false,
    },
    {
      title: "takes bugFix true with no card: the lane and its run are bug fixes",
      said: true,
      expected: true,
    },
    {
      title: "is not a bug fix for a card without the label",
      labels: ["cleanup"],
      expected: false,
    },
    { title: "is not a bug fix with no card", expected: false },
  ];

  it.each(bugFlagCases)("$title", async (testCase) => {
    const server = await start();
    const { projectId } = await project(server, "bug-flag");
    const { run, coordinator } = await createRun(server, projectId, "bug-flag");
    const request: Partial<StartLaneRequest> = {};
    if (testCase.labels)
      request.cardId = (await addCard(server, projectId, "Fix the thing", testCase.labels)).id;
    if (testCase.said !== undefined) request.bugFix = testCase.said;

    const lane = await startLane(run, coordinator, "lane", request);
    const started = await laneRun(server, run.id, lane.id);
    const stored = await laneOf(server, run.id, lane.id);

    if (testCase.expected) {
      expect(lane.bugFix).toBe(true);
      expect(stored.bugFix).toBe(true);
      expect(started.bugFix).toBe(true);
    } else {
      expect(lane.bugFix).toBeUndefined();
      expect(stored.bugFix).toBeUndefined();
      expect("bugFix" in started).toBe(false);
    }
  });
});
