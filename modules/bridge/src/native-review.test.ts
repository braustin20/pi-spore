import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PipelineRun } from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  config,
  DONE,
  getRun,
  REGRESSION,
  ran,
  scratch,
  scriptEnv,
  servers,
  setUp,
  start,
  startBugFix,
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
    env: scriptEnv({ worker: [scenario === "proof" ? REGRESSION : DONE] }),
    ...(!["absent", "sandbox"].includes(scenario) && {
      reviewCommand: { command: process.execPath, args: [fixture, scenario, sync] },
    }),
  });
  const { projectId } = await workspace(server, "project", {
    git: true,
    config: scenario === "fresh" ? config({ check: "pass", test: "pass" }) : "",
  });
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
  if (scenario === "sandbox") {
    const dir = join(server.paths.root, "antigravity-review");
    mkdirSync(join(dir, "home"), { recursive: true });
    writeFileSync(
      join(dir, "home", "auth.json"),
      JSON.stringify({ host: scratch, checkout: folder }),
    );
    writeFileSync(join(dir, "agy"), `#!/bin/node\n${readFileSync(fixture, "utf8")}`, {
      mode: 0o700,
    });
  }
  writeFileSync(
    join(folder, "AGENTS.md"),
    `Review the boundary\nRequired reading: ${scenario === "missing" ? "docs/missing.md" : "none"}`,
  );
  if (scenario === "undeclared")
    writeFileSync(join(folder, "AGENTS.md"), "Review the boundary. See the design notes first.");
  if (scenario === "symlink") symlinkSync("a.txt", join(folder, "CLAUDE.md"));
  if (scenario === "context") {
    mkdirSync(join(folder, "lib", "nested"), { recursive: true });
    mkdirSync(join(folder, "docs"));
    mkdirSync(join(folder, "elsewhere"));
    writeFileSync(join(folder, "CLAUDE.md"), "Also check the tests\nRequired reading: none");
    writeFileSync(join(folder, "lib", "AGENTS.md"), "Check types\nRequired reading: docs/types.md");
    writeFileSync(
      join(folder, "lib", "nested", "AGENTS.md"),
      "Check units\nRequired reading: none",
    );
    writeFileSync(join(folder, "docs", "types.md"), "Do not cast");
    writeFileSync(join(folder, "elsewhere", "AGENTS.md"), "Not applicable");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "instructions");
    git("branch", "-f", "main", "HEAD");
    writeFileSync(join(folder, "lib", "nested", "change.ts"), "bad change\n");
  } else writeFileSync(join(folder, "a.txt"), "bad change\n");
  if (scenario === "binary") writeFileSync(join(folder, "extra.bin"), Buffer.from([0, 1]));
  if (scenario === "large")
    for (const name of ["first", "second"]) writeFileSync(join(folder, name), "a".repeat(270000));
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "test");
  userPipeline(
    server.paths.root,
    "p",
    withReview('runtime = "antigravity"', 'model = "antigravity/gemini-helium"', 'effort = "low"') +
      (scenario === "fresh"
        ? '\n[[stage]]\nname = "gates"\ngates = ["check", "test"]\nwith_previous = true\nfail_first = "artifact"\n'
        : ""),
  );
  if (scenario === "fresh") {
    const refused = await json(await startBugFix(server, workspaceId), 422);
    expect(JSON.stringify(refused)).toContain("native_proof_unsupported");
  }
  const { run } = await json<{ run: PipelineRun }>(await startRun(server, workspaceId), 201);
  const state = () => getRun(server, run.id);
  const receipt = join(sync, "receipt");
  await until(async () => {
    const run = await state();
    return existsSync(receipt) || !!run.blocked || run.state !== "running";
  });
  return {
    state,
    sync,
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

it("keeps the native verdict inert when cancelled during the report response", async () => {
  const received = Promise.withResolvers<Response>();
  const resume = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  const request = globalThis.fetch;
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const response = await request(input, init);
    if (String(input).endsWith("/api/bridge/reports")) {
      const buffered = new Response(await response.text(), { status: response.status });
      received.resolve(buffered);
      await resume.promise;
      delivered.resolve();
      return buffered;
    }
    return response;
  });
  try {
    const { server, state, release } = await review("response");
    release();
    expect((await received.promise).ok).toBe(true);
    const held = await state();
    const cancellation = await server.request("POST", `/api/pipelines/runs/${held.id}/cancel`);
    resume.resolve();
    await delivered.promise;
    expect(held.turns[1]?.report).toBeUndefined();
    expect(cancellation.status).toBe(200);
    const cancelled = await state();
    expect(cancelled.state).toBe("stopped");
    expect(cancelled.turns[1]?.report).toBeUndefined();
  } finally {
    resume.resolve();
    fetchSpy.mockRestore();
  }
});

