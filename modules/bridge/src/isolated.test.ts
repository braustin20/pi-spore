import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PipelineRun } from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  getRun,
  scratch,
  servers,
  setUp,
  start,
  startBugFix,
  tearDown,
  userPipeline,
  withReview,
  workspace,
} from "./pipelines-testing.js";
import { asAgent, json, until } from "./testing.js";

beforeEach(setUp);
afterEach(async () => {
  vi.restoreAllMocks();
  await tearDown();
});

async function prepare(runtime: string) {
  const codex = runtime === "codex";
  const sync = join(scratch, "protocol");
  mkdirSync(sync);
  const fixture = fileURLToPath(
    new URL(
      codex ? "../../agents/test-fixtures/fake-codex.mjs" : "../test-fixtures/fake-agy.mjs",
      import.meta.url,
    ),
  );
  const command = { command: process.execPath, args: [fixture, "isolated", sync] };
  const home = join(scratch, "home");
  const server = await start({
    home,
    ...(codex ? { codexCommand: command } : { reviewCommand: command }),
  });
  const { projectId, folder } = await workspace(server, "offline", {
    git: true,
    config: `[actions.check]
run=["node","--check","test.mjs"]
[actions.test]
run=["node","test.mjs"]`,
  });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git(folder, "config", "user.name", "t");
  git(folder, "config", "user.email", "t@t");
  mkdirSync(join(folder, "docs"));
  for (const [path, text] of Object.entries({
    "AGENTS.md": "Follow the index",
    ".gitignore": "ignored.txt",
    "obsolete.txt": "obsolete",
    "docs/index.md": "architecture.md",
    "docs/architecture.md": `${"x".repeat(17000)}long reference${"y".repeat(600000)}`,
  }))
    writeFileSync(join(folder, path), text);
  git(folder, "add", ".");
  git(folder, "commit", "-qm", "inputs");
  git(folder, "branch", "-f", "main", "HEAD");
  const {
    workspace: { path: cwd, id },
  } = await json<{ workspace: { path: string; id: string } }>(
    await server.request("POST", "/api/workspaces", {
      projectId,
      name: "work",
      isolation: "new",
      base: "main",
    }),
    201,
  );
  writeFileSync(join(cwd, "ignored.txt"), "excluded");
  const { agent } = await json<{ agent: { id: string } }>(
    await server.request("POST", "/api/agents", { workspaceId: id }),
    201,
  );
  const stage = `runtime = "${runtime}"
model = "${codex ? "codex/gpt-5.4" : "antigravity/gemini-helium"}"
effort = "${codex ? "high" : "low"}"
access = "isolated"
context7 = { libraryId = "/demo/library", query = "usage" }`;
  const pipeline = `${withReview(stage).replace('tier = "route"', stage)}
[[stage]]
name="gates"
gates=["check","test"]
fail_first="artifact"`;
  const dir = join(home, codex ? "codex-stage" : "antigravity-review", "isolated");
  mkdirSync(join(dir, "skills/project-wiki"), { recursive: true });
  copyFileSync(
    new URL("../../../pi-skills/project-wiki/SKILL.md", import.meta.url),
    join(dir, "skills/project-wiki/SKILL.md"),
  );
  const config = join(dir, codex ? "config.toml" : "mcp_config.json");
  writeFileSync(
    config,
    codex
      ? '[mcp_servers.context7]\nurl="https://mcp.context7.com/mcp"'
      : JSON.stringify({ mcpServers: { context7: { serverUrl: "https://mcp.context7.com/mcp" } } }),
  );
  const original = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (url !== "https://mcp.context7.com/mcp") return original(url, init);
    const { id, params } = JSON.parse(String(init?.body));
    if (!id) return new Response(null, { status: 202 });
    if (id === 2)
      expect(params).toEqual({
        name: "query-docs",
        arguments: { libraryId: "/demo/library", query: "usage" },
      });
    return Response.json({
      jsonrpc: "2.0",
      id,
      result:
        id === 1
          ? { protocolVersion: "2025-06-18", capabilities: { tools: {} } }
          : { content: [{ type: "text", text: "offline reference" }] },
    });
  });
  userPipeline(home, "p", pipeline);
  const begin = async (previousRunId?: string) => {
    const { run } = await json<{ run: PipelineRun }>(
      await server.request("POST", `/api/pipelines/workspaces/${id}/runs`, {
        pipeline: "p",
        brief: "Fix result",
        bugFix: true,
        previousRunId,
      }),
      201,
    );
    const state = () => getRun(server, run.id);
    const wait = async () => {
      await until(async () => {
        const value = await state();
        return !!value.blocked || value.state !== "running" || !!value.turns[0]?.question;
      }, 20000);
      return state();
    };
    return { wait, run };
  };
  return {
    server,
    id,
    home,
    config,
    pipeline,
    begin,
    sync,
    agent,
    git: (...args: string[]) => git(cwd, ...args),
  };
}
const supported = () =>
  spawnSync("/usr/bin/systemd-run", [
    "--user",
    "--scope",
    "--quiet",
    "/usr/bin/bwrap",
    "--unshare-all",
    "--unshare-user",
    "--disable-userns",
    "--ro-bind",
    "/usr",
    "/usr",
    "--symlink",
    "usr/lib",
    "/lib",
    "--symlink",
    "usr/lib",
    "/lib64",
    "--",
    "/usr/bin/true",
  ]).status === 0;

