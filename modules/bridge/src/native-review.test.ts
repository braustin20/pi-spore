import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
  const worker = scenario.startsWith("worker-");
  const codex = scenario.includes("codex");
  const sync = join(scratch, scenario);
  mkdirSync(sync);
  const modes: Record<string, string> = {
    "worker-red": "pass",
    "worker-fail": "fail",
    "worker-interrupt": "hang-first",
  };
  const server = await start({
    home: join(scratch, "home"),
    env: scriptEnv(
      worker
        ? { reviewer: [{ summary: "Pi checked the patch", verdict: "approve" }] }
        : { worker: [scenario === "proof" ? REGRESSION : DONE] },
    ),
    ...(codex &&
      scenario !== "codex-absent" &&
      !scenario.startsWith("codex-auth-") && {
        codexCommand: {
          command: process.execPath,
          args: [
            fileURLToPath(new URL("../../agents/test-fixtures/fake-codex.mjs", import.meta.url)),
            scenario,
            sync,
          ],
        },
      }),
    ...(!codex &&
      !["absent", "sandbox"].includes(scenario) && {
        reviewCommand: { command: process.execPath, args: [fixture, scenario, sync] },
      }),
  });
  const { projectId } = await workspace(server, "project", {
    git: true,
    config:
      worker || scenario === "fresh"
        ? config({
            check: "pass",
            test: modes[scenario] ?? "pass",
            ...(scenario === "worker-red" && { lint: "fail" }),
          })
        : "",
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
  if (scenario.startsWith("codex-auth-")) {
    const dir = join(server.paths.root, "codex-stage");
    mkdirSync(join(dir, "login"), { recursive: true });
    writeFileSync(join(dir, "codex"), "", { mode: 0o700 });
    const path = join(dir, "login", "auth.json");
    if (scenario === "codex-auth-link") symlinkSync("../codex", path);
    else {
      writeFileSync(path, "{}");
      chmodSync(path, Number.parseInt(scenario.slice(-4), 8));
    }
  }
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
  if (worker) {
    git("config", "user.name", "t");
    git("config", "user.email", "t@t");
  }
  const native = codex
    ? 'runtime = "codex"\nmodel = "codex/gpt-5.4"\neffort = "high"'
    : 'runtime = "antigravity"\nmodel = "antigravity/gemini-helium"\neffort = "low"';
  const pipeline = worker
    ? withReview(["worker-native", "worker-codex-revise"].includes(scenario) ? native : "").replace(
        'tier = "route"',
        `${native}\nfile = "a.txt"`,
      )
    : withReview(native);
  userPipeline(
    server.paths.root,
    "p",
    pipeline +
      (worker || scenario === "fresh"
        ? `\n[[stage]]\nname = "gates"\ngates = ["check", "test"${scenario === "worker-red" ? ', "lint"' : ""}]\nwith_previous = true\nfail_first = "artifact"\n`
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

it.each(["pi", "native", "red", "codex-pi"])(
  "commits a scoped native proposal before independent review and gates: %s",
  { timeout: 30000 },
  async (scenario) => {
    const { state, folder, sync, git, release } = await review(`worker-${scenario}`);
    const before = await state();
    expect(before.blocked).toBeUndefined();
    expect(before.turns[0]?.model).toBe(
      scenario === "codex-pi" ? "codex/gpt-5.4" : "antigravity/gemini-helium",
    );
    expect(before.turns[0]?.report).toBeUndefined();
    expect(git("status", "--porcelain")).toBe("");
    const head = git("rev-parse", "HEAD");
    expect(ran()).toEqual([]);
    release();
    await until(async () => {
      const run = await state();
      return !!run.blocked || run.state !== "running";
    });
    const run = await state();
    expect(run.blocked).toBeUndefined();
    expect(run.state).toBe(scenario === "red" ? "failed" : "passed");
    expect(run.turns.map((t) => t.report?.summary)).toEqual([
      "Replaced the line",
      scenario === "native" ? "Checked the patch" : "Pi checked the patch",
    ]);
    expect(run.headId).toBe(git("rev-parse", "HEAD"));
    expect(git("rev-parse", "HEAD^")).toBe(head);
    expect(git("diff", "--name-only", head, "HEAD")).toBe("a.txt");
    expect(git("status", "--porcelain")).toBe("");
    expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("fixed change\n");
    if (scenario === "native")
      expect(readFileSync(join(sync, "reviewed"), "utf8")).toBe(git("rev-parse", "HEAD"));
    expect(ran()).toEqual(scenario === "red" ? ["check", "test", "lint"] : ["check", "test"]);
    expect(run.gateRuns[0]?.attempts?.slice(0, 2)).toMatchObject([
      { action: "check", reused: { startedAt: expect.any(Number) } },
      { action: "test", reused: { endedAt: expect.any(Number) } },
    ]);
  },
);

it.each(["path", "verdict", "crash", "stale", "link", "fail", "cancel"])(
  "does not commit or replay a rejected native worker: %s",
  { timeout: 30000 },
  async (scenario) => {
    const { state, server, git, folder, release } = await review(`worker-${scenario}`);
    const before = await state();
    const head = git("rev-parse", "HEAD");
    if (scenario === "cancel")
      await json(await server.request("POST", `/api/pipelines/runs/${before.id}/cancel`));
    else {
      if (scenario === "stale") git("commit", "--allow-empty", "-qm", "moved");
      if (scenario === "link") {
        git("mv", "a.txt", "b.txt");
        symlinkSync("b.txt", join(folder, "a.txt"));
      }
      release();
      await until(async () => !!(await state()).blocked);
      for (const action of ["retry", "fresh"])
        expect(
          (await server.request("POST", `/api/pipelines/runs/${before.id}/${action}`)).status,
        ).toBe(409);
    }
    const run = await state();
    if (["path", "verdict"].includes(scenario)) expect(run.blocked).toContain("permission denied");
    if (scenario === "crash") expect(run.blocked).toContain("exited unexpectedly");
    expect(run.turns).toHaveLength(1);
    expect(run.turns[0]?.report).toBeUndefined();
    expect(git("rev-parse", scenario === "stale" ? "HEAD^" : "HEAD")).toBe(head);
    expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe(
      scenario === "fail" ? "fixed change\n" : "bad change\n",
    );
    expect(ran()).toEqual(scenario === "fail" ? ["check", "test"] : []);
  },
);

function interceptGit(sync: string, intercept: string) {
  const real = process.env.PATH?.split(":")
    .map((dir) => join(dir, "git"))
    .find(existsSync);
  if (!real) throw new Error("Expected Git");
  writeFileSync(
    join(sync, "git"),
    `#!${process.execPath}
const args = process.argv.slice(2);
const fs = require('node:fs');
const marker = ${JSON.stringify(join(sync, "slow"))};
const run = () => process.execve(${JSON.stringify(real)}, ['git', ...args], process.env);
${intercept}
else run();
`,
    { mode: 0o700 },
  );
  vi.stubEnv("PATH", `${sync}:${process.env.PATH}`);
  return join(sync, "slow");
}

it("cancels a stalled Git ref update without reporting or advancing the branch", {
  timeout: 30000,
}, async () => {
  const { state, git, sync, release, server } = await review("worker-stalled");
  const initial = git("rev-parse", "HEAD");
  const marker = interceptGit(
    sync,
    `if (args.includes('update-ref')) {
    fs.writeFileSync(marker, String(process.pid));
    fs.watch(marker, run);
  }`,
  );
  try {
    release();
    await until(() => existsSync(marker) && readFileSync(marker, "utf8").length > 0, 20000);
    const pid = Number(readFileSync(marker, "utf8"));
    const running = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(running(), "The workbench must remain responsive during update-ref").toBe(true);
    const run = await state();
    await json(await server.request("POST", `/api/pipelines/runs/${run.id}/cancel`));
    await until(() => !running());
    expect((await state()).turns[0]?.report).toBeUndefined();
    expect(git("rev-parse", "HEAD")).toBe(initial);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("refuses a late native commit when Git consumes the settlement deadline", {
  timeout: 30000,
}, async () => {
  const { state, git, sync, release } = await review("worker-deadline");
  const initial = git("rev-parse", "HEAD");
  // The clock jumps inside commit-tree. Even if the timer callback is still queued, Git returns too late.
  const marker = interceptGit(
    sync,
    `if (args.includes('commit-tree')) { fs.writeFileSync(marker, 'expired'); run(); }`,
  );
  const now = performance.now.bind(performance);
  const time = vi
    .spyOn(performance, "now")
    .mockImplementation(() => now() + (existsSync(marker) ? 180001 : 0));
  try {
    release();
    await until(async () => {
      const pass = await state();
      return !!pass.blocked || !!pass.turns[0]?.report;
    }, 20000);
    expect(existsSync(marker)).toBe(true);
    const run = await state();
    expect({
      head: git("rev-parse", "HEAD") === initial ? "unchanged" : "advanced",
      report: run.turns[0]?.report?.summary,
    }).toEqual({ head: "unchanged", report: undefined });
    expect(run.blocked).toContain("timed out");
  } finally {
    time.mockRestore();
    vi.unstubAllEnvs();
  }
});

it("leaves applied work for inspection without replay when interrupted during pre-commit checks", {
  timeout: 30000,
}, async () => {
  const { state, folder, release, git } = await review("worker-interrupt");
  const run = await state();
  const head = git("rev-parse", "HEAD");
  release();
  await until(() => ran().includes("test"));
  const first = servers.pop();
  first?.server.services.jobs.stop();
  await first?.agents.manager().stopAll();
  first?.server.close();
  writeFileSync(join(folder, "a.txt"), "manual recovery\n");
  const second = await start({ home: join(scratch, "home"), firstId: 1000 });
  await until(async () => !!(await getRun(second, run.id)).blocked);
  const blocked = await getRun(second, run.id);
  expect(blocked.blocked).toContain("interrupted");
  expect(blocked.turns[0]?.report).toBeUndefined();
  expect((await second.request("POST", `/api/pipelines/runs/${run.id}/retry`)).status).toBe(409);
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("manual recovery\n");
  expect(ran()).toEqual(["check", "test"]);
});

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

it.each(["restart", "codex-restart"])(
  "does not replay an interrupted native review after %s",
  async (scenario) => {
    const { state } = await review(scenario);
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
  },
);

it.each(["stale", "cancel", "codex-stale", "codex-cancel"])(
  "discards the native receipt on %s",
  async (scenario) => {
    const { state, folder, release, server, sync } = await review(scenario);
    const pending = await state();
    expect(pending.blocked).toBeUndefined();
    if (scenario === "codex-cancel") {
      const snapshot = async () =>
        JSON.stringify(await server.events.snapshot(`agent:${pending.turns[1]?.agentId}`));
      await until(async () => (await snapshot()).includes("Reviewing ·"));
      expect(await snapshot()).not.toContain("private message");
    }
    if (scenario.endsWith("cancel")) {
      await json(await server.request("POST", `/api/pipelines/runs/${pending.id}/cancel`));
      if (scenario === "codex-cancel") await until(() => existsSync(join(sync, "interrupted")));
      expect((await state()).state).toBe("stopped");
    } else {
      writeFileSync(join(folder, "a.txt"), "unreviewed");
      release();
      await until(async () => !!(await state()).blocked);
    }
    expect((await state()).turns[1]?.report).toBeUndefined();
  },
);

it("discards a matching Codex completion past the stage deadline", async () => {
  const { state, release } = await review("codex-timeout");
  expect((await state()).blocked).toBeUndefined();
  const now = performance.now.bind(performance);
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + 180001);
  try {
    release();
    await until(async () => !!(await state()).blocked);
    expect((await state()).blocked).toContain("timed out");
    expect((await state()).turns[1]?.report).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
});

it("links a fresh Codex correction and reviews the exact new commit before passing gates", {
  timeout: 30000,
}, async () => {
  const { server, state, git, sync, release } = await review("worker-codex-revise");
  const pending = await state();
  expect(pending.blocked).toBeUndefined();
  expect(pending.turns[0]?.report).toBeUndefined();
  release();
  await until(async () => (await state()).state !== "running" || !!(await state()).blocked);
  const first = await state();
  expect(first.state, first.blocked).toBe("changes_requested");
  expect(first.turns[1]?.report?.findings?.[0]?.title).toBe("Try again");
  expect(readFileSync(join(sync, "reviewed"), "utf8")).toBe(git("rev-parse", "HEAD"));
  const { run } = await json<{ run: PipelineRun }>(
    await server.request("POST", `/api/pipelines/workspaces/${first.workspaceId}/runs`, {
      pipeline: "p",
      brief: "Apply the finding",
      previousRunId: first.id,
    }),
    201,
  );
  await until(async () => {
    const pass = await getRun(server, run.id);
    return pass.state !== "running" || !!pass.blocked;
  });
  const last = await getRun(server, run.id);
  expect(last.state, last.blocked).toBe("passed");
  expect(last.previousRunId).toBe(first.id);
  expect(last.headId).not.toBe(first.headId);
  expect(last.headId).toBe(git("rev-parse", "HEAD"));
  expect(readFileSync(join(sync, "reviewed"), "utf8")).toBe(last.headId);
  expect(new Set([...first.turns, ...last.turns].map((t) => t.agentId)).size).toBe(4);
  expect(ran()).toEqual(["check", "test", "check", "test"]);
});

it.each([
  ["codex-absent", "Install standalone"],
  ["codex-auth-link", "private CLI file login"],
  ["codex-auth-0400", "private CLI file login"],
  ["codex-auth-0700", "private CLI file login"],
  ["codex-version", "Unsupported Codex CLI"],
  ["codex-warning", "Unsupported Codex notification"],
  ["codex-login", "ChatGPT file login"],
  ["codex-effort", "does not support"],
  ["codex-unavailable", "Unavailable Codex model"],
  ["codex-ambiguous", "ambiguous"],
  ["codex-substitute", "did not confirm"],
  ["codex-reroute", "did not confirm"],
  ["codex-deny", "request denied"],
  ["codex-deny-file", "request denied"],
  ["codex-deny-permissions", "request denied"],
  ["codex-deny-unknown", "request denied"],
  ["codex-duplicate", "finished Codex turn"],
  ["codex-wrong", "did not complete"],
  ["codex-cross", "invalid report"],
  ["codex-late", "late Codex event"],
  ["codex-crash", "shut down cleanly"],
  ["worker-codex-path", "invalid or stale proposal"],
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
  const { state, server, sync, git } = await review(scenario);
  const run = await state();
  expect(run.blocked).toContain(reason);
  if (scenario.startsWith("codex-deny")) await until(() => existsSync(join(sync, "denied")));
  if (scenario === "worker-codex-path") {
    expect(run.turns[0]?.report).toBeUndefined();
    expect(git("status", "--porcelain")).toBe("");
    expect(ran()).toEqual([]);
  }
  expect(run.blocked).not.toContain("private message");
  expect(run.turns[1]?.report).toBeUndefined();
  expect((await server.request("POST", `/api/pipelines/runs/${run.id}/retry`)).status).toBe(409);
});
