import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { ActionsKey } from "@pi-spore/mod-actions/server";
import { createUnityModule } from "@pi-spore/mod-unity/server";
import type { ServerModule } from "@pi-spore/module-api";
import type { ActionRun, PipelineRun } from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  getRun,
  said,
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllEnvs();
  await tearDown();
});

const fakeActions: ServerModule = {
  id: "offline-actions",
  requires: ["actions"],
  core: false,
  setup(host) {
    const actions = host.use(ActionsKey);
    const runs = new Map<string, ActionRun>();
    vi.spyOn(actions, "checkIsolation").mockResolvedValue(undefined);
    vi.spyOn(actions, "start").mockImplementation(async (workspaceId, action, trigger, options) => {
      const files = options?.isolated;
      if (!files || !options.expectedHash || !["check", "test"].includes(action))
        throw new Error("Expected pinned isolated action");
      await options.checkGate?.();
      options.requireCurrent?.();
      const failed =
        action === "test" && !["fixed", "corrected"].includes(String(files.get("a.txt")));
      const id = host.newId();
      const now = host.now();
      const run: ActionRun = {
        id,
        workspaceId,
        action,
        trigger,
        status: failed ? "failed" : "succeeded",
        exitCode: failed ? 1 : 0,
        logPath: "fixture",
        createdAt: now,
        startedAt: now,
        endedAt: now,
      };
      runs.set(id, run);
      return run;
    });
    vi.spyOn(actions, "get").mockImplementation((id) => {
      const run = runs.get(id);
      if (!run) throw new Error("Missing action");
      return run;
    });
    vi.spyOn(actions, "wait").mockImplementation(async (id) => actions.get(id));
    vi.spyOn(actions, "readLog").mockImplementation(async (id) => {
      const run = actions.get(id);
      const text = run.exitCode ? "wrong result" : "ok";
      return { run, text, start: 0, end: text.length, size: text.length };
    });
  },
};

function fakeUnity(file: string) {
  writeFileSync(file, JSON.stringify({ instances: [], calls: [] }));
  const fake = (path: string) => ({
    command: process.execPath,
    args: [fileURLToPath(new URL(path, import.meta.url)), file],
  });
  return createUnityModule({
    unity: fake("../../unity/test-fixtures/fake-unity.mjs"),
    workerStop: {
      command: process.execPath,
      args: [...fake("../../unity/test-fixtures/fake-unity.mjs").args, "worker-stop"],
    },
    relay: fake("../test-fixtures/fake-unity-relay.mjs"),
    env: { DISPLAY: ":fixture" },
    sleep: async () => {
      throw new Error("Unexpected wait for Unity");
    },
    processes: async () => {
      const { instances, calls } = JSON.parse(readFileSync(file, "utf8"));
      const opened = calls.findLast((args: string[]) => args[0] === "open");
      return instances.map(({ projectPath, pid }: { projectPath: string; pid: number }) => ({
        pid,
        argv: ["Unity", "-projectPath", projectPath, opened?.[2]?.slice(7) ?? ""],
      }));
    },
  });
}