it("carries all applicable committed instructions and declared reading for a nested change", async () => {
  const { sync, state } = await review("context");
  expect((await state()).blocked).toBeUndefined();
  expect(JSON.parse(readFileSync(join(sync, "context"), "utf8"))).toEqual({
    "AGENTS.md": "Review the boundary\nRequired reading: none",
    "CLAUDE.md": "Also check the tests\nRequired reading: none",
    "lib/AGENTS.md": "Check types\nRequired reading: docs/types.md",
    "lib/nested/AGENTS.md": "Check units\nRequired reading: none",
    "docs/types.md": "Do not cast",
  });
});

it("gives the native reviewer the same report-only rules in MCP and the prompt", async () => {
  const { sync, state } = await review("policy");
  expect((await state()).blocked).toBeUndefined();
  expect(JSON.parse(readFileSync(join(sync, "policy"), "utf8"))).toEqual({
    piOnly: false,
    inline: true,
    consistent: true,
  });
});

it.each([
  ["after tool completion", "relay-crash"],
  ["during session close", "close-relay-crash"],
])("blocks a relay-only crash %s even if the CLI finishes normally", async (_, scenario) => {
  const { state, release } = await review(scenario);
  const pending = await state();
  expect(pending.blocked).toBeUndefined();
  expect(pending.turns[1]?.report).toBeUndefined();
  release();
  await until(async () => {
    const run = await state();
    return !!run.blocked || run.state !== "running";
  });
  const run = await state();
  expect({ state: run.state, report: run.turns[1]?.report }).toEqual({
    state: "running",
    report: undefined,
  });
  expect(run.blocked).toContain("relay disconnected");
});

it("rejects an ambiguous native close result even after a valid report and end turn", async () => {
  const { state, release } = await review("bad-close");
  release();
  await until(async () => {
    const run = await state();
    return !!run.blocked || run.state !== "running";
  });
  const run = await state();
  expect(run.turns[1]?.report).toBeUndefined();
  expect(run.blocked).toContain("session/close");
});

it.runIf(
  process.platform === "linux" &&
    ["x64", "arm64"].includes(process.arch) &&
    existsSync("/usr/bin/bwrap") &&
    existsSync("/usr/bin/readelf"),
)(
  "runs the authenticated relay in the production read-only namespace and disposable login overlay",
  async (context) => {
    const probe = spawnSync("/usr/bin/bwrap", [
      "--unshare-all",
      "--overlay-src",
      scratch,
      "--tmp-overlay",
      "/home",
      "--ro-bind-try",
      "/lib",
      "/lib",
      "--ro-bind-try",
      "/lib64",
      "/lib64",
      "--ro-bind-try",
      "/usr/lib",
      "/usr/lib",
      "--ro-bind",
      "/usr/bin/true",
      "/true",
      "--",
      "/true",
    ]);
    if (probe.status !== 0)
      return context.skip("Bubblewrap user namespaces or temporary overlays unavailable");
    const { state, server } = await review("sandbox");
    const run = await state();
    expect(run.blocked).toBeUndefined();
    expect(run.state).toBe("passed");
    expect(run.turns[1]?.report?.summary).toBe("Checked the patch");
    expect(
      JSON.parse(readFileSync(join(server.paths.root, "antigravity-review/home/auth.json"), "utf8"))
        .host,
    ).toBe(scratch);
  },
);

it("refuses proof-dependent work and recovers with a fresh native reviewer and mandatory gates", async () => {
  const { server, state, receipt, release } = await review("fresh");
  const first = await state();
  expect(first.blocked).toContain("exited unexpectedly");
  await json(await server.request("POST", `/api/pipelines/runs/${first.id}/fresh`));
  await until(() => existsSync(receipt));
  release();
  await until(async () => (await state()).state !== "running");
  const passed = await state();
  expect(passed.state).toBe("passed");
  expect(passed.turns[1]?.error).toBeTruthy();
  expect(passed.turns[1]?.report).toBeUndefined();
  expect(passed.turns[2]?.agentId).not.toBe(first.turns[1]?.agentId);
  expect(passed.turns[2]?.report?.verdict).toBe("approve");
  expect(ran()).toEqual(["check", "test"]);
});

it.each([
  ["missing", "Missing committed required reading"],
  ["undeclared", "needs explicit Required reading"],
  ["symlink", "regular committed instruction"],
  ["proof", "cannot inspect regression proof"],
  ["binary", "without omissions"],
  ["large", "exceeds 512 KiB"],
])(
  "blocks an incomplete or oversized native packet before launch: %s",
  async (scenario, reason) => {
    const { state } = await review(scenario);
    const run = await state();
    expect(run.blocked).toContain(reason);
    expect(run.turns).toHaveLength(1);
  },
);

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
  ["wrong-nonce", "broker authentication failed"],
  ["always-only", "permission denied"],
  ["read-permission", "permission denied"],
  ["mode", "confirm mode=default"],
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
