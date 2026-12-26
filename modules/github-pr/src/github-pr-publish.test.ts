import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CardDetail, PrStatus, Workspace } from "@pi-spore/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  archived,
  closeServer,
  editGh,
  expectOnlyAllowedCalls,
  git,
  hold,
  holdCopyRemoval,
  isDiscover,
  json,
  openServer,
  publish,
  pullRequests,
  readGh,
  run,
  said,
  scheduledDelays,
  scratch,
  server,
  setChecks,
  setUp,
  status,
  tick,
  timers,
  until,
  worker,
  workspaceOf,
} from "./testing.js";

beforeEach(openServer);
afterEach(closeServer);

describe("publish", () => {
  it("offers defaults from the workspace and its card", async () => {
    const { workspace } = await setUp();
    expect(await status(workspace.id)).toMatchObject({
      publishable: true,
      defaults: { title: "Fix the jump", body: "The player jumps twice.", base: "main" },
      watch: { state: "off", tries: 0, maxTries: 3 },
      local: { uncommitted: 0 },
    });
  });

  it("needs an explicit confirm", async () => {
    const { workspace } = await setUp();
    const response = await server.request(
      "POST",
      `/api/github-pr/workspaces/${workspace.id}/publish`,
      { title: "x", body: "", base: "main" },
    );
    expect(response.status).toBe(400);
    expect(readGh().calls ?? []).toEqual([]);
  });

  it("pushes the branch, opens the PR, watches it, and moves the card to Review", async () => {
    const { workspace, cardId, origin } = await setUp();
    const opened = await publish(workspace);

    const line = workspace.line as string;
    expect(git(origin, "rev-parse", line).trim()).toBe(
      git(workspace.path, "rev-parse", "HEAD").trim(),
    );
    expect(readGh().calls[0]).toEqual([
      "pr",
      "create",
      "--base=main",
      `--head=${line}`,
      "--title=Fix the jump",
      "--body=-- starts like an option",
    ]);
    expect(opened).toMatchObject({
      pr: { number: 1, state: "open", line, base: "main", checks: [] },
      watch: { state: "watching", tries: 0 },
    });
    const { card } = await json<CardDetail>(
      await server.request("GET", `/api/kanban/cards/${cardId}`),
    );
    expect(card.column).toBe("review");
    expect(scheduledDelays()).toEqual([30_000]);

    const again = await server.request(
      "POST",
      `/api/github-pr/workspaces/${workspace.id}/publish`,
      {
        title: "x",
        body: "",
        base: "main",
        confirm: true,
      },
    );
    expect(again.status).toBe(409);
    expectOnlyAllowedCalls();
  });

  async function withPendingPublication(check: (other: Workspace) => Promise<void>) {
    const { workspace, origin } = await setUp(false);
    const path = join(scratch, "other");
    git(scratch, "clone", "-q", "-b", "main", origin, path);
    git(path, "branch", workspace.line as string);
    const { project } = await json<{ project: { id: string } }>(
      await server.request("POST", "/api/projects", { path }),
      201,
    );
    const { workspace: other } = await json<{ workspace: Workspace }>(
      await server.request("POST", "/api/workspaces", {
        projectId: project.id,
        name: "Other",
        isolation: "existing",
        line: workspace.line,
      }),
      201,
    );
    const fifo = join(scratch, "adopt.fifo");
    execFileSync("mkfifo", [fifo]);
    editGh((state) => {
      state.holdView = fifo;
    });
    const opening = pullRequests.open(workspace.id, { title: "First", body: "", base: "main" });
    await until(() => {
      try {
        return !readGh().holdView;
      } catch {
        return false;
      }
    });
    try {
      await check(other);
    } finally {
      writeFileSync(fifo, "go");
      expect((await opening).number).toBe(1);
    }
    return other;
  }

  it("keeps discovery in another checkout from adopting a manual PR between create and adoption", async () => {
    const other = await withPendingPublication(async (other) => {
      const result = await json<PrStatus>(
        await server.request("GET", `/api/github-pr/workspaces/${other.id}?refresh=1`),
      );
      expect(result.pr).toBeUndefined();
    });
    expect((await status(other.id)).pr).toBeUndefined();
    expect(readGh().prs).toHaveLength(1);
  });

  it("serializes manual pushes only for the same repository and branch", async () => {
    await withPendingPublication(async (other) => {
      const push = () =>
        server.request("POST", `/api/github-pr/workspaces/${other.id}/push`, { confirm: true });
      expect(await json(await push(), 409)).toMatchObject({ error: { code: "publication_busy" } });
      const independent = join(scratch, "independent.git");
      git(scratch, "init", "-q", "--bare", independent);
      git(other.path, "remote", "set-url", "origin", independent);
      await json(await push());
      expect(
        await pullRequests.open(other.id, { title: "Second", body: "", base: "main" }),
      ).toMatchObject({ number: 2, line: other.line });
      expect(git(independent, "rev-parse", other.line as string)).toBe(
        git(other.path, "rev-parse", "HEAD"),
      );
    });
  });

  it("opens a PR for another module through the interface", async () => {
    const { workspace } = await setUp();
    const pr = await pullRequests.open(workspace.id, {
      title: "Ship the jump",
      body: "Fixed.",
      base: "main",
    });
    expect(pr).toMatchObject({
      number: 1,
      title: "Ship the jump",
      state: "open",
      line: workspace.line,
      base: "main",
    });
    expect(readGh().calls.filter((call) => call[0] === "pr" && call[1] === "create")).toHaveLength(
      1,
    );
    expectOnlyAllowedCalls();
  });

  it("shows gh's error when it cannot open the PR", async () => {
    const { workspace } = await setUp();
    editGh((state) => {
      state.createError = "No commits between main and the branch";
    });
    const response = await server.request(
      "POST",
      `/api/github-pr/workspaces/${workspace.id}/publish`,
      {
        title: "x",
        body: "",
        base: "main",
        confirm: true,
      },
    );
    const body = await json<{ error: { code: string; message: string } }>(response, 422);
    expect(body.error).toMatchObject({ code: "gh_failed" });
    expect(body.error.message).toContain("No commits between");
  });

  it("shows a PR opened outside pi-spore without watching it", async () => {
    const { workspace } = await setUp();
    editGh((state) => {
      state.prs.push({
        number: 9,
        url: "https://github.com/owner/repo/pull/9",
        title: "Made by hand",
        state: "OPEN",
        isDraft: false,
        headRefName: workspace.line,
        baseRefName: "main",
        headRefOid: "abc",
        reviewDecision: "APPROVED",
        mergeable: "CONFLICTING",
        statusCheckRollup: [
          {
            __typename: "StatusContext",
            context: "ci/legacy",
            state: "PENDING",
            targetUrl: "https://ci",
          },
          { __typename: "StatusContext", context: "ci/bare", state: "SUCCESS", targetUrl: null },
          {
            __typename: "CheckRun",
            name: "app",
            workflowName: "",
            status: "COMPLETED",
            conclusion: "NEUTRAL",
            detailsUrl: "",
          },
        ],
      });
    });
    const found = await json<PrStatus>(
      await server.request("GET", `/api/github-pr/workspaces/${workspace.id}?refresh=1`),
    );
    expect(found).toMatchObject({
      pr: {
        number: 9,
        review: "approved",
        mergeable: "conflicting",
        checks: [
          { name: "ci/legacy", state: "pending", url: "https://ci" },
          { name: "ci/bare", state: "pass" },
          { name: "app", state: "neutral" },
        ],
      },
      watch: { state: "off" },
    });
    expect(scheduledDelays()).toEqual([]);
  });
});