for (const runtime of ["antigravity", "codex"]) {
  it(`isolates ${runtime} coding, questions, proofs, corrections and exact review`, {
    timeout: 60000,
  }, async (context) => {
    if (!supported()) return context.skip("Needs user scopes and bubblewrap");
    const { server, id, begin, sync, agent, git, home, pipeline } = await prepare(runtime);
    const first = await begin();
    const pending = await first.wait();
    expect(pending.blocked).toBeUndefined();
    const questionId = pending.turns[0]?.question?.id;
    expect(questionId).toBeTruthy();
    await json(
      await asAgent(server, agent.id, id)("POST", "stage-answers", { questionId, answer: "fixed" }),
    );
    const pass = await first.wait();
    expect(pass.blocked).toBeUndefined();
    expect(pass.state).toBe("changes_requested");
    expect(pass.tests[0]?.proof).toBeTruthy();
    expect(git("diff", "--name-status", "main", "HEAD")).toBe(
      "M\ta.txt\nD\tobsolete.txt\nA\ttest.mjs",
    );
    userPipeline(home, "p", pipeline.replace('query = "usage"', 'query = "different"'));
    expect(
      (
        await server.request("POST", `/api/pipelines/workspaces/${id}/runs`, {
          pipeline: "p",
          brief: "Correction",
          previousRunId: pass.id,
        })
      ).status,
    ).toBe(422);
    userPipeline(home, "p", pipeline);
    const marker = join(sync, "readonly");
    writeFileSync(marker, "");
    const correction = await begin(pass.id);
    const denied = await correction.wait();
    expect(denied.blocked).toMatch(/refused|denied/);
    expect(denied.turns.at(-1)?.report).toBeUndefined();
    const head = git("rev-parse", "HEAD");
    expect(git("status", "--porcelain")).toBe("");
    unlinkSync(marker);
    await json(await server.request("POST", `/api/pipelines/runs/${denied.id}/fresh`));
    await until(async () => (await getRun(server, denied.id)).state !== "running", 20000);
    const done = await getRun(server, denied.id);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(done.blocked).toBeUndefined();
    expect(done.state).toBe("passed");
    expect(done.previousRunId).toBe(pass.id);
    expect(readFileSync(join(sync, "reviewed"), "utf8")).toBe(git("rev-parse", "HEAD"));
    expect(done.gateRuns[0]?.state).toBe("passed");
    expect(git("status", "--porcelain")).toBe("");
  });
  it(`denies unapproved ${runtime} resources, commands and writes and cannot replay interrupted work`, {
    timeout: 60000,
  }, async (context) => {
    const { server, id, home, config, pipeline, begin, sync, git } = await prepare(runtime);
    userPipeline(home, "p", pipeline.replace('access = "isolated"', "unity_mcp = true"));
    expect(await (await startBugFix(server, id)).text()).toContain("Unity MCP");
    userPipeline(home, "p", pipeline);
    const content = readFileSync(config, "utf8");
    writeFileSync(config, content.replace("mcp.context7.com", "other.invalid"));
    expect(await (await startBugFix(server, id)).text()).toContain("Context7");
    writeFileSync(config, content);
    if (!supported()) return context.skip("Needs user scopes and bubblewrap");
    git("config", "core.hooksPath", "hooks");
    expect(await (await startBugFix(server, id)).text()).toContain("standard local Git settings");
    git("config", "--unset", "core.hooksPath");
    for (const marker of ["command", "escape", "cancel", "interrupt"]) {
      const path = join(sync, marker);
      writeFileSync(path, "");
      const active = await begin();
      const pass = await active.wait();
      if (marker !== "interrupt") {
        if (marker === "cancel") expect(pass.turns[0]?.question).toBeDefined();
        else expect(pass.blocked).toMatch(/refused|denied/);
        await json(await server.request("POST", `/api/pipelines/runs/${pass.id}/cancel`));
        unlinkSync(path);
      } else {
        expect(pass.turns[0]?.question).toBeDefined();
        const first = servers.pop();
        first?.server.services.jobs.stop();
        await first?.agents.manager().stopAll();
        first?.server.close();
        const restarted = await start({ home, firstId: 1000 });
        await until(async () => !!(await getRun(restarted, pass.id)).blocked);
        expect(
          (await restarted.request("POST", `/api/pipelines/runs/${pass.id}/retry`)).status,
        ).toBe(409);
      }
      expect(git("status", "--porcelain")).toBe("");
      expect(git("rev-parse", "HEAD")).toBe(git("rev-parse", "main"));
    }
  });
}
