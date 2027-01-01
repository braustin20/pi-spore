import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { actionsModule } from "@pi-spore/mod-actions/server";
import { createAgentsModule } from "@pi-spore/mod-agents/server";
import { artifactsModule } from "@pi-spore/mod-artifacts/server";
import { attentionModule } from "@pi-spore/mod-attention/server";
import {
  createGithubPrModule,
  type PullRequests,
  PullRequestsKey,
} from "@pi-spore/mod-github-pr/server";
import { kanbanModule } from "@pi-spore/mod-kanban/server";
import { memoryModule } from "@pi-spore/mod-memory/server";
import {
  createPipelinesModule,
  type Pipelines,
  PipelinesKey,
} from "@pi-spore/mod-pipelines/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { runsModule } from "@pi-spore/mod-runs/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { vcsGitModule } from "@pi-spore/mod-vcs-git/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import type { ServerModule } from "@pi-spore/module-api";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import {
  type Approval,
  type Card,
  type CreateCardRequest,
  type PipelineRun,
  ProjectStatus,
  parse,
  type Workspace,
  type WorkspacePrSubject,
} from "@pi-spore/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  config,
  DONE,
  FINDING,
  IMPLEMENT,
  kinds,
  REGRESSION,
  REVISE,
  said,
  scriptEnv,
  startRun,
  TIERS,
  untilEnded,
  userPipeline,
  withReview,
  writeTiers,
} from "./pipelines-testing.js";
import { deliveredWith } from "./runs-testing.js";
import { type Bridge, BridgeKey, bridgeModule } from "./server.js";
import { json, until } from "./testing.js";

const FAKE_PI = fileURLToPath(new URL("../../agents/test-fixtures/fake-pi.mjs", import.meta.url));
const FAKE_GH = fileURLToPath(
  new URL("../../github-pr/test-fixtures/fake-gh.mjs", import.meta.url),
);

let bridge: Bridge;
let prs: PullRequests;
let pipelines: Pipelines;
const probe: ServerModule = {
  id: "pr-probe",
  requires: ["bridge", "github-pr", "pipelines"],
  core: false,
  setup(host) {
    bridge = host.use(BridgeKey);
    prs = host.use(PullRequestsKey);
    pipelines = host.use(PipelinesKey);
  },
};

let scratch: string;
let servers: { server: TestServer; agents: ReturnType<typeof createAgentsModule> }[];

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-workspace-pr-")));
  servers = [];
});
async function stop() {
  const last = servers.pop();
  if (!last) return;
  // The PR watch job of an approved PR must not fire after the store closes.
  last.server.services.jobs.stop();
  await last.agents.manager().stopAll();
  last.server.close();
}
afterEach(async () => {
  while (servers.length) await stop();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
});

const ghState = () => join(scratch, "gh.json");