describe("refresh", () => {
  it("stores the view but never sends feedback; the watch job sends once", async () => {
    const { workspace } = await setUp();
    const agentId = await worker(workspace.id);
    await publish(workspace);
    setChecks([run("test", "FAILURE")], "h1");

    const refreshed = await json<PrStatus>(
      await server.request("GET", `/api/github-pr/workspaces/${workspace.id}?refresh=1`),
    );
    expect(refreshed.pr?.headId).toBe("h1");
    const sends = () =>
      server.store.all("SELECT 1 FROM agents_deliveries WHERE message LIKE 'Pull request #%'")
        .length;
    expect(sends()).toBe(0);
    expect(refreshed.tries).toEqual([]);

    await tick();
    await until(() => said(agentId).length === 1);
    expect(sends()).toBe(1);
    expect((await status(workspace.id)).tries).toHaveLength(1);
  });
});

describe("finding a PR by itself", () => {
  /** A PR on the workspace's branch, as `gh pr create` in a terminal would make it. */
  const openOutside = (workspace: Workspace, fields: Record<string, unknown> = {}) =>
    editGh((state) => {
      const number = state.prs.length + 1;
      state.prs.push({
        number,
        url: `https://github.com/owner/repo/pull/${number}`,
        title: "Made by hand",
        state: "OPEN",
        isDraft: false,
        headRefName: workspace.line,
        baseRefName: "main",
        headRefOid: "abc",
        reviewDecision: "",
        mergeable: "UNKNOWN",
        statusCheckRollup: [],
        ...fields,
      });
    });

  /** Runs the discover look that is due. */
  async function lookNow() {
    await until(() => timers.some((entry) => !entry.cancelled && isDiscover(entry)));
    await tick();
  }

  const detail = async (cardId: string) =>
    json<CardDetail>(await server.request("GET", `/api/kanban/cards/${cardId}`));
  const viewCalls = () => readGh().calls.filter((call) => call[0] === "pr" && call[1] === "view");

  it("moves the card to Review when a PR is opened outside pi-spore", async () => {
    const { workspace, cardId } = await setUp();
    await lookNow();
    expect((await detail(cardId)).card.column).not.toBe("review");

    openOutside(workspace);
    await lookNow();
    const { card, history } = await detail(cardId);
    expect(card.column).toBe("review");
    expect(history.at(-1)?.reason).toBe("PR #1 opened");
    expectOnlyAllowedCalls();
  });

  it("does not watch the PR it found", async () => {
    const { workspace } = await setUp();
    openOutside(workspace);
    await lookNow();
    expect((await status(workspace.id)).watch.state).toBe("off");
    expect(server.store.all("SELECT 1 FROM core_jobs WHERE kind = 'github-pr.watch'")).toEqual([]);
    expect(scheduledDelays()).toEqual([]);
  });

  it("moves the card to Done, with Review in its history, for a PR found merged", async () => {
    const { workspace, cardId } = await setUp();
    openOutside(workspace, { state: "MERGED" });
    await lookNow();
    const { card, history } = await detail(cardId);
    expect(card.column).toBe("done");
    expect(history.slice(-2).map((move) => move.reason)).toEqual(["PR #1 opened", "PR #1 merged"]);
  });

  it("does not move the card when the branch has no PR or only a closed one", async () => {
    const { workspace, cardId } = await setUp();
    await lookNow();
    const before = (await detail(cardId)).card.column;
    openOutside(workspace, { state: "CLOSED" });
    await lookNow();
    expect((await detail(cardId)).card.column).toBe(before);
  });

  it("follows a found PR to merged on a later look", async () => {
    const { workspace, cardId } = await setUp();
    openOutside(workspace);
    await lookNow();
    expect((await detail(cardId)).card.column).toBe("review");
    editGh((state) => {
      (state.prs[0] as Record<string, unknown>).state = "MERGED";
    });
    await lookNow();
    expect((await detail(cardId)).card.column).toBe("done");
    expect((await status(workspace.id)).pr?.state).toBe("merged");
  });

  it("does not look at a parked workspace", async () => {
    const { workspace } = await setUp();
    openOutside(workspace);
    await json(await server.request("POST", `/api/workspaces/${workspace.id}/park`));
    await lookNow();
    expect(viewCalls()).toEqual([]);
  });

  it("looks as soon as a chat run ends, without a timer", async () => {
    const { workspace, cardId } = await setUp();
    const agentId = await worker(workspace.id);
    openOutside(workspace);
    await json(
      await server.request("POST", `/api/agents/${agentId}/prompt`, { message: "carry on" }),
    );
    await until(async () => (await detail(cardId)).card.column === "review");
  });

  it("keeps going when gh fails for a workspace", async () => {
    const { workspace, cardId } = await setUp();
    editGh((state) => {
      state.viewError = "none of the git remotes point to a known GitHub host";
    });
    await lookNow();
    await lookNow();
    expect(viewCalls()).toHaveLength(2);
    expect((await detail(cardId)).card.column).not.toBe("review");

    editGh((state) => {
      delete state.viewError;
    });
    openOutside(workspace);
    await lookNow();
    expect((await detail(cardId)).card.column).toBe("review");
  });
});