async function prepare(runtime: string, real = false, unity = false) {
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
  const launch = {
    home,
    extraModules: unity ? [fakeUnity(join(sync, "editor"))] : real ? [] : [fakeActions],
    ...(codex ? { codexCommand: command } : { reviewCommand: command }),
  };
  const server = await start(launch);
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
  if (unity) {
    mkdirSync(join(folder, "ProjectSettings"));
    writeFileSync(join(folder, "ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.1.1");
  }
  for (const [path, text] of Object.entries({
    "AGENTS.md": "Follow the index",
    ".gitignore": unity ? "ignored.txt\nTemp/\n" : "ignored.txt",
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
access = "isolated"`;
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
    if (url === "https://mcp.context7.com/mcp") throw new Error("Unexpected Context7 request");
    return original(url, init);
  });
  userPipeline(home, "p", pipeline);
  const begin = async (previousRunId?: string, full = false) => {
    const { run } = await json<{ run: PipelineRun }>(
      await server.request("POST", `/api/pipelines/workspaces/${id}/runs`, {
        pipeline: "p",
        brief: "Fix result",
        bugFix: !full,
        previousRunId,
      }),
      201,
    );
    const state = () => getRun(server, run.id);
    const wait = async () => {
      await until(
        async () => {
          const value = await state();
          return !!value.blocked || value.state !== "running" || !!value.turns[0]?.question;
        },
        full ? 1800000 : 20000,
      );
      return state();
    };
    return { wait, run };
  };
  return {
    server,
    id,
    home,
    launch,
    folder,
    projectId,
    cwd,
    skill: join(dir, "skills/project-wiki/SKILL.md"),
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

async function answer(fixture: Awaited<ReturnType<typeof prepare>>, beforeAnswer?: () => void) {
  const { begin, server, agent, id } = fixture;
  const first = await begin();
  const pending = await first.wait();
  expect(
    existsSync(join(fixture.sync, "skill")),
    "CLI received the mounted project-wiki skill",
  ).toBe(true);
  expect(pending.blocked).toBeUndefined();
  const questionId = pending.turns[0]?.question?.id;
  expect(questionId).toBeTruthy();
  beforeAnswer?.();
  await json(
    await asAgent(server, agent.id, id)("POST", "stage-answers", { questionId, answer: "fixed" }),
  );
  return first;
}

it("routes isolated Codex work without Pi and preserves the independent role pin through a question", {
  timeout: 30000,
}, async () => {
  const fixture = await prepare("codex");
  const { home, server, pipeline } = fixture;
  const manager = servers[0]?.agents.manager();
  if (!manager) throw new Error("Missing test agent manager");
  const catalog = vi.spyOn(manager, "availableModels").mockRejectedValue(new Error("No Pi"));
  const stage = /runtime = "codex"\nmodel = "codex\/gpt-5.4"\neffort = "high"/;
  userPipeline(
    home,
    "p",
    pipeline
      .replace(stage, 'runtimes = ["codex"]\ntier = "route"')
      .replace(stage, 'runtimes = ["codex"]'),
  );
  const entry = { runtime: "codex", model: "codex/gpt-5.4", thinking: "high" };
  const settings = join(home, "settings.json");
  writeFileSync(
    settings,
    JSON.stringify({
      router: {
        stageRoles: { reviewer: entry },
        ladders: [{ plan: "work", rungs: Array(3).fill(entry) }],
      },
    }),
  );
  const first = await answer(fixture, () => writeFileSync(settings, "{}"));
  const result = await first.wait();
  expect(result.state, result.blocked).toBe("changes_requested");
  expect(result.turns).toMatchObject([
    { role: "worker", routing: { runtime: "codex", rung: 3, thinking: "high" } },
    { role: "reviewer", routing: { runtime: "codex", model: entry.model } },
  ]);
  expect(result.turns[0]?.agentId).not.toBe(result.turns[1]?.agentId);
  expect(result.tests).toMatchObject([{ regression: true }]);
  expect(catalog).not.toHaveBeenCalled();
  expect((await server.request("POST", `/api/pipelines/runs/${first.run.id}/retry`)).status).toBe(
    409,
  );
});

it("rejects an agent-supplied Context7 query before any request", { timeout: 30000 }, async () => {
  const { home, sync, begin, pipeline } = await prepare("antigravity", true);
  userPipeline(
    home,
    "p",
    pipeline.replaceAll(
      'access = "isolated"',
      'context7 = { libraryId = "/demo/library", query = "usage" }',
    ),
  );
  writeFileSync(join(sync, "query-override"), "");
  const run = await (await begin()).wait();
  expect(run.blocked).toMatch(/refused|denied/);
  expect(globalThis.fetch).not.toHaveBeenCalledWith(
    "https://mcp.context7.com/mcp",
    expect.anything(),
  );
});

it("stops a workspace attempt when the effective Git committer changes", {
  timeout: 30000,
}, async () => {
  const fixture = await prepare("codex", true);
  const { home, pipeline, sync, git } = fixture;
  userPipeline(home, "p", pipeline.replaceAll('access = "isolated"', ""));
  writeFileSync(join(sync, "workspace"), "");
  vi.stubEnv("HOME", home);
  git("config", "--unset", "user.name");
  git("config", "--unset", "user.email");
  const config = (name: string) =>
    writeFileSync(
      join(home, ".gitconfig"),
      `[user]\nname = Fixture\nemail = test@example.invalid\n[committer]\nname = ${name}\n`,
    );
  config("First");
  const head = git("rev-parse", "HEAD");
  const first = await answer(fixture, () => config("Second"));
  const stopped = await first.wait();
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(stopped.blocked).toBeTruthy();
});

it("preserves the previous workspace edit when the replacement write fails", {
  timeout: 30000,
}, async () => {
  const fixture = await prepare("codex", true);
  const { home, pipeline, sync, git, cwd } = fixture;
  userPipeline(home, "p", pipeline.replaceAll('access = "isolated"', ""));
  writeFileSync(join(sync, "workspace"), "");
  writeFileSync(join(sync, "pending-edit"), "");
  const head = git("rev-parse", "HEAD");
  let failed = false;
  const write = fs.writeFileSync;
  const first = await answer(fixture, () => {
    vi.spyOn(fs, "writeFileSync").mockImplementation((path, data, options) => {
      if (data === "fixed") {
        failed = true;
        throw Object.assign(new Error("Disk full"), { code: "ENOSPC" });
      }
      write(path, data, options);
    });
    syncBuiltinESMExports();
  });
  const stopped = await first.wait();
  expect(failed).toBe(true);
  expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("pending");
  expect(stopped.blocked).toBeTruthy();
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(git("ls-files", "--others", "--exclude-standard")).toBe("test.mjs");
});

it("identifies a dirty workspace without claiming it runs in isolation", async () => {
  const { home, pipeline, server, id, cwd } = await prepare("codex", true);
  userPipeline(home, "p", pipeline.replaceAll('access = "isolated"', ""));
  writeFileSync(join(cwd, "a.txt"), "dirty");
  const denied = await startBugFix(server, id);
  expect(denied.status).toBe(422);
  expect(await denied.text()).not.toMatch(/isolated/i);
});

it("stops before committing if a workspace check changes a pending edit", {
  timeout: 30000,
}, async () => {
  const fixture = await prepare("codex", true);
  const { home, pipeline, sync, git, cwd, folder } = fixture;
  userPipeline(home, "p", pipeline.replaceAll('access = "isolated"', ""));
  writeFileSync(join(sync, "workspace"), "");
  writeFileSync(
    join(folder, ".pi-spore/config.toml"),
    `[actions.check]
run=["node","-e","require('node:fs').writeFileSync('a.txt','other edit')"]
[actions.test]
run=["node","test.mjs"]`,
  );
  const head = git("rev-parse", "HEAD");
  const first = await answer(fixture);
  const stopped = await first.wait();
  expect(stopped.blocked).toBeTruthy();
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("other edit");
  expect(existsSync(join(sync, "reviewed"))).toBe(false);
});

it("runs proposed tests and final checks in real offline read-only sandboxes", {
  timeout: 60000,
}, async (context) => {
  if (!supported()) return context.skip("Needs user scopes and bubblewrap");
  const first = await answer(await prepare("codex", true));
  expect(await first.wait()).toMatchObject({
    state: "changes_requested",
    tests: [{ regression: true }],
  });
});

it("revokes an in-flight question answer when a copy rule protects a snapshot source", {
  timeout: 30000,
}, async () => {
  const { begin, server, agent, id, folder, sync } = await prepare("antigravity");
  const first = await begin();
  const questionId = (await first.wait()).turns[0]?.question?.id;
  expect(questionId).toBeTruthy();
  writeFileSync(join(folder, ".pi-spore/config.local.toml"), '[worktree]\ncopy = ["a.txt"]');
  await json(
    await asAgent(server, agent.id, id)("POST", "stage-answers", { questionId, answer: "fixed" }),
  );
  const stopped = await first.wait();
  expect(existsSync(join(sync, "answered"))).toBe(false);
  expect(stopped.blocked).toBeTruthy();
});

it("rejects a final reviewer verdict after snapshot Git settings change", {
  timeout: 30000,
}, async () => {
  const fixture = await prepare("codex");
  const { git, sync } = fixture;
  const hold = join(sync, "hold-verdict");
  writeFileSync(hold, "");
  const first = await answer(fixture);
  await until(() => existsSync(join(sync, "ready")), 20000);
  git("config", "core.hooksPath", "hooks");
  unlinkSync(hold);
  const stopped = await first.wait();
  expect(stopped.turns.at(-1)?.report).toBeUndefined();
  expect(stopped.blocked).toBeTruthy();
});

it.each(["codex", "antigravity", "replacement", "existing", "cancelled", "replaced at close"])(
  "scopes the complete Unity relay and editor lifetime: %s",
  { timeout: 45000 },
  async (scenario) => {
    const fixture = await prepare(scenario === "antigravity" ? scenario : "codex", true, true);
    const { home, sync, pipeline, cwd, begin, git } = fixture;
    const file = join(sync, "editor");
    writeFileSync(join(sync, "workspace"), "");
    userPipeline(
      home,
      "p",
      pipeline
        .replace('access = "isolated"', "unity_mcp = true")
        .replace('access = "isolated"', ""),
    );
    if (scenario === "antigravity") writeFileSync(join(sync, "close-editor"), "");
    if (scenario === "existing") {
      const user = { projectPath: fixture.folder, pid: 9001, state: "ready" };
      writeFileSync(file, JSON.stringify({ instances: [user], calls: [] }));
      const run = await (await begin()).wait();
      expect(run.blocked).toMatch(/refused|denied/);
      const state = JSON.parse(readFileSync(file, "utf8"));
      expect(state.instances).toEqual([user]);
      expect(state.calls.map((args: string[]) => args[0])).toEqual(["status"]);
      expect(existsSync(`${file}.calls`)).toBe(false);
      return;
    }
    if (scenario === "replaced at close") {
      writeFileSync(join(sync, "close-editor"), "");
      writeFileSync(file, JSON.stringify({ instances: [], calls: [], replaceOnClose: true }));
      const run = await (await begin()).wait();
      const state = JSON.parse(readFileSync(file, "utf8"));
      expect(state.instances).toMatchObject([{ projectPath: cwd, pid: 9002 }]);
      expect(run.blocked).toMatch(/refused|denied/);
      expect(state.calls.some((args: string[]) => args[0] === "close")).toBe(false);
      return;
    }
    if (scenario === "cancelled") {
      const run = await (await begin()).wait();
      expect(run.turns[0]?.question).toBeDefined();
      await json(await fixture.server.request("POST", `/api/pipelines/runs/${run.id}/cancel`));
      await until(
        () =>
          !existsSync(join(cwd, "Temp/UnityLockfile")) &&
          JSON.parse(readFileSync(file, "utf8")).instances.length === 0,
      );
    } else if (scenario === "replacement") {
      writeFileSync(`${file}.replace`, "");
      const run = await (await begin()).wait();
      expect(run.blocked).toMatch(/refused|denied/);
      expect(git("status", "--porcelain")).toBe("");
    } else {
      const run = await (await answer(fixture)).wait();
      expect(run.state, run.blocked ?? run.message).toBe("changes_requested");
    }
    const { instances, calls } = JSON.parse(readFileSync(file, "utf8"));
    expect(readFileSync(`${file}.calls`, "utf8")).toBe("called\n");
    expect(calls.filter((args: string[]) => args[0] === "open")).toMatchObject([
      [
        "open",
        cwd,
        expect.stringMatching(/^--args=-sporeWorker-/),
        "--no-banner",
        "--non-interactive",
      ],
    ]);
    expect(calls.some((args: string[]) => args[0] === "close")).toBe(false);
    expect(calls.filter((args: string[]) => args[0] === "worker-stop")).toHaveLength(
      scenario === "replacement" ? 0 : 1,
    );
    expect(instances).toHaveLength(scenario === "replacement" ? 1 : 0);
  },
);

it.each(["Scripts", "text asset"])(
  "limits Unity asset changes to existing C# source: %s",
  {
    timeout: 30000,
  },
  async (scenario) => {
    const fixture = await prepare("codex", true);
    const { home, cwd, sync, git, pipeline, server, id } = fixture;
    userPipeline(home, "p", pipeline.replaceAll('access = "isolated"', ""));
    writeFileSync(join(sync, "workspace"), "");
    for (const dir of ["Assets/Scripts", "Temp", "ProjectSettings"])
      mkdirSync(join(cwd, dir), { recursive: true });
    writeFileSync(join(cwd, "ProjectSettings/ProjectVersion.txt"), "editor version");
    writeFileSync(join(cwd, "Assets/Scripts/Result.cs"), "class Result {}");
    writeFileSync(join(cwd, "Assets/Scripts/Result.cs.meta"), "guid: fixture");
    writeFileSync(join(cwd, "Assets/Notes.txt"), "unchanged");
    writeFileSync(join(cwd, "Assets/Texture.png"), Buffer.alloc(5 * 1024 * 1024));
    writeFileSync(join(cwd, ".gitignore"), "ignored.txt\nTemp/\n");
    git("add", ".");
    git("commit", "-qm", "Unity source");
    git("branch", "-f", "main", "HEAD");
    if (scenario === "text asset") {
      writeFileSync(join(sync, "text-asset"), "");
      const run = await (await fixture.begin()).wait();
      expect(readFileSync(join(cwd, "Assets/Notes.txt"), "utf8")).toBe("unchanged");
      expect(run.blocked).toMatch(/refused|denied/);
      return;
    }
    const first = await answer(fixture);
    const result = await first.wait();
    expect(result.state, result.blocked ?? result.message).toBe("changes_requested");
    expect(git("show", "HEAD:Assets/Scripts/Result.cs")).toBe(
      "class Result { public const int Value = 1; }",
    );
    expect(git("diff", "--name-only", "main", "--", "Assets")).toBe("Assets/Scripts/Result.cs");
    const lock = join(cwd, "Temp/UnityLockfile");
    writeFileSync(lock, "");
    expect(await (await startBugFix(server, id)).text()).toContain("Unity lock");
    expect(existsSync(lock)).toBe(true);
  },
);

it("reviews an existing Unity revision with isolated gates but no editor or local author", {
  timeout: 30000,
}, async () => {
  const { server, id, agent, sync, cwd, git } = await prepare("antigravity");
  writeFileSync(join(scratch, "gh.json"), JSON.stringify({ prs: [] }));
  const origin = join(scratch, "origin.git");
  git("clone", "--bare", "-q", ".", origin);
  git("remote", "add", "origin", origin);
  mkdirSync(join(cwd, "ProjectSettings"));
  writeFileSync(join(cwd, "ProjectSettings/ProjectVersion.txt"), "editor version");
  writeFileSync(join(cwd, "a.txt"), "fixed");
  writeFileSync(join(cwd, "test.mjs"), "");
  git("add", ".");
  git("commit", "-qm", "change");
  git("config", "--unset", "user.email");
  git("config", "--unset", "user.name");
  const head = git("rev-parse", "HEAD");
  expect(await (await startBugFix(server, id)).text()).toContain("Unity editors");
  writeFileSync(join(sync, "review-only"), "");
  const call = asAgent(server, agent.id, id);
  await json(
    await call("POST", "artifacts", {
      scope: "workspace",
      path: "brief.md",
      content: "Review change",
    }),
  );
  const { approval } = await json<{ approval: { id: string } }>(
    await call("POST", "workspace/pr", { title: "Change", body: "Check this" }),
    201,
  );
  await json(await server.request("POST", `/api/attention/approvals/${approval.id}/decline`, {}));
  await until(() => said(server, agent.id).some((m) => m.startsWith("assistant:")));
  server.advance(1);
  const { run } = await json<{ run: PipelineRun }>(
    await call("POST", "pipelines", { pipeline: "p", brief: "brief.md", review: { tests: [] } }),
    201,
  );
  await until(async () => {
    const value = await getRun(server, run.id);
    return !!value.blocked || value.state !== "running";
  }, 20000);
  const done = await getRun(server, run.id);
  expect(done.blocked ?? done.message ?? done.state).toBe("passed");
  expect(done.turns.map((t) => t.role)).toEqual(["reviewer"]);
  expect(done.gateRuns[0]?.state).toBe("passed");
  expect(git("rev-parse", "HEAD")).toBe(head);
});

it("rejects isolated Node actions without a script or with options disguised as paths", async () => {
  const { server, id, folder, sync } = await prepare("codex", true);
  for (const args of [["--check"], ["--test"], ["--check/src.mjs"], ["--check", "-r/src.mjs"]]) {
    const run = JSON.stringify(["node", ...args]);
    writeFileSync(
      join(folder, ".pi-spore/config.toml"),
      `[actions.check]\nrun=${run}\n[actions.test]\nrun=["node","test.mjs"]`,
    );
    const response = await startBugFix(server, id);
    expect(response.status, run).toBe(422);
    expect(await response.text()).toContain("Isolated check requires a project argv action");
  }
  expect(existsSync(join(sync, "launches"))).toBe(false);
});

it("refuses unprovisioned npm, changed approved fixtures, stale locks and linked profiles before launch", async () => {
  const { server, id, folder, home, projectId, cwd, git, sync } = await prepare("codex", true);
  const config = '[actions.check]\nrun=["npm","run","check"]\n[actions.test]\nrun=["npm","test"]';
  writeFileSync(join(folder, ".pi-spore/config.toml"), config);
  writeFileSync(join(cwd, ".pi-spore/config.toml"), config);
  const manifests = [
    [".nvmrc", "26\n"],
    ["package-lock.json", "{}"],
    ["package.json", "{}"],
  ] as const;
  for (const [name, text] of manifests) writeFileSync(join(cwd, name), text);
  const commit = () => {
    git("add", ".");
    git("commit", "-qm", "test");
  };
  const denial = async () => {
    const response = await startBugFix(server, id);
    expect(response.status).toBe(422);
    return response.text();
  };
  commit();
  git("branch", "-f", "main", "HEAD");
  expect(await denial()).toContain("Provision");
  const dir = join(home, "isolated-npm", projectId);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "profile.json");
  writeFileSync(join(dir, "inputs.tar"), "");
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const fixture = "export const token = getValue();";
  writeFileSync(
    file,
    JSON.stringify({
      archive: hash(""),
      tools: hash(""),
      build: false,
      inputs: hash(JSON.stringify(manifests)),
      publicFiles: { "token.ts": hash(fixture) },
    }),
  );
  writeFileSync(join(cwd, "token.ts"), `${fixture}\n`);
  commit();
  expect(await denial()).toContain("Reapprove");
  writeFileSync(join(cwd, "token.ts"), fixture);
  writeFileSync(join(cwd, "package-lock.json"), "{}\n");
  commit();
  expect(await denial()).toContain("lock or manifests");
  unlinkSync(file);
  symlinkSync(join(cwd, "package.json"), file);
  expect(await denial()).toContain("Unsafe isolated npm profile");
  expect(existsSync(join(sync, "launches"))).toBe(false);
});

for (const runtime of ["antigravity", "codex"]) {
  it(`edits the assigned checkout and runs project actions by default with ${runtime}`, {
    timeout: 60000,
  }, async () => {
    const fixture = await prepare(runtime, true);
    const { home, pipeline, sync, git, begin, skill, cwd, folder, server, id } = fixture;
    const diagnostic = pipeline.replace('gates=["check"', 'gates=["diag","check"');
    const exit = runtime === "codex" ? 1 : 0;
    writeFileSync(
      join(folder, ".pi-spore/config.local.toml"),
      `[actions.diag]\nrun=["node","-e","process.exit(${exit})"]`,
    );
    userPipeline(home, "p", diagnostic);
    expect((await startBugFix(server, id)).status).toBe(422);
    const requests: unknown[] = [];
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url !== "https://mcp.context7.com/mcp") return original(url, init);
      const { id, method, params } = JSON.parse(String(init.body));
      if (method === "initialize")
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "context7", version: "1" },
          },
        });
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      requests.push([method, params.name, params.arguments, init.redirect, init.credentials]);
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "public documentation" }] },
      });
    });
    userPipeline(
      home,
      "p",
      diagnostic.replaceAll(
        'access = "isolated"',
        'cli = "installed"\ncontext7 = { libraryId = "/demo/library", query = "usage" }',
      ),
    );
    unlinkSync(skill);
    writeFileSync(join(sync, "workspace"), "");
    writeFileSync(join(cwd, "private.txt"), "withheld");
    writeFileSync(join(cwd, "notes.md"), "Bearer\nexample-only");
    writeFileSync(join(cwd, "docs/index.md"), "architecture.md\nBearer example-only");
    git("add", "private.txt", "notes.md", "docs/index.md");
    git("commit", "-qm", "fixture");
    git("branch", "-f", "main", "HEAD");
    vi.stubEnv("HOME", home);
    writeFileSync(join(home, ".gitconfig"), "[committer]\nname = Fixture Committer\n");
    const mode = runtime === "codex" ? 0o600 : 0o640;
    const source = join(cwd, "a.txt");
    fs.chmodSync(source, mode);
    const base = git("rev-parse", "HEAD");
    const first = await answer(fixture);
    const result = await first.wait();
    expect(result.state, result.message).toBe("changes_requested");
    expect(fs.statSync(source).mode & 0o777).toBe(mode);
    expect(result.tests).toMatchObject([{ regression: true }]);
    const pass = await (await begin(first.run.id)).wait();
    expect(pass.state, pass.blocked ?? pass.message).toBe(exit ? "failed" : "passed");
    expect(pass.gateRuns[0]?.attempts).toMatchObject([
      { action: "diag", exitCode: exit },
      { action: "check", status: "succeeded" },
      { action: "test", status: "succeeded" },
    ]);
    expect(git("status", "--porcelain")).toBe("");
    expect(git("diff", "--name-only", base)).toBe("a.txt\nobsolete.txt\ntest.mjs");
    expect(git("show", "HEAD:a.txt")).toBe("corrected");
    expect(fs.statSync(source).mode & 0o777).toBe(mode);
    expect(git("log", "-1", "--format=%an/%cn")).toBe("t/Fixture Committer");
    expect(requests).toEqual(
      Array(4).fill([
        "tools/call",
        "query-docs",
        { libraryId: "/demo/library", query: "usage" },
        "error",
        "omit",
      ]),
    );
  });
  const proof = process.env.SPORE_ISOLATED_PROOF;
  if (proof)
    it(`runs the committed npm workspace through isolated ${runtime}`, {
      timeout: 1900000,
    }, async () => {
      const { server, id, home, folder, projectId, git, sync, cwd, begin } = await prepare(
        runtime,
        true,
      );
      const root = fileURLToPath(new URL("../../../", import.meta.url));
      // Install the tracked tree after creation: never run its setup on the host.
      unlinkSync(join(cwd, "ignored.txt"));
      git("fetch", "--quiet", "--no-tags", root, "HEAD");
      git("reset", "--hard", "FETCH_HEAD");
      git("branch", "-f", "main", "HEAD");
      copyFileSync(join(cwd, ".pi-spore/config.toml"), join(folder, ".pi-spore/config.toml"));
      cpSync(proof, join(home, "isolated-npm", projectId), { recursive: true });
      writeFileSync(join(sync, "npm"), "");
      const head = git("rev-parse", "HEAD");
      console.info(runtime, "snapshot", head, "tree", git("rev-parse", "HEAD^{tree}"));
      const pass = await (await begin(undefined, true)).wait();
      const { runs } = await json<{ runs: ActionRun[] }>(
        await server.request("GET", `/api/actions/workspaces/${id}/runs`),
      );
      for (const run of runs.sort((a, b) => a.id.localeCompare(b.id))) {
        const log = stripVTControlCharacters(readFileSync(run.logPath, "utf8"));
        const summary = log
          .split("\n")
          .filter((line) =>
            /^(isolated npm profile |Checked \d+ files|\s*Test Files\s+\d+|\s*Tests\s+\d+)/.test(
              line,
            ),
          );
        console.info(runtime, run.id, run.action, run.exitCode, summary.join("\n"));
        expect(log).toMatch(/^isolated npm profile [a-f0-9]{64} argv /);
        expect(run.exitCode).toBe(0);
      }
      expect(pass.blocked ?? pass.message ?? pass.state).toBe("passed");
      expect(pass.gateRuns[0]?.state).toBe("passed");
      expect(git("rev-parse", "HEAD^")).toBe(head);
      expect(git("diff", "--name-only", head)).toBe("example.txt");
      expect(git("status", "--porcelain")).toBe("");
      expect(existsSync(join(cwd, "node_modules"))).toBe(false);
      expect(runs.map((run) => run.action)).toEqual([
        "check",
        "test",
        "check",
        "test",
        "check",
        "test",
      ]);
      console.info(runtime, "reviewed tree", git("rev-parse", "HEAD^{tree}"));
    });
  it(`rejects Context7 for ${runtime} even with a dedicated endpoint`, async () => {
    const { server, id, pipeline, home } = await prepare(runtime);
    userPipeline(
      home,
      "p",
      pipeline.replace(
        'access = "isolated"',
        'access = "isolated"\ncontext7 = { libraryId = "/demo/library", query = "usage" }',
      ),
    );
    const response = await startBugFix(server, id);
    expect(response.status).toBe(422);
    expect(await response.text()).toContain("Context7");
  });
  it(`isolates ${runtime} coding, questions, proofs, corrections and exact review`, {
    timeout: 60000,
  }, async () => {
    const fixture = await prepare(runtime);
    const { server, id, begin, sync, git, home, pipeline } = fixture;
    const first = await answer(fixture);
    const pass = await first.wait();
    expect(pass.blocked).toBeUndefined();
    expect(pass.state).toBe("changes_requested");
    expect(pass.tests[0]?.proof).toBeTruthy();
    expect(git("diff", "--name-status", "main", "HEAD")).toBe(
      "M\ta.txt\nD\tobsolete.txt\nA\ttest.mjs",
    );
    userPipeline(home, "p", pipeline.replace('name = "review"', 'name = "another"'));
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
  }, async () => {
    const { server, id, home, skill, pipeline, begin, sync, git, launch, cwd } =
      await prepare(runtime);
    userPipeline(home, "p", pipeline.replace('access = "isolated"', "unity_mcp = true"));
    expect(await (await startBugFix(server, id)).text()).toContain("Unity MCP");
    userPipeline(home, "p", pipeline);
    const content = readFileSync(skill, "utf8");
    writeFileSync(skill, "not canonical");
    expect(await (await startBugFix(server, id)).text()).toContain("project-wiki");
    writeFileSync(skill, content);
    git("config", "core.hooksPath", "hooks");
    expect(await (await startBugFix(server, id)).text()).toContain("standard local Git settings");
    git("config", "--unset", "core.hooksPath");
    for (const marker of ["unauthorized", "command", "escape", "cancel", "interrupt"]) {
      const path = join(sync, marker);
      writeFileSync(path, "");
      const active = await begin();
      const pass = await active.wait();
      if (marker !== "interrupt") {
        if (marker === "cancel") {
          expect(pass.turns[0]?.question).toBeDefined();
          expect(readFileSync(join(sync, "proposals"), "utf8")).toBe("edited\n");
        } else
          expect(pass.blocked).toMatch(
            marker === "unauthorized" && runtime === "codex"
              ? /did not confirm its dedicated project-wiki/
              : /refused|denied/,
          );
        await json(await server.request("POST", `/api/pipelines/runs/${pass.id}/cancel`));
        unlinkSync(path);
      } else {
        expect(pass.turns[0]?.question).toBeDefined();
        const launches = () => readFileSync(join(sync, "launches"), "utf8");
        const before = launches();
        expect(before).toBe((runtime === "codex" ? "--version\napp-server\n" : "agy\n").repeat(5));
        expect(readFileSync(join(sync, "proposals"), "utf8")).toBe("edited\nedited\n");
        for (const firstId of [1000, 2000]) {
          const first = servers.pop();
          first?.server.services.jobs.stop();
          await first?.agents.manager().stopAll();
          first?.server.close();
          if (firstId === 2000) writeFileSync(join(cwd, "a.txt"), "unsettled");
          const restarted = await start({ ...launch, firstId });
          await until(async () => !!(await getRun(restarted, pass.id)).blocked);
          expect(
            (await restarted.request("POST", `/api/pipelines/runs/${pass.id}/retry`)).status,
          ).toBe(409);
          expect(launches()).toBe(before);
          if (firstId === 1000) expect(git("status", "--porcelain")).toBe("");
        }
        expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("unsettled");
        expect(readFileSync(join(sync, "proposals"), "utf8")).toBe("edited\nedited\n");
      }
      expect(git("status", "--porcelain")).toBe(marker === "interrupt" ? "M a.txt" : "");
      expect(git("rev-parse", "HEAD")).toBe(git("rev-parse", "main"));
    }
  });
}