async function start(
  options: {
    withoutGithubPr?: boolean;
    home?: string;
    firstId?: number;
    script?: Record<string, unknown[]>;
  } = {},
) {
  if (!existsSync(ghState())) writeFileSync(ghState(), JSON.stringify({ prs: [] }));
  const agents = createAgentsModule({
    pi: { command: process.execPath, args: [FAKE_PI] },
    resourceArgs: async () => ["--no-extensions"],
    roleDefaults: async (role) =>
      options.script && role.endsWith("reviewer") ? { provider: "fake", modelId: "strong" } : {},
    baseEnv: {
      PATH: process.env.PATH,
      FAKE_PI_MODELS: "fake/mid,claude-bridge/claude-opus-5-5",
      ...(options.script && scriptEnv(options.script, scratch)),
    },
    idleStopMs: 60_000,
    startTimeoutMs: 1_000,
  });
  const server = await createTestServer(
    [
      projectsModule,
      vcsGitModule,
      vcsFolderModule,
      workspacesModule,
      agents,
      actionsModule,
      attentionModule,
      kanbanModule,
      artifactsModule,
      ...(options.withoutGithubPr
        ? []
        : [
            createGithubPrModule({
              gh: { command: process.execPath, args: [FAKE_GH, ghState()] },
            }),
            probe,
          ]),
      createPipelinesModule(async () => undefined),
      runsModule,
      memoryModule,
      bridgeModule,
    ],
    { listen: true, ...options },
  );
  servers.push({ server, agents });
  return server;
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

const ghCalls = () =>
  (JSON.parse(readFileSync(ghState(), "utf8")) as { calls?: string[][] }).calls ?? [];
const prCreates = () => ghCalls().filter((call) => call[0] === "pr" && call[1] === "create");
const remoteHas = (origin: string, line: string) => git(origin, "branch", "--list", line) !== "";
const decide = (server: TestServer, id: string, action: "approve" | "decline", body: object) =>
  server.request("POST", `/api/attention/approvals/${id}/${action}`, body);
const openApprovals = async (server: TestServer) =>
  (
    await json<{ approvals: Approval[] }>(
      await server.request("GET", "/api/attention/approvals?state=open"),
    )
  ).approvals;

/** Calls a bridge route as the agent would; `receipt` is the tool call id the idempotency middleware keys on. */
function asAgent(server: TestServer, agentId: string, workspaceId: string, readOnly = false) {
  const token = server.agentTokens.issue({
    agentId,
    workspaceId,
    ...(readOnly ? { readOnly } : {}),
  });
  return (method: string, path: string, body?: unknown, receipt?: string) =>
    server.request(method, `/api/bridge/${path}`, body, {
      "x-pi-spore-token": "",
      authorization: `Bearer ${token}`,
      ...(receipt ? { "idempotency-key": receipt } : {}),
    });
}

/** A worker chat in the workspace, and the bridge caller it uses. */
async function chatOf(server: TestServer, workspaceId: string) {
  const { agent } = await json<{ agent: { id: string } }>(
    await server.request("POST", "/api/agents", { workspaceId }),
    201,
  );
  return asAgent(server, agent.id, workspaceId);
}

/** A Git project with a bare `origin`, and a workspace on its own branch with one commit. */
async function branchWorkspace(
  server: TestServer,
  name: string,
  gates?: Record<string, string>,
  existingLine?: string,
) {
  const repo = join(scratch, name);
  const origin = join(scratch, `${name}-origin.git`);
  git(scratch, "init", "-q", "--bare", origin);
  git(scratch, "init", "-q", "-b", "main", repo);
  if (gates) {
    mkdirSync(join(repo, ".pi-spore"));
    const actions = config(gates, join(scratch, "counter"));
    const repeat = gates.test === "fail-first" ? "repeatable_test = true\n" : "";
    writeFileSync(join(repo, ".pi-spore/config.toml"), actions + repeat);
  }
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  if (existingLine) git(repo, "branch", existingLine);
  const { project } = await json<{ project: { id: string } }>(
    await server.request("POST", "/api/projects", { path: repo }),
    201,
  );
  const { workspace } = await json<{ workspace: Workspace }>(
    await server.request("POST", "/api/workspaces", {
      projectId: project.id,
      name,
      ...(existingLine ? { isolation: "existing", line: existingLine } : { isolation: "new" }),
    }),
    201,
  );
  writeFileSync(join(workspace.path, "a.txt"), "two\n");
  git(workspace.path, "commit", "-q", "-am", "change");
  const call = await chatOf(server, workspace.id);
  return { workspace, origin, call, line: workspace.line as string };
}

const ask = (call: Awaited<ReturnType<typeof chatOf>>, title = "Ship it", receipt?: string) =>
  call("POST", "workspace/pr", { title, body: "What changed." }, receipt);

const brief = "briefs/refine.md";
const review = { brief, pipeline: "light", review: { tests: [] } };
const approve = { summary: "Checked", verdict: "approve" };
const inspected = { ...approve, inspectedOmissions: true };

async function refinement(script: Record<string, unknown[]>, test = "pass", home?: string) {
  const server = await start({ script, ...(home && { home }) });
  writeTiers(server.paths.root, { ...TIERS, "fake/fake-1": "medium" });
  const { workspace, line, call, origin } = await branchWorkspace(
    server,
    "refine",
    { check: "pass", test },
    "topic",
  );
  await json(
    await call("POST", "artifacts", {
      scope: "workspace",
      path: brief,
      content: "Review all edits",
    }),
  );
  const { approval } = await json<{ approval: Approval }>(await ask(call), 201);
  await json(await decide(server, approval.id, "decline", {}));
  await until(() => said(server, approval.agentId).some((m) => m.startsWith("assistant:")));
  server.advance(1);
  const decline = await bridge.declinedPr(approval);
  if (!decline) throw new Error("Expected a decline");
  const edit = (file: string) => {
    writeFileSync(join(workspace.path, file), `${file}\n`);
    git(workspace.path, "add", file);
    git(workspace.path, "commit", "-qm", file);
  };
  const covered = (target = decline) =>
    pipelines.reviewedPr(target, {
      line,
      base: "main",
      headId: git(workspace.path, "rev-parse", "HEAD"),
    });
  const run = async (body: object) => {
    const started = await json<{ run: PipelineRun }>(await call("POST", "pipelines", body), 201);
    return untilEnded(server, started.run.id);
  };
  return { server, workspace, line, origin, call, decline, edit, covered, run };
}

describe("reviewing a declined PR", () => {
  it("reviews a mixed pipeline without resolving its unavailable automatic worker", async () => {
    const { server, run, edit, covered } = await refinement({ reviewer: [approve] });
    edit("refined");
    const codex = { runtime: "codex", model: "codex/gpt-5.4", thinking: "high" };
    const router = {
      ladders: [{ plan: "codex", rungs: Array(3).fill(codex) }],
      stageRoles: { reviewer: { model: "fake/mid", thinking: "medium" } },
    };
    writeFileSync(join(server.paths.root, "settings.json"), JSON.stringify({ router }));
    userPipeline(
      server.paths.root,
      "p",
      `${withReview('runtimes = ["pi"]').replace('tier = "route"', 'tier = "route"\nruntimes = ["codex", "pi"]')}
[[stage]]
name = "gates"
gates = ["check", "test"]
fail_first = "artifact"`,
    );
    const result = await run({ ...review, pipeline: "p" });
    expect(result.state, result.blocked).toBe("passed");
    expect(result.stages[0]).toEqual({ name: "implement", role: "worker" });
    expect(result.turns).toMatchObject([{ role: "reviewer", routing: { model: "fake/mid" } }]);
    expect(await covered()).toBe(true);
  });

  it("corrects a task across an unrelated pass without adopting its tests or allowing forks", async () => {
    const { run, call, edit } = await refinement({
      worker: [DONE, { summary: "Other", tests: [{ name: "other" }] }, DONE],
      reviewer: [REVISE, approve, approve],
    });
    edit("change");
    const work = { brief, pipeline: "light" };
    const first = await run(work);
    await run(work);
    const correction = { ...work, previousRunId: first.id };
    const fixed = await run(correction);
    expect(fixed).toMatchObject({ state: "passed", rootId: first.id, tests: DONE.tests });
    await json(await call("POST", "pipelines", correction), 409);
    await json(
      await call("POST", "workspace/pr", { title: "Old", body: "Text", reviewRunId: first.id }),
      409,
    );
  }, 20000);

  it("pins a selected review through preparation and approval across unrelated runs", async () => {
    const { run, call, edit, server } = await refinement({
      worker: [DONE, DONE, DONE],
      reviewer: [approve, approve, approve],
    });
    edit("change");
    const work = { brief, pipeline: "light" };
    const first = await run(work);
    await run(work);
    expect((await run({ ...review, previousRunId: first.id })).id).toBe(first.id);
    expect((await run({ ...review, contributingRunIds: [first.id] })).id).toBe(first.id);
    const { approval } = await json<{ approval: Approval }>(
      await call("POST", "workspace/pr", {
        title: "Selected",
        body: "Text",
        reviewRunId: first.id,
      }),
      201,
    );
    expect((approval.subject as WorkspacePrSubject).evidence?.runId).toBe(first.id);
    await run(work);
    await json(await decide(server, approval.id, "approve", {}));
    expect(prCreates()).toHaveLength(1);
  }, 20000);

  it("keeps same-name regression proofs distinct and never borrows one for another bug", async () => {
    const other = { name: "adds", regression: true, proof: "other.md" };
    const { run, call, edit } = await refinement({
      worker: [REGRESSION, { summary: "Other", tests: [other] }],
      reviewer: Array(4).fill(approve),
    });
    edit("fix");
    for (const path of ["proofs/adds.md", other.proof])
      await json(
        await call("POST", "artifacts", { scope: "workspace", path, content: "Fail then pass" }),
      );
    const work = { brief, pipeline: "light", bugFix: true };
    const first = await run(work);
    const second = await run(work);
    const missing = await run({ ...review, bugFix: true });
    expect(missing.state).toBe("failed");
    const both = await run({ ...review, bugFix: true, contributingRunIds: [first.id, second.id] });
    expect(both).toMatchObject({ state: "passed", tests: [...REGRESSION.tests, other] });
    expect(
      (await run({ ...review, bugFix: true, contributingRunIds: [second.id, first.id] })).id,
    ).toBe(both.id);
    await json(await ask(call), 201);
  }, 20000);

  it("links a fresh review of changed scope between implementation and correction", async () => {
    const { run, call, edit } = await refinement({
      worker: [DONE, DONE],
      reviewer: [approve, REVISE, approve],
    });
    edit("initial");
    const work = { brief, pipeline: "light" };
    const first = await run(work);
    await json(
      await call("POST", "artifacts", {
        scope: "workspace",
        path: brief,
        content: "Changed scope",
      }),
    );
    const fresh = await run({ ...review, previousRunId: first.id });
    expect(fresh).toMatchObject({
      rootId: first.id,
      previousRunId: first.id,
      state: "changes_requested",
    });
    expect(fresh.workerAgentId).toBeUndefined();
    edit("correction");
    const fixed = await run({ ...work, previousRunId: fresh.id });
    expect(fixed).toMatchObject({ rootId: first.id, previousRunId: fresh.id, state: "passed" });
    await json(await ask(call), 201);
  }, 20000);

  it("counts only implementation corrections across linked review-only passes", async () => {
    const { run, call, edit } = await refinement({
      worker: [DONE, DONE, DONE],
      reviewer: Array(5).fill(REVISE),
    });
    const work = { brief, pipeline: "light" };
    edit("initial");
    const initial = await run(work);
    edit("first");
    const first = await run({ ...work, previousRunId: initial.id });
    const checked = await run({ ...review, previousRunId: first.id });
    expect(checked.workerAgentId).toBeUndefined();
    edit("second");
    const second = await run({ ...work, previousRunId: checked.id });
    expect(second.state).toBe("changes_requested");
    const again = await run({ ...review, previousRunId: second.id });
    expect(again.workerAgentId).toBeUndefined();
    const refused = await json(
      await call("POST", "pipelines", { ...work, previousRunId: again.id }),
      409,
    );
    expect(JSON.stringify(refused)).toContain("correction_strategy_required");
  }, 20000);

  it("reuses a complete implementation review when preparing the same PR", async () => {
    const { workspace, edit, run, call } = await refinement({
      worker: [DONE],
      reviewer: [approve, approve],
    });
    edit("refined");
    const checked = await run({ brief, pipeline: "light" });
    expect(checked.state).toBe("passed");
    const prepared = await run(review);
    expect(prepared.id).toBe(checked.id);
    expect(pipelines.runsOf(workspace.id)).toHaveLength(1);
    const dirty = join(workspace.path, "dirty");
    writeFileSync(dirty, "edit");
    await json(await ask(call), 409);
    rmSync(dirty);
    await json(await ask(call), 409);
    expect((await run(review)).id).not.toBe(checked.id);
    await json(await ask(call), 201);
  });

  it("reuses PR evidence when check and test run in a separate group after review", async () => {
    const { server, run, edit, call } = await refinement({ worker: [DONE], reviewer: [approve] });
    userPipeline(
      server.paths.root,
      "p",
      `${withReview()}\n[[stage]]\nname = "gates"\ngates = ["check", "test"]\n`,
    );
    edit("refined");
    const checked = await run({ brief, pipeline: "p" });
    expect(checked.state, checked.message).toBe("passed");
    expect((await run({ ...review, pipeline: "p" })).id).toBe(checked.id);
    const { approval } = await json<{ approval: Approval }>(await ask(call), 201);
    expect((approval.subject as WorkspacePrSubject).evidence).toMatchObject({
      runId: checked.id,
      reviews: [{ stage: "review", verdict: "approve" }],
      gates: [
        { stage: "gates", action: "check", status: "succeeded" },
        { stage: "gates", action: "test", status: "succeeded" },
      ],
    });
  });

  it("keeps adversarial review when a fresh worker corrects a review-only pass", async () => {
    const { workspace, call, run, edit, covered } = await refinement({
      worker: [DONE],
      reviewer: [approve, approve],
      "adversarial-reviewer": [REVISE, approve],
    });
    edit("scope");
    const first = await run({ ...review, pipeline: "default" });
    expect(first.state).toBe("changes_requested");
    expect(first.workerAgentId).toBeUndefined();
    const correction = { brief, previousRunId: first.id, freshWorker: true };
    const refused = await call("POST", "pipelines", { ...correction, pipeline: "light" });
    expect(refused.status).toBe(409);
    expect(pipelines.runsOf(workspace.id)).toHaveLength(1);
    expect(await covered()).toBe(false);

    edit("correction");
    const next = await run({ ...correction, pipeline: "default" });
    expect(next.state, next.message).toBe("passed");
    expect(kinds(next)).toEqual(["task1", "review1", "review1"]);
    expect(await covered()).toBe(true);
  });

  it("keeps four requested corrections through restart and reuses the fifth full review", {
    timeout: 25_000,
  }, async () => {
    const home = join(scratch, "history");
    const script = {
      worker: Array(5).fill(DONE),
      reviewer: [REVISE, REVISE, REVISE, REVISE, approve],
    };
    const { workspace, call, run, edit, server } = await refinement(script, "pass", home);
    const passes: PipelineRun[] = [];
    for (let round = 1; round <= 5; round++) {
      edit(`edit-${round}`);
      const path = round < 4 ? brief : `fix-${round}.md`;
      if (round >= 4) {
        await json(
          await call("POST", "artifacts", {
            scope: "workspace",
            path,
            content:
              round === 4
                ? "Correction strategy: move validation to the boundary"
                : "Correction strategy: remove the redundant parser",
          }),
        );
      }
      const pass = await run({
        brief: path,
        pipeline: "light",
        name: `Change ${round}`,
        previousRunId: passes.at(-1)?.id,
        freshWorker: round === 4,
      });
      expect(pass.state, pass.message).toBe(round === 5 ? "passed" : "changes_requested");
      passes.push(pass);
    }
    const first = passes[0] as PipelineRun;
    const last = passes[4] as PipelineRun;
    expect(passes[1]?.workerAgentId).toBe(first.workerAgentId);
    expect(last.workerAgentId).not.toBe(first.workerAgentId);
    expect(new Set(passes.map((pass) => pass.turns[1]?.agentId)).size).toBe(5);
    await json(
      await call("POST", "pipelines", { brief, pipeline: "light", previousRunId: first.id }),
      409,
    );
    expect((await run(review)).id).toBe(last.id);
    const { approval } = await json<{ approval: Approval }>(await ask(call), 201);
    await json(await decide(server, approval.id, "decline", {}));
    const again = await json<{ approval: Approval }>(await ask(call, "Reworded"), 201);
    expect((again.approval.subject as WorkspacePrSubject).evidence?.runId).toBe(last.id);
    await stop();
    await start({ home, script, firstId: 1000 });
    expect(pipelines.runsOf(workspace.id).reverse()).toEqual(passes);
    expect(last).toMatchObject({ rootId: first.id, previousRunId: passes[3]?.id });
  });

  it("rejects incomplete gate coverage and a moved base even when the merge base stays put", async () => {
    const { server, workspace, call, run, edit } = await refinement({
      reviewer: [approve, approve],
    });
    edit("scope");
    const first = await run(review);
    await json(
      await call("POST", "artifacts", {
        scope: "workspace",
        path: brief,
        content: "Review changed scope",
      }),
    );
    const next = await run(review);
    expect(next.id).not.toBe(first.id);
    const { approval } = await json<{ approval: Approval }>(await ask(call), 201);
    const path = workspace.path;
    const base = git(path, "rev-parse", "main");
    const moved = git(path, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "advance");
    git(path, "update-ref", "refs/heads/main", moved);
    await json(await decide(server, approval.id, "approve", {}), 409);
    git(path, "update-ref", "refs/heads/main", base);
    server.store.run(
      "UPDATE pipelines_runs SET gate_runs = json_remove(gate_runs, '$[0].attempts[0]') WHERE id = ?",
      next.id,
    );
    await json(await decide(server, approval.id, "approve", {}), 409);
    expect(prCreates()).toEqual([]);
  });

  it("blocks stale reviews at filing and changed proposals at approval", {
    timeout: 15_000,
  }, async () => {
    const { server, workspace, line, origin, call, edit, run } = await refinement({
      reviewer: [approve, approve],
    });
    edit("first");
    expect((await run(review)).state).toBe("passed");
    edit("second");
    await json(await ask(call), 409);
    expect(await openApprovals(server)).toEqual([]);
    expect((await run(review)).state).toBe("passed");
    const { approval } = await json<{ approval: Approval }>(await ask(call), 201);
    writeFileSync(join(workspace.path, "dirty"), "uncommitted");
    await json(await decide(server, approval.id, "approve", {}), 409);
    rmSync(join(workspace.path, "dirty"));
    edit("third");
    expect(await json(await decide(server, approval.id, "approve", {}), 409)).toMatchObject({
      error: { code: "stale_proposal" },
    });
    expect(remoteHas(origin, line)).toBe(false);
    expect(prCreates()).toEqual([]);
  });

  it.each(["review only", "normal pipeline"])(
    "publishes the exact result of one %s on fresh approval",
    async (route) => {
      const { server, workspace, line, origin, call, edit, run } = await refinement({
        worker: [DONE],
        reviewer: [approve],
      });
      edit("refined");
      const checked = await run(route === "review only" ? review : { brief, pipeline: "light" });
      expect(checked.state).toBe("passed");
      const { approval } = await json<{ approval: Approval }>(await ask(call), 201);
      expect(remoteHas(origin, line)).toBe(false);
      await json(
        await decide(server, approval.id, "approve", {
          subject: {
            ...(approval.subject as WorkspacePrSubject),
            body: "Revised",
            mergeWhenReady: true,
          },
        }),
      );
      expect(prCreates()[0]).toContain("--body=Revised");
      expect(git(origin, "rev-parse", line)).toBe(git(workspace.path, "rev-parse", "HEAD"));
      expect(pipelines.runsOf(workspace.id)).toHaveLength(1);
    },
  );

  it("reviews both direct edits and delegated work against the PR base without another task", {
    timeout: 15_000,
  }, async () => {
    const { server, workspace, decline, edit, call, run, covered } = await refinement({
      worker: ["hang"],
      reviewer: [approve, approve, { ...approve, model: "fake/mid" }],
      "adversarial-reviewer": [approve],
    });
    edit("first");
    const task = await json<{ run: PipelineRun }>(
      await call("POST", "pipelines", { brief, pipeline: "light" }),
      201,
    );
    await until(() => !!pipelines.get(task.run.id).workerAgentId);
    const [worker] = pipelines.get(task.run.id).turns;
    if (!worker) throw new Error("Missing worker task");
    await until(() => said(server, worker.agentId).some((m) => m.startsWith("assistant:")));
    edit("delegated");
    await json(
      await asAgent(server, worker.agentId, workspace.id)("POST", "reports", {
        turn: worker.id,
        ...DONE,
      }),
    );
    expect((await untilEnded(server, task.run.id)).state).toBe("passed");
    expect(await covered()).toBe(true);
    expect(await covered({ ...decline, base: "release" })).toBe(false);
    expect(await covered({ ...decline, line: null })).toBe(false);
    edit("second");
    expect(await covered()).toBe(false);
    await json(
      await call("POST", "artifacts", {
        scope: "workspace",
        path: "proofs/adds.md",
        content: "fails before fix",
      }),
    );
    const checked = await run({ brief, bugFix: true, review: { tests: REGRESSION.tests } });
    expect(checked).toMatchObject({ state: "passed", tests: REGRESSION.tests });
    expect(checked.workerAgentId).toBeUndefined();
    expect(kinds(checked)).toEqual(["review1", "review1"]);
    const diff = await json<{ content: string }>(
      await call(
        "GET",
        `artifacts/file?scope=workspace&path=pipelines/${checked.id}/review-1.diff`,
      ),
    );
    for (const addition of ["two", "first", "delegated", "second"])
      expect(diff.content).toContain(`+${addition}`);
    expect(await covered()).toBe(true);
    writeFileSync(join(workspace.path, "dirty"), "dirty");
    expect(await covered()).toBe(false);
    rmSync(join(workspace.path, "dirty"));
    writeTiers(server.paths.root, { ...TIERS, "fake/fake-1": "heavy", "fake/strong": "medium" });
    expect(await run(review)).toMatchObject({ state: "passed", turns: [{ model: "fake/mid" }] });
    expect(await covered()).toBe(true);
    edit("third");
    expect(await covered()).toBe(false);
  });

  it.each(["alone", "with edits", "with a rename"])(
    "shows an executable-bit change %s in the certified review diff",
    async (change) => {
      const { workspace, call, run, covered } = await refinement({ reviewer: [approve] });
      const { path } = workspace;
      if (change !== "with edits") git(path, "checkout", "main", "--", "a.txt");
      const file = change === "with a rename" ? "renamed.txt" : "a.txt";
      if (file !== "a.txt") git(path, "mv", "a.txt", file);
      git(path, "config", "core.filemode", "false");
      git(path, "update-index", "--chmod=+x", file);
      git(path, "commit", "-qm", "Make executable");
      const checked = await run(review);
      const diff = await json<{ content: string }>(
        await call(
          "GET",
          `artifacts/file?scope=workspace&path=pipelines/${checked.id}/review-1.diff`,
        ),
      );
      expect(diff.content).toContain("old mode 100644\nnew mode 100755");
      if (change === "with edits") expect(diff.content).toContain("+two");
      if (change === "with a rename") expect(diff.content).toContain("diff renamed renamed.txt");
      expect(await covered()).toBe(true);
    },
  );

  it("binds both reviewers to binary, oversized and overflow changes even beyond the list limit", {
    timeout: 15_000,
  }, async () => {
    const { workspace, call, run, covered } = await refinement({
      reviewer: [inspected],
      "adversarial-reviewer": [inspected],
    });
    const { path } = workspace;
    writeFileSync(join(path, "gone"), "\0gone");
    writeFileSync(join(path, "old"), "\0original");
    git(path, "add", ".");
    git(path, "commit", "-qm", "Base assets");
    git(path, "update-ref", "refs/heads/main", "HEAD");
    git(path, "commit", "--allow-empty", "-qm", "Same tree");
    git(path, "rm", "gone");
    git(path, "mv", "old", "z-new");
    writeFileSync(join(path, "large"), "line\n".repeat(3001));
    for (let i = 0; i < 1000; i++) writeFileSync(join(path, `pic-${i}`), "\0picture");
    git(path, "add", ".");
    git(path, "config", "core.filemode", "false");
    git(path, "update-index", "--chmod=+x", "z-new");
    git(path, "commit", "-qm", "Change assets");
    const checked = await run({ brief, review: { tests: [] } });
    expect(checked.state).toBe("passed");
    const { content } = await json<{ content: string }>(
      await call("GET", `artifacts/file?scope=workspace&path=pipelines/${checked.id}/omitted.json`),
    );
    const inventory = JSON.parse(content);
    expect(inventory.from).toBe(git(path, "rev-parse", "main"));
    expect(inventory.to).toBe(git(path, "rev-parse", "HEAD"));
    expect(inventory.omitted).toHaveLength(1003);
    expect(inventory.omitted[0]).toMatchObject({
      path: "gone",
      status: "deleted",
      reason: "binary",
      newMode: "000000",
    });
    expect(inventory.omitted[1]).toMatchObject({ path: "large", reason: "too_large" });
    expect(inventory.omitted.at(-1)).toMatchObject({
      oldPath: "old",
      path: "z-new",
      reason: "overflow",
      oldMode: "100644",
      newMode: "100755",
    });
    expect(checked.turns.map((turn) => turn.report?.inspectedOmissions)).toEqual([
      inventory.digest,
      inventory.digest,
    ]);
    expect(await covered()).toBe(true);
    git(path, "update-ref", "refs/heads/main", "HEAD^");
    expect(await covered()).toBe(false);
  });

  it("requires each inspection for PR coverage without changing ordinary run outcomes", {
    timeout: 15_000,
  }, async () => {
    const { server, workspace, call, run, covered, origin, line } = await refinement({
      worker: [DONE, DONE],
      reviewer: [inspected, { ...approve, inspectedOmissions: "0".repeat(64) }, inspected],
      "adversarial-reviewer": [approve],
    });
    writeFileSync(join(workspace.path, "image"), "\0image");
    git(workspace.path, "add", "image");
    git(workspace.path, "commit", "-qm", "Add image");
    expect(await run({ brief, review: { tests: [] } })).toMatchObject({
      state: "failed",
      message: expect.stringMatching(/adversarial.*inspection/),
    });
    expect(await covered()).toBe(false);
    expect((await run({ brief, pipeline: "light" })).state).toBe("passed");
    expect(await covered()).toBe(false);
    const checked = await run({ brief, pipeline: "light" });
    expect(checked.state).toBe("passed");
    expect(await covered()).toBe(true);
    const { approval } = await json<{ approval: Approval }>(await ask(call), 201);
    await json(
      await call("POST", "artifacts", {
        scope: "workspace",
        path: `pipelines/${checked.id}/omitted.json`,
        content: "{}",
      }),
    );
    expect(await covered()).toBe(false);
    expect(await json(await decide(server, approval.id, "approve", {}), 409)).toMatchObject({
      error: { code: "pr_review_required" },
    });
    expect(remoteHas(origin, line)).toBe(false);
    expect(prCreates()).toEqual([]);
  });

  it("refuses review before dispatch when the default PR base changed after decline", async () => {
    const { workspace, run, covered } = await refinement({ reviewer: [approve] });
    git(workspace.path, "update-ref", "refs/remotes/origin/release", "main");
    git(workspace.path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/release");
    expect(await run(review)).toMatchObject({ state: "failed", turns: [], gateRuns: [] });
    expect(await covered()).toBe(false);
  });

  it("retries a repeatable test on the review-only revision without a worker", async () => {
    const { run, covered } = await refinement({ reviewer: [approve] }, "fail-first");
    const checked = await run(review);
    expect(kinds(checked)).toEqual(["review1"]);
    expect(checked.gateRuns[0]?.attempts).toMatchObject([
      { action: "check", status: "succeeded" },
      { action: "test", status: "failed" },
      { action: "test", status: "succeeded", retry: true },
    ]);
    expect(await covered()).toBe(true);
  });

  it("returns a revise and a red gate to the chat without fixes, polish or acceptance", async () => {
    const { server, decline, run, covered, edit, call } = await refinement(
      { reviewer: [REVISE, approve] },
      "fail",
    );
    edit("refined");
    const revised = await run(review);
    expect(revised.state).toBe("changes_requested");
    expect(kinds(revised)).toEqual(["review1"]);
    expect(revised.gateRuns).toEqual([]);
    await deliveredWith(server, decline.agentId, FINDING.title);
    const failed = await run(review);
    expect(failed).toMatchObject({ state: "failed", gateRuns: [{ state: "failed" }] });
    expect(kinds(failed)).toEqual(["review1"]);
    expect(await covered()).toBe(false);
    await json(await ask(call), 409);
    expect(await openApprovals(server)).toEqual([]);
  });

  it("ignores a worker that crashed before replying but still requires the replacement's model", async () => {
    const { server, call, run, covered, edit } = await refinement({
      worker: ["crash", DONE],
      reviewer: [approve, approve],
    });
    edit("refined");
    const { run: task } = await json<{ run: PipelineRun }>(
      await call("POST", "pipelines", { brief, pipeline: "light" }),
      201,
    );
    await until(() => !!pipelines.get(task.id).blocked);
    await json(await server.request("POST", `/api/pipelines/runs/${task.id}/fresh`));
    const passed = await untilEnded(server, task.id);
    expect(passed.state).toBe("passed");
    expect(await covered()).toBe(true);
    edit("another");
    expect((await run(review)).state).toBe("passed");
    expect(await covered()).toBe(true);

    const { sessionFile } =
      (await servers[0]?.agents.manager().handoff(passed.workerAgentId as string)) ?? {};
    if (!sessionFile) throw new Error("Missing worker session");
    rmSync(sessionFile);
    expect(await run(review)).toMatchObject({ state: "failed", turns: [] });
  });

  it("certifies lower-tier review of delegated work but not an unexplained single-pass revise", {
    timeout: 15_000,
  }, async () => {
    const { run, covered } = await refinement({
      worker: [{ ...DONE, model: "fake/strong" }, DONE],
      reviewer: [approve, { ...approve, model: "fake/mid" }, approve],
      "adversarial-reviewer": [REVISE],
    });
    await run({ brief, pipeline: "light" });
    expect(await covered()).toBe(true);
    expect((await run(review)).state).toBe("passed");
    expect(await covered()).toBe(true);
    const revised = await run({ brief });
    expect(revised.state).toBe("changes_requested");
    expect(kinds(revised)).toEqual(["task1", "review1", "review1"]);
    expect(await covered()).toBe(false);
  });

  it("refuses initial and pending review starts", async () => {
    const server = await start();
    const { workspace, call } = await branchWorkspace(server, "guard");
    await json(
      await call("POST", "artifacts", { scope: "workspace", path: brief, content: "Review" }),
    );
    await json(await call("POST", "pipelines", review), 403);
    const { approval } = await json<{ approval: Approval }>(await ask(call), 201);
    await json(await decide(server, approval.id, "decline", {}));
    server.advance(1);
    await json(await ask(call), 201);
    expect(await bridge.declinedPr(approval)).toBeUndefined();
    await json(await call("POST", "pipelines", review), 403);
    expect(pipelines.runsOf(workspace.id)).toEqual([]);
  });
});

describe("a chat asks to open its workspace's PR", () => {
  it("files one workspace-pr approval, pushes and creates nothing, and answers a retry with the same approval", async () => {
    const server = await start();
    const { call, origin, line, workspace } = await branchWorkspace(server, "ask");

    const first = await json<{ approval: Approval }>(await ask(call, "Ship it", "tool-1"), 201);
    const retry = await json<{ approval: Approval }>(await ask(call, "Ship it", "tool-1"), 201);

    expect(retry.approval.id).toBe(first.approval.id);
    expect(first.approval).toMatchObject({
      kind: "workspace-pr",
      state: "open",
      subject: { workspaceId: workspace.id, title: "Ship it", body: "What changed.", base: "main" },
    });
    expect((await openApprovals(server)).map((approval) => approval.id)).toEqual([
      first.approval.id,
    ]);
    expect(prCreates()).toEqual([]);
    expect(remoteHas(origin, line)).toBe(false);
  });

  it("opens the PR once with the edited title on approve, and pushes the branch", async () => {
    const server = await start();
    const { call, origin, line } = await branchWorkspace(server, "approve");
    const { approval } = await json<{ approval: Approval }>(await ask(call), 201);

    await json(
      await decide(server, approval.id, "approve", {
        subject: { ...(approval.subject as WorkspacePrSubject), title: "Edited title" },
      }),
    );

    expect(prCreates()).toHaveLength(1);
    expect(prCreates()[0]).toEqual(
      expect.arrayContaining(["--title=Edited title", "--body=What changed.", "--base=main"]),
    );
    expect(remoteHas(origin, line)).toBe(true);
    expect(await openApprovals(server)).toEqual([]);
  });

  it("opens nothing on decline, and allows a new request", async () => {
    const server = await start();
    const { call, origin, line } = await branchWorkspace(server, "decline");
    const { approval } = await json<{ approval: Approval }>(await ask(call), 201);

    const note = "Should the delete control ask first or offer Undo?";
    await json(await decide(server, approval.id, "decline", { note }));
    await deliveredWith(server, approval.agentId, note);
    expect(await openApprovals(server)).toEqual([]);

    expect(prCreates()).toEqual([]);
    expect(remoteHas(origin, line)).toBe(false);
    const again = await json<{ approval: Approval }>(await ask(call, "Better"), 201);
    expect(again.approval.id).not.toBe(approval.id);
    expect(await bridge.declinedPr(approval)).toBeUndefined();
    expect(prs.declined(approval.workspaceId)?.approvalId).toBe(approval.id);
    await json(await decide(server, again.approval.id, "approve", {}));
    expect(prs.declined(approval.workspaceId)).toBeUndefined();
  });

  it("records the filed revision only on a real decline and never transfers it to another chat", async () => {
    const server = await start();
    const { call, origin, workspace, line } = await branchWorkspace(server, "bare");
    const headId = git(workspace.path, "rev-parse", "HEAD");
    const { approval } = await json<{ approval: Approval }>(await ask(call), 201);
    expect(await bridge.declinedPr(approval)).toBeUndefined();
    expect(prs.declined(workspace.id)).toBeUndefined();
    git(workspace.path, "commit", "--allow-empty", "-qm", "later");
    const { approval: decision } = await json<{ approval: Approval }>(
      await decide(server, approval.id, "decline", {}),
    );
    const decline = {
      workspaceId: workspace.id,
      agentId: approval.agentId,
      approvalId: approval.id,
      declinedAt: decision.decidedAt,
      base: "main",
      line,
      headId,
    };
    expect(await bridge.declinedPr(approval)).toEqual(decline);
    expect(
      await json(await server.request("GET", `/api/pipelines/workspaces/${workspace.id}/runs`)),
    ).toEqual({ runs: [] });
    expect(prCreates()).toEqual([]);
    expect(remoteHas(origin, line)).toBe(false);

    const { agent } = await json<{ agent: { id: string } }>(
      await server.request("POST", "/api/agents/chats", {
        workspaceId: workspace.id,
        kind: "worker",
      }),
      201,
    );
    expect(
      await bridge.declinedPr({ workspaceId: workspace.id, agentId: agent.id }),
    ).toBeUndefined();
    expect(prs.declined(workspace.id)).toEqual(decline);
    await json(await ask(asAgent(server, agent.id, workspace.id)), 409);
    expect(await openApprovals(server)).toEqual([]);
  });

  it("requires fresh review to refile a legacy decline without a recorded branch or commit", async () => {
    const home = join(scratch, "legacy");
    const { server, workspace, decline } = await refinement({}, "pass", home);
    await stop();
    const db = new DatabaseSync(server.paths.database);
    db.exec(`
      DROP TABLE IF EXISTS github_pr_calls;
      DROP TABLE IF EXISTS github_pr_holds;
      DROP TABLE IF EXISTS github_pr_publications;
      DROP TABLE github_pr_recovery;
      DROP TABLE github_pr_task_events;
      DROP TABLE github_pr_task_sends;
      DROP TABLE github_pr_manual_sends;
      DROP TABLE github_pr_unresolved;
      DROP TABLE github_pr_proposals;
      DROP TABLE github_pr_declines;
      ALTER TABLE github_pr_asks DROP COLUMN refines;
      ALTER TABLE github_pr_asks DROP COLUMN head_id;
      ALTER TABLE github_pr_asks DROP COLUMN line;
      ALTER TABLE github_pr_asks DROP COLUMN agent_id;
      DELETE FROM core_migrations WHERE module = 'github-pr' AND version > 10;
    `);
    db.close();

    const upgraded = await start({ home, firstId: 1000, script: { reviewer: [approve] } });
    upgraded.advance(10_000);
    const call = asAgent(upgraded, decline.agentId, workspace.id);
    expect(prs.declined(workspace.id)).toMatchObject({ line: null, headId: null });
    expect(await json(await ask(call), 409)).toMatchObject({
      error: { code: "pr_review_required" },
    });
    const { run } = await json<{ run: PipelineRun }>(await call("POST", "pipelines", review), 201);
    expect((await untilEnded(upgraded, run.id)).state).toBe("passed");
    const { approval } = await json<{ approval: Approval }>(await ask(call), 201);
    await json(await decide(upgraded, approval.id, "approve", {}));
    expect(prCreates()).toHaveLength(1);
  });

  it("recovers a repeat decline made while the PR module was disabled without leaving a pending ask", async () => {
    const home = join(scratch, "home");
    const server = await start({ home });
    const { call, workspace } = await branchWorkspace(server, "repeat");
    const first = await json<{ approval: Approval }>(await ask(call), 201);
    await json(await decide(server, first.approval.id, "decline", {}));
    const { approval } = await json<{ approval: Approval }>(await ask(call, "Revised"), 201);
    await stop();
    const disabled = await start({ home, withoutGithubPr: true, firstId: 1000 });
    disabled.advance(10_000);
    await json(await decide(disabled, approval.id, "decline", {}));
    await stop();
    const restarted = await start({ home, firstId: 2000 });
    expect(await bridge.declinedPr(approval)).toMatchObject({
      approvalId: approval.id,
      headId: git(workspace.path, "rev-parse", "HEAD"),
    });
    const retry = asAgent(restarted, approval.agentId, workspace.id);
    await json(await ask(retry, "Final"), 201);
  });

  it("answers 422 not_supported for a workspace that cannot be published, and files nothing", async () => {
    const server = await start();
    const folder = join(scratch, "plain");
    mkdirSync(join(folder, ".pi-spore"), { recursive: true });
    writeFileSync(join(folder, ".pi-spore", "config.toml"), "");
    const { project } = await json<{ project: { id: string } }>(
      await server.request("POST", "/api/projects", { path: folder }),
      201,
    );
    const { workspace } = await json<{ workspace: Workspace }>(
      await server.request("POST", "/api/workspaces", {
        projectId: project.id,
        name: "plain",
        isolation: "in-place",
      }),
      201,
    );
    const call = await chatOf(server, workspace.id);

    const response = await ask(call);

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "not_supported" } });
    expect(await openApprovals(server)).toEqual([]);
  });

  it("answers 409 workspace_pr_asked, naming the first approval, while one is open", async () => {
    const server = await start();
    const { call } = await branchWorkspace(server, "twice");
    const { approval } = await json<{ approval: Approval }>(await ask(call), 201);

    const response = await ask(call, "Again");

    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("workspace_pr_asked");
    expect(body.error.message).toContain(approval.id);
    expect((await openApprovals(server)).map((entry) => entry.id)).toEqual([approval.id]);
  });

  it("answers 409 pr_exists when the workspace's PR is open, and files nothing", async () => {
    const server = await start();
    const { call, workspace } = await branchWorkspace(server, "exists");
    const { approval } = await json<{ approval: Approval }>(await ask(call), 201);
    await json(await decide(server, approval.id, "decline", {}));
    await json(
      await server.request("POST", `/api/github-pr/workspaces/${workspace.id}/publish`, {
        title: "Already",
        body: "",
        base: "main",
        confirm: true,
      }),
      201,
    );

    const response = await ask(call);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "pr_exists" } });
    expect(await openApprovals(server)).toEqual([]);
    expect(prs.declined(workspace.id)).toBeUndefined();
  });

  it("answers 409 uncommitted_changes naming the files, and files and pushes nothing", async () => {
    const server = await start();
    const { call, origin, line, workspace } = await branchWorkspace(server, "dirty");
    writeFileSync(join(workspace.path, "Packages.meta"), "new\n");

    const response = await ask(call);

    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("uncommitted_changes");
    expect(body.error.message).toContain("Packages.meta");
    expect(await openApprovals(server)).toEqual([]);
    expect(prCreates()).toEqual([]);
    expect(remoteHas(origin, line)).toBe(false);
  });

  it("answers 422 not_supported without the github-pr module", async () => {
    const server = await start({ withoutGithubPr: true });
    const { call } = await branchWorkspace(server, "nomod");

    const response = await ask(call);

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "not_supported" } });
    expect(await openApprovals(server)).toEqual([]);
  });

  it.each([
    ["workspaceId", "other"],
    ["base", "develop"],
  ])(
    "keeps the approval open when approve changes %s, with 422 approval_workspace_changed",
    async (field, value) => {
      const server = await start();
      const { call, origin, line } = await branchWorkspace(
        server,
        `changed-${field.toLowerCase()}`,
      );
      const { approval } = await json<{ approval: Approval }>(await ask(call), 201);

      const response = await decide(server, approval.id, "approve", {
        subject: { ...(approval.subject as WorkspacePrSubject), [field]: value },
      });

      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({
        error: { code: "approval_workspace_changed" },
      });
      expect((await openApprovals(server)).map((entry) => entry.id)).toEqual([approval.id]);
      expect(prCreates()).toEqual([]);
      expect(remoteHas(origin, line)).toBe(false);
    },
  );
});