describe("auto-archive after a merge", () => {
  const archiveItems = async () =>
    (
      await json<{
        items: { kind: string; source: string; id: string; title: string; detail?: string }[];
      }>(await server.request("GET", "/api/attention/inbox"))
    ).items.filter((item) => item.kind === "notice" && item.source === "github-pr");
  /** True once an auto-archive job has run and ended: proof a test that archives nothing waited for it. */
  const archiveJobEnded = () =>
    server.store.all(
      "SELECT 1 FROM core_jobs WHERE kind = ? AND state = 'done'",
      "github-pr.auto-archive",
    ).length > 0;
  const settingOff = () =>
    writeFileSync(
      join(server.paths.root, "settings.json"),
      JSON.stringify({ workspaces: { archiveOnMerge: false } }),
    );
  /** Publishes, merges PR #1 on the fake GitHub, and polls until the watch sees it. */
  async function merge(workspace: Workspace) {
    await publish(workspace);
    editGh((state) => {
      (state.prs[0] as Record<string, unknown>).state = "MERGED";
    });
    await tick();
  }

  it("archives the workspace and removes its folder", async () => {
    const { workspace, cardId } = await setUp();
    await merge(workspace);
    await until(() => archived(workspace.id));
    expect(existsSync(workspace.path)).toBe(false);
    expect(await archiveItems()).toEqual([]);
    const { card } = await json<CardDetail>(
      await server.request("GET", `/api/kanban/cards/${cardId}`),
    );
    expect(card.column).toBe("done");
  });

  it.each([
    ["the setting is off", true, undefined, false],
    ["the workspace's archiveOnMerge is true while the setting is off", true, true, true],
    ["the workspace's archiveOnMerge is false while the setting is on", false, false, false],
  ])("when %s", async (_what, off, override, archives) => {
    if (off) settingOff();
    const { workspace } = await setUp();
    if (override !== undefined) {
      await json(
        await server.request("PATCH", `/api/workspaces/${workspace.id}`, {
          archiveOnMerge: override,
        }),
      );
    }
    await merge(workspace);
    await until(archives ? () => archived(workspace.id) : archiveJobEnded);
    expect(await archived(workspace.id)).toBe(archives);
    expect(existsSync(workspace.path)).toBe(!archives);
    if (!archives) expect(await archiveItems()).toEqual([]);
  });

  it("leaves uncommitted work, says why on Home, and clears the item on a forced archive", async () => {
    const { workspace } = await setUp();
    await publish(workspace);
    writeFileSync(join(workspace.path, "notes.txt"), "half done\n");
    editGh((state) => {
      (state.prs[0] as Record<string, unknown>).state = "MERGED";
    });
    await tick();

    await until(async () => (await archiveItems()).length === 1);
    expect(await archiveItems()).toMatchObject([
      {
        id: `archive:${workspace.id}`,
        title: "PR #1 merged; archive Fix the jump by hand",
        detail: expect.stringContaining("uncommitted or untracked files"),
      },
    ]);
    expect((await workspaceOf(workspace.id)).state).toBe("active");
    expect(readFileSync(join(workspace.path, "notes.txt"), "utf8")).toBe("half done\n");

    await json(
      await server.request("POST", `/api/workspaces/${workspace.id}/archive`, { force: true }),
    );
    expect(await archiveItems()).toEqual([]);
  });

  it("leaves the workspace active while a chat works in it, and says why on Home", async () => {
    const { workspace } = await setUp();
    const agentId = await worker(workspace.id);
    await publish(workspace);
    await json(
      await server.request("POST", `/api/agents/${agentId}/prompt`, { message: "slow:60000" }),
    );
    await until(async () => {
      const { agent } = await json<{ agent: { status: string } }>(
        await server.request("GET", `/api/agents/${agentId}`),
      );
      return agent.status === "busy";
    });

    editGh((state) => {
      (state.prs[0] as Record<string, unknown>).state = "MERGED";
    });
    await tick();

    await until(async () => (await archiveItems()).length === 1);
    expect(await archiveItems()).toMatchObject([
      {
        id: `archive:${workspace.id}`,
        title: "PR #1 merged; archive Fix the jump by hand",
        detail: "A chat is still working in the workspace",
      },
    ]);
    expect((await workspaceOf(workspace.id)).state).toBe("active");
    expect(existsSync(workspace.path)).toBe(true);
  });

  it("leaves a chat of the workspace running when the archive is refused", async () => {
    const { workspace } = await setUp();
    const agentId = await worker(workspace.id);
    await publish(workspace);
    writeFileSync(join(workspace.path, "notes.txt"), "half done\n");
    editGh((state) => {
      (state.prs[0] as Record<string, unknown>).state = "MERGED";
    });
    await tick();

    await until(async () => (await archiveItems()).length === 1);
    // An archive that cannot remove the copy must not stop what runs in the workspace on the way to that answer.
    const { agent } = await json<{ agent: { status: string } }>(
      await server.request("GET", `/api/agents/${agentId}`),
    );
    // An archive that cannot remove the copy must not stop what runs in the workspace on the way to that answer.
    expect(agent.status).toBe("idle");
    expect((await workspaceOf(workspace.id)).state).toBe("active");
    expect(existsSync(workspace.path)).toBe(true);
  });

  it("answers a PR status read while the archive has the worktree half gone", async () => {
    const release = holdCopyRemoval();
    const { workspace } = await setUp();
    await publish(workspace);
    editGh((state) => {
      (state.prs[0] as Record<string, unknown>).state = "MERGED";
    });
    await tick();
    await until(() => hold.entered); // the archive is inside the copy removal now

    // `git worktree remove` empties the folder before the folder itself is gone, so git stops working here first.
    rmSync(join(workspace.path, ".git"), { force: true, recursive: true });
    expect(existsSync(workspace.path)).toBe(true);
    expect(await status(workspace.id)).toMatchObject({ pr: { state: "merged" } });

    release();
    await until(archiveJobEnded); // the removal then failed on its own guard
  });
});
