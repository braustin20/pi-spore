import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { actionsModule } from "@pi-spore/mod-actions/server";
import { type AgentEvent, createAgentsModule } from "@pi-spore/mod-agents/server";
import { artifactsModule } from "@pi-spore/mod-artifacts/server";
import { attentionModule } from "@pi-spore/mod-attention/server";
import { bridgeModule } from "@pi-spore/mod-bridge/server";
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
import { WorkspacesKey, workspacesModule } from "@pi-spore/mod-workspaces/server";
import type { Exec, JobTimer, ServerModule } from "@pi-spore/module-api";
import { createTestServer, type TestServer } from "@pi-spore/server-core/testing";
import type { PrStatus, Workspace } from "@pi-spore/shared";
import { expect } from "vitest";
import { createGithubPrModule, type PullRequests, PullRequestsKey } from "./server.js";

const FAKE_PI = fileURLToPath(new URL("../../agents/test-fixtures/fake-pi.mjs", import.meta.url));

const FAKE_GH = fileURLToPath(new URL("../test-fixtures/fake-gh.mjs", import.meta.url));

export let server: TestServer;

export let scratch: string;

export let agents: ReturnType<typeof createAgentsModule>;

let ghState: string;

export let pullRequests: PullRequests;
export let pipelines: Pipelines;

/** Polls the runner scheduled, run by `tick`. */
export let timers: { run: () => Promise<void>; ms: number; cancelled: boolean }[];

/** For a test that restarts the server: its importers cannot assign `server` or `timers`. */
export function replaceServer(next: TestServer) {
  server = next;
}

export function clearTimers() {
  timers = [];
}

const timer: JobTimer = (run, ms) => {
  const entry = { run, ms, cancelled: false };
  timers.push(entry);
  return () => {
    entry.cancelled = true;
  };
};

// The test clock ticks once per call, so a delay is a few ms short of the one the module asked for.
const wholeSeconds = (ms: number) => Math.round(ms / 1000) * 1000;

/** The discover job's interval; no other timer in these tests has this delay, so the helpers can tell it apart. */
const DISCOVER_MS = 17 * 60_000;

export const isDiscover = (entry: { ms: number }) => wholeSeconds(entry.ms) === DISCOVER_MS;

/** Runs every timer that is due (the discover look too), waits for each to commit, and returns the poll delays. */
export async function tick(): Promise<number[]> {
  const due = timers.filter((entry) => !entry.cancelled);
  timers = [];
  for (const entry of due) await entry.run();
  return due.filter((entry) => !isDiscover(entry)).map((entry) => wholeSeconds(entry.ms));
}

export const scheduledDelays = () =>
  timers
    .filter((entry) => !entry.cancelled && !isDiscover(entry))
    .map((entry) => wholeSeconds(entry.ms));

/**
 * A copy removal held open by a test, so it can read the PR while an archive has the worktree half gone.
 * `entered` says the archive reached the removal.
 */
export let hold: { entered: boolean; wait: Promise<void>; release: () => void } = {
  entered: false,
  wait: Promise.resolve(),
  release: () => {},
};

/** Holds the next copy removal until the returned function runs. */
export function holdCopyRemoval(): () => void {
  let release = () => {};
  const wait = new Promise<void>((resolve) => {
    release = () => resolve();
  });
  hold = { entered: false, wait, release };
  return () => hold.release();
}

/** Keeps the interface the runs module will call, and holds copy removals when a test asks. */
const probe: ServerModule = {
  id: "github-pr-probe",
  requires: ["github-pr", "workspaces", "pipelines"],
  core: false,
  setup(host) {
    pullRequests = host.use(PullRequestsKey);
    pipelines = host.use(PipelinesKey);
    host.use(WorkspacesKey).beforeRemoveCopy(async () => {
      hold.entered = true;
      await hold.wait;
      return undefined;
    });
  },
};