describe("project status", () => {
  const path = (projectId: string) => `/api/workspaces/projects/${projectId}/status`;
  const status = async (server: TestServer, projectId: string) =>
    parse(
      ProjectStatus,
      await json(await server.request("GET", path(projectId))),
      "project status",
    );
  const add = async (server: TestServer, projectId: string, request: CreateCardRequest) =>
    (
      await json<{ card: Card }>(
        await server.request("POST", "/api/kanban/cards", { projectId, ...request }),
        201,
      )
    ).card;
  const link = async (server: TestServer, card: Card, workspaceId: string) =>
    json(await server.request("POST", `/api/kanban/cards/${card.id}/start`, { workspaceId }), 201);

  it("joins shared work once and follows decisions, board blockers and cached PR changes without polling", async () => {
    const server = await start();
    server.services.jobs.stop();
    const {
      workspace: { id, projectId },
      call,
    } = await branchWorkspace(server, "shared");
    const first = await add(server, projectId, { title: "First" });
    await link(server, first, id);
    await link(server, await add(server, projectId, { title: "Second" }), id);
    const next = await add(server, projectId, {
      title: "Next",
      column: "ready",
      blockedBy: [{ kind: "card", id: first.id }],
    });
    const { approval } = await json<{ approval: Approval }>(await ask(call), 201);
    expect(await status(server, projectId)).toMatchObject({
      decisions: [{ id: approval.id, kind: "approval", href: "#/" }],
      pullRequests: [],
    });
    await json(await decide(server, approval.id, "approve", {}));
    userPipeline(server.paths.root, "p", IMPLEMENT);
    const { run } = await json<{ run: { id: string } }>(await startRun(server, id), 201);
    const calls = ghCalls();
    const current = await status(server, projectId);
    expect(current).toMatchObject({
      decisions: [],
      partial: false,
      workspaces: [
        {
          id,
          prNumber: 1,
          pipeline: {
            id: run.id,
            state: "running",
            href: `#/workspaces/${id}?pane=pipeline&run=${run.id}`,
          },
        },
      ],
      pullRequests: [{ number: 1, state: "open", lastKnown: true, stale: false }],
    });
    expect(current.cards).toHaveLength(3);
    expect(current.cards[0]).toMatchObject({
      id: next.id,
      blocked: true,
      prerequisites: [{ id: first.id, column: "review", open: true, href: `#/board/${first.id}` }],
    });
    server.advance(600_000);
    expect((await status(server, projectId)).pullRequests).toMatchObject([{ stale: true }]);
    expect(ghCalls()).toEqual(calls);
    const gh = JSON.parse(readFileSync(ghState(), "utf8"));
    gh.prs[0].state = "MERGED";
    writeFileSync(ghState(), JSON.stringify(gh));
    await json(await server.request("GET", `/api/github-pr/workspaces/${id}?refresh=1`));
    expect(await status(server, projectId)).toMatchObject({
      cards: [],
      workspaces: [{ id, state: "active" }],
      pullRequests: [{ state: "merged", stale: false }],
    });
    expect(ghCalls()).toHaveLength(calls.length + 1);
  });

  it("hides foreign links and decision payloads and rejects agent credentials", async () => {
    const server = await start();
    server.services.jobs.stop();
    const { workspace: own, call } = await branchWorkspace(server, "local");
    const { workspace: other, call: foreign } = await branchWorkspace(server, "elsewhere");
    const blocker = await add(server, other.projectId, { title: "Foreign title" });
    const moved = await add(server, other.projectId, { title: "Moved" });
    await link(server, moved, other.id);
    await json(
      await server.request("PATCH", `/api/kanban/cards/${moved.id}`, { projectId: own.projectId }),
    );
    const card = await add(server, own.projectId, {
      title: "Blocked",
      body: "Payload",
      blockedBy: [
        { kind: "workspace", id: other.id },
        { kind: "card", id: blocker.id },
      ],
    });
    await json(
      await call("POST", `cards/${card.id}/start`, {
        target: { kind: "existing", workspaceId: own.id },
        reason: "Payload",
      }),
      201,
    );
    await json(await foreign("POST", "questions", { question: "Foreign prompt" }), 201);
    const view = await status(server, own.projectId);
    expect(view).toMatchObject({
      partial: true,
      decisions: [{ kind: "approval" }],
      workspaces: [{ id: own.id }],
      cards: [
        { id: card.id, prerequisites: [{ kind: "unavailable" }, { kind: "unavailable" }] },
        { id: moved.id, workspaceId: null },
      ],
    });
    for (const text of [other.projectId, other.id, blocker.id, "Foreign", "elsewhere", "Payload"])
      expect(JSON.stringify(view)).not.toContain(text);
    const token = server.agentTokens.issue({
      workspaceId: own.id,
      agentId: "agent",
      readOnly: true,
    });
    expect(
      (
        await server.request("GET", path(other.projectId), undefined, {
          "x-pi-spore-token": "",
          authorization: `Bearer ${token}`,
        })
      ).status,
    ).toBe(401);
  });

  it("keeps planner decisions but not planner work, verifies the docs path and reports omissions", async () => {
    const server = await start({ withoutGithubPr: true });
    const root = join(scratch, "plain");
    mkdirSync(root);
    const {
      project: { id },
    } = await json<{ project: { id: string } }>(
      await server.request("POST", "/api/projects", { path: root }),
      201,
    );
    const { workspace } = await json<{ workspace: Workspace }>(
      await server.request("POST", "/api/workspaces/planner", { projectId: id }),
    );
    expect(await status(server, id)).toMatchObject({
      decisions: [],
      cards: [],
      workspaces: [],
      pullRequests: "unavailable",
      docs: "missing",
    });
    const call = await chatOf(server, workspace.id);
    await json(await call("POST", "questions", { question: "Private prompt" }), 201);
    mkdirSync(join(root, "docs"));
    const index = join(root, "docs/index.md");
    symlinkSync(ghState(), index);
    expect((await status(server, id)).docs).toBe("unavailable");
    rmSync(index);
    writeFileSync(index, "# Index");
    const blockedBy = [];
    for (let i = 0; i < 20; i++) {
      const card = await add(server, id, { title: `Phase ${i}`, column: "in-progress" });
      if (i < 6) blockedBy.push({ kind: "card" as const, id: card.id });
    }
    const blocked = await add(server, id, { title: "x".repeat(150), blockedBy });
    const view = await status(server, id);
    expect(view).toMatchObject({
      decisions: [{ kind: "question", workspaceId: workspace.id }],
      docs: "docs/index.md",
      workspaces: [],
      partial: true,
      omitted: { cards: 1 },
    });
    expect(JSON.stringify(view)).not.toContain("Private prompt");
    expect(view.cards).toHaveLength(20);
    expect(view.cards[0]).toMatchObject({ id: blocked.id, omittedPrerequisites: 1 });
    expect(view.cards[0]?.prerequisites).toHaveLength(5);
    expect(view.cards[0]?.title).toMatch(/…$/);
    expect((await server.request("GET", path("missing"))).status).toBe(404);
  });
});

