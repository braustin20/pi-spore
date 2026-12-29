import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PipelineRun } from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  DONE,
  getRun,
  scratch,
  scriptEnv,
  servers,
  setUp,
  start,
  startRun,
  tearDown,
  userPipeline,
  withReview,
  workspace,
} from "./pipelines-testing.js";
import { json, until } from "./testing.js";

beforeEach(setUp);
afterEach(tearDown);
const fixture = fileURLToPath(new URL("../test-fixtures/fake-agy.mjs", import.meta.url));
async function review(scenario: string) {
  const sync = join(scratch, scenario);
  mkdirSync(sync);
  const server = await start({
    home: join(scratch, "home"),
    env: scriptEnv({ worker: [DONE] }),
    ...(scenario !== "absent" && {
      reviewCommand: { command: process.execPath, args: [fixture, scenario, sync] },
    }),
  });
  const { projectId } = await workspace(server, "project", { git: true });
  const {
    workspace: { path: folder, id: workspaceId },
  } = await json<{ workspace: { path: string; id: string } }>(
    await server.request("POST", "/api/workspaces", {
      projectId,
      name: "review",
      isolation: "new",
      base: "main",
    }),
    201,
  );
  await json(await server.request("POST", "/api/agents", { workspaceId }), 201);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: folder, encoding: "utf8" }).trim();
  writeFileSync(join(folder, "AGENTS.md"), "Review the boundary");
  writeFileSync(join(folder, "a.txt"), "bad change\n");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "test");
  userPipeline(
    server.paths.root,
    "p",
    withReview('runtime = "antigravity"', 'model = "antigravity/gemini-helium"', 'effort = "low"'),
  );
  const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
  const state = () => getRun(server, run.id);
  const receipt = join(sync, "receipt");
  await until(async () => existsSync(receipt) || !!(await state()).blocked);
  return {
    state,
    server,
    folder,
    receipt,
    git,
    release: () => writeFileSync(join(sync, "release"), ""),
  };
}

it("holds a native MCP receipt until correlated completion on the pinned Git head", async () => {
  const { state, receipt, git, release } = await review("success");
  const pending = await state();
  expect(pending.blocked).toBeUndefined();
  expect(pending.turns[1]?.model).toBe("antigravity/gemini-helium");
  expect(pending.turns[1]?.report).toBeUndefined();
  expect(readFileSync(receipt, "utf8")).toBe(git("rev-parse", "HEAD"));
  release();
  await until(async () => {
    const run = await state();
    return run.state !== "running" || !!run.blocked;
  });
  expect(await state()).toMatchObject({
    state: "passed",
    turns: [
      { role: "worker" },
      {
        model: "antigravity/gemini-helium",
        report: { verdict: "approve", summary: "Checked the patch" },
      },
    ],
  });
});

it("does not replay an interrupted native review after restart", async () => {
  const { state } = await review("restart");
  const pending = await state();
  expect(pending.blocked).toBeUndefined();
  const first = servers.pop();
  first?.server.services.jobs.stop();
  await first?.agents.manager().stopAll();
  first?.server.close();
  const second = await start({ home: join(scratch, "home"), firstId: 1000 });
  await until(async () => !!(await getRun(second, pending.id)).blocked);
  const run = await getRun(second, pending.id);
  expect(run.blocked).toContain("interrupted");
  expect(run.turns[1]?.report).toBeUndefined();
});

it.each(["stale", "cancel"])("discards the native receipt on %s", async (scenario) => {
  const { state, folder, release, server } = await review(scenario);
  const pending = await state();
  expect(pending.blocked).toBeUndefined();
  if (scenario === "cancel") {
    await json(await server.request("POST", `/api/pipelines/runs/${pending.id}/cancel`));
    expect((await state()).state).toBe("stopped");
  } else {
    writeFileSync(join(folder, "a.txt"), "unreviewed");
    release();
    await until(async () => !!(await state()).blocked);
  }
  expect((await state()).turns[1]?.report).toBeUndefined();
});

it.each([
  ["absent", "Install the official agy"],
  ["wrong-server", "permission denied"],
  ["different-session", "permission denied"],
  ["abnormal", "did not finish normally"],
  ["after-end", "exited unexpectedly"],
  ["no-call", "permission denied"],
  ["changed-args", "workbench refused"],
  ["duplicate", "workbench refused"],
  ["crash", "exited unexpectedly"],
  ["prose", "without a scoped report"],
  ["login", "login required"],
  ["model", "confirm model"],
  ["thought_level", "confirm thought_level"],
])("blocks native review without fallback or replay: %s", async (scenario, reason) => {
  const { state, server } = await review(scenario);
  const run = await state();
  expect(run.blocked).toContain(reason);
  expect(run.blocked).not.toContain("private message");
  expect(run.turns[1]?.report).toBeUndefined();
  expect((await server.request("POST", `/api/pipelines/runs/${run.id}/retry`)).status).toBe(409);
});