export async function makeServer(home?: string, startAt?: number, firstId = 1000, exec?: Exec) {
  agents = createAgentsModule({
    pi: { command: process.execPath, args: [FAKE_PI] },
    resourceArgs: async () => ["--no-extensions"],
    roleDefaults: async () => ({}),
    baseEnv: { PATH: process.env.PATH, FAKE_PI_MODELS: "claude-bridge/claude-opus-5-5" },
    idleStopMs: 60_000,
    startTimeoutMs: 5_000,
  });
  return createTestServer(
    [
      projectsModule,
      vcsGitModule,
      vcsFolderModule,
      workspacesModule,
      agents,
      attentionModule,
      actionsModule,
      artifactsModule,
      createPipelinesModule(async () => undefined),
      runsModule,
      memoryModule,
      bridgeModule,
      kanbanModule,
      createGithubPrModule({
        ...(exec ? {} : { gh: { command: process.execPath, args: [FAKE_GH, ghState] } }),
        discoverIntervalMs: DISCOVER_MS,
      }),
      probe,
    ],
    {
      timer,
      ...(exec && { exec }),
      ...(home ? { home, firstId } : {}),
      ...(startAt ? { startAt } : {}),
    },
  );
}

export const openServer = () => openServerWithExec();

export const openServerWithExec = async (exec?: Exec) => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-pr-")));
  ghState = join(scratch, "gh.json");
  writeFileSync(ghState, JSON.stringify({ prs: [] }));
  timers = [];
  hold = { entered: false, wait: Promise.resolve(), release: () => {} };
  server = await makeServer(undefined, undefined, 1000, exec);
};

export const closeServer = async () => {
  // A card's brief may still be on its way to the fake agent; stopping it then would fail the delivery late.
  await until(
    () =>
      server.store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM agents_deliveries WHERE state = 'pending'",
      )?.n === 0,
  );
  await agents.manager().stopAll();
  server.close();
  rmSync(scratch, { recursive: true, force: true });
};

export function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
    { cwd, encoding: "utf8" },
  );
}

export async function json<T = Record<string, unknown>>(
  response: Response,
  status = 200,
): Promise<T> {
  const body = (await response.json()) as T;
  if (response.status !== status)
    throw new Error(`Expected ${status}, got ${response.status}: ${JSON.stringify(body)}`);
  return body;
}