describe("a chat pushes its workspace's branch", () => {
  const push = (call: Awaited<ReturnType<typeof chatOf>>) => call("POST", "workspace/push", {});

  it("sends the workspace's commit to origin and answers the remote and line", async () => {
    const server = await start();
    const { call, origin, line, workspace } = await branchWorkspace(server, "push");
    expect(remoteHas(origin, line)).toBe(false);

    const answer = await json<{ remote: string; line: string }>(await push(call));

    expect(answer).toEqual({ remote: "origin", line });
    expect(git(origin, "rev-parse", line)).toBe(git(workspace.path, "rev-parse", "HEAD"));
  });

  it("refuses a side chat with 403 read_only_chat, and pushes nothing", async () => {
    const server = await start();
    const { origin, line, workspace } = await branchWorkspace(server, "push-side");
    // The workspace's chat already exists, so this answers 200 with it.
    const { agent } = await json<{ agent: { id: string } }>(
      await server.request("POST", "/api/agents", { workspaceId: workspace.id }),
      200,
    );
    const side = asAgent(server, agent.id, workspace.id, true);

    const response = await push(side);

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "read_only_chat" } });
    expect(remoteHas(origin, line)).toBe(false);
  });

  it("answers 422 not_supported for a workspace without its own branch", async () => {
    const server = await start();
    const folder = join(scratch, "push-plain");
    mkdirSync(join(folder, ".pi-spore"), { recursive: true });
    writeFileSync(join(folder, ".pi-spore", "config.toml"), "");
    const { project } = await json<{ project: { id: string } }>(
      await server.request("POST", "/api/projects", { path: folder }),
      201,
    );
    const { workspace } = await json<{ workspace: Workspace }>(
      await server.request("POST", "/api/workspaces", {
        projectId: project.id,
        name: "plain",
        isolation: "in-place",
      }),
      201,
    );
    const call = await chatOf(server, workspace.id);

    const response = await push(call);

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "not_supported" } });
  });

  it("answers 409 push_failed when origin has a commit the branch lacks, and leaves origin alone", async () => {
    const server = await start();
    const { call, origin, line, workspace } = await branchWorkspace(server, "push-reject");
    await json(await push(call));
    const pushed = git(origin, "rev-parse", line);
    // Origin gets a commit from another clone, so the workspace's next push would rewind it.
    const other = join(scratch, "push-reject-other");
    git(scratch, "clone", "-q", "-b", line, origin, other);
    writeFileSync(join(other, "b.txt"), "theirs\n");
    git(other, "add", ".");
    git(other, "commit", "-q", "-m", "theirs");
    git(other, "push", "-q", "origin", line);
    const theirs = git(origin, "rev-parse", line);
    writeFileSync(join(workspace.path, "a.txt"), "three\n");
    git(workspace.path, "commit", "-q", "-am", "mine");

    const response = await push(call);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "push_failed" } });
    expect(theirs).not.toBe(pushed);
    expect(git(origin, "rev-parse", line)).toBe(theirs);
  });
});