export async function until(check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface FakeGh {
  prs: Record<string, unknown>[];
  calls: string[][];
  baseRef?: unknown;
  changeOnRef?: Record<string, unknown>;
  comments?: Record<string, unknown[]>;
  logs?: Record<string, string>;
  createError?: string;
  viewError?: string;
  mergeError?: string;
  holdView?: string;
}

export const readGh = (): FakeGh => JSON.parse(readFileSync(ghState, "utf8")) as FakeGh;

export const editGh = (change: (state: FakeGh) => void) => {
  const state = readGh();
  change(state);
  writeFileSync(ghState, JSON.stringify(state));
};

/** Sets the checks (and optionally a new head) of PR #1 on the fake GitHub. */
export const setChecks = (checks: Record<string, unknown>[], head?: string) =>
  editGh((state) => {
    const pr = state.prs[0] as Record<string, unknown>;
    pr.statusCheckRollup = checks;
    if (head) pr.headRefOid = head;
  });

export const run = (name: string, conclusion: string, job = "77") => ({
  __typename: "CheckRun",
  name,
  workflowName: "CI",
  status: conclusion === "" ? "IN_PROGRESS" : "COMPLETED",
  conclusion,
  detailsUrl: `https://github.com/owner/repo/actions/runs/5/job/${job}`,
});

/**
 * A Git project with an origin, a card, and a workspace started from the card with a commit on its branch. Starting
 * from a card makes the worker chat and sends it the card's brief. Without `card`, the workspace has no chat.
 */
export async function setUp(
  card = true,
): Promise<{ workspace: Workspace; cardId: string; origin: string }> {
  const repo = join(scratch, "game");
  const origin = join(scratch, "origin.git");
  git(scratch, "init", "-q", "--bare", origin);
  git(scratch, "init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  const { project } = await json<{ project: { id: string } }>(
    await server.request("POST", "/api/projects", { path: repo }),
    201,
  );
  let cardId = "";
  let workspace: Workspace;
  if (card) {
    const made = await json<{ card: { id: string } }>(
      await server.request("POST", "/api/kanban/cards", {
        title: "Fix the jump",
        body: "The player jumps twice.",
        projectId: project.id,
      }),
      201,
    );
    cardId = made.card.id;
    const { created } = await json<{ created: { workspace: Workspace } }>(
      await server.request("POST", `/api/kanban/cards/${cardId}/start`, { isolation: "new" }),
      201,
    );
    workspace = created.workspace;
  } else {
    ({ workspace } = await json<{ workspace: Workspace }>(
      await server.request("POST", "/api/workspaces", {
        projectId: project.id,
        name: "Fix the jump",
        isolation: "new",
      }),
      201,
    ));
  }
  writeFileSync(join(workspace.path, "a.txt"), "two\n");
  git(workspace.path, "commit", "-q", "-am", "fix jump");
  if (card) {
    // The brief's run ends and the module looks for a PR once. Wait for that look, so it cannot reach into a test.
    await until(() => {
      try {
        return (readGh().calls ?? []).length > 0;
      } catch {
        return false; // The fake gh is writing its state file.
      }
    });
    editGh((state) => {
      state.calls = [];
    });
  }
  return { workspace, cardId, origin };
}

export const status = async (workspaceId: string) =>
  json<PrStatus>(await server.request("GET", `/api/github-pr/workspaces/${workspaceId}`));

/** Turns archive-on-merge off for one workspace, for a test that ends at the merge. */
export const archiveOff = async (workspaceId: string) =>
  json(await server.request("PATCH", `/api/workspaces/${workspaceId}`, { archiveOnMerge: false }));

export const workspaceOf = async (id: string) =>
  (await json<{ workspace: Workspace }>(await server.request("GET", `/api/workspaces/${id}`)))
    .workspace;

export const archived = async (id: string) => (await workspaceOf(id)).state === "archived";

export async function publish(workspace: Workspace) {
  const opened = await json<PrStatus>(
    await server.request("POST", `/api/github-pr/workspaces/${workspace.id}/publish`, {
      title: "Fix the jump",
      body: "-- starts like an option",
      base: "main",
      confirm: true,
    }),
    201,
  );
  // The runner sets the first poll's timer on its next tick.
  await until(() => scheduledDelays().length === 1);
  return opened;
}

/** The workspace's worker chat; starting from a card made it already. */
export async function worker(workspaceId: string): Promise<string> {
  const response = await server.request("POST", "/api/agents", { workspaceId });
  const { agent } = await json<{ agent: { id: string } }>(
    response,
    response.status === 201 ? 201 : 200,
  );
  return agent.id;
}

export const said = (agentId: string) =>
  (server.events.eventsOf(`agent:${agentId}`) as AgentEvent[]).flatMap((event) => {
    const pi =
      event.type === "pi"
        ? (event.event as { type: string; message?: { role: string; content: unknown } })
        : undefined;
    if (pi?.type !== "message_end" || pi.message?.role !== "user") return [];
    const { content } = pi.message;
    const text =
      typeof content === "string"
        ? content
        : (content as { text?: string }[]).map((block) => block.text).join("");
    // Only the PR watch's messages; the card's brief comes first.
    return text.startsWith("Pull request #") ? [text] : [];
  });

/** Every gh command must be one pi-spore may run. The one merge form is the only merge it allows. */
export function expectOnlyAllowedCalls() {
  for (const call of readGh().calls) {
    const allowed =
      (call[0] === "pr" && (call[1] === "view" || call[1] === "create")) ||
      (call[0] === "pr" &&
        call[1] === "merge" &&
        call.length === 6 &&
        call[3] === "--merge" &&
        call[4] === "--match-head-commit") ||
      (call[0] === "run" && call[1] === "view") ||
      (call[0] === "api" &&
        call[1] === "--method=GET" &&
        ((call.length === 5 && call[2] === "--paginate" && call[3] === "--slurp") ||
          (call.length === 4 &&
            call[2] === "--hostname=github.com" &&
            call[3] === "repos/owner/repo/git/ref/heads/main")));
    expect(allowed, `gh ${call.join(" ")}`).toBe(true);
    for (const forbidden of [
      "close",
      "--auto",
      "--admin",
      "--delete-branch",
      "-d",
      "--squash",
      "--rebase",
      "--force",
      "-f",
    ]) {
      expect(call, `gh ${call.join(" ")}`).not.toContain(forbidden);
    }
  }
}
