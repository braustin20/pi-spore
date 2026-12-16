import { join } from "node:path";
import type { CardDetail, PrStatus } from "@pi-spore/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  agents,
  archiveOff,
  clearTimers,
  closeServer,
  editGh,
  expectOnlyAllowedCalls,
  isDiscover,
  json,
  makeServer,
  openServer,
  publish,
  replaceServer,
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
} from "./testing.js";

beforeEach(openServer);
afterEach(closeServer);

describe("watch", () => {
  it("backs off while nothing changes, and sends a failed check with its log tail to the worker", async () => {
    const { workspace } = await setUp();
    const agentId = await worker(workspace.id);
    await publish(workspace);

    setChecks([run("test", "")]);
    expect(await tick()).toEqual([30_000]);
    expect(scheduledDelays()).toEqual([30_000]);
    await tick();
    expect(scheduledDelays()).toEqual([60_000]);
    await tick();
    expect(scheduledDelays()).toEqual([120_000]);

    editGh((state) => {
      state.logs = { "77": `${"noise\n".repeat(200)}\x1b[31mexpected 1, got 2\x1b[0m\n` };
    });
    setChecks([run("test", "FAILURE"), run("lint", "SUCCESS", "78")]);
    await tick();
    await until(() => said(agentId).length === 1);
    const [message] = said(agentId);
    expect(message).toContain("Pull request #1 (https://github.com/owner/repo/pull/1) needs work.");
    expect(message).toContain("try 1 of 3");
    expect(message).toContain("- CI / test: https://github.com/owner/repo/actions/runs/5/job/77");
    expect(message).toContain("expected 1, got 2");
    expect(message).not.toContain("\x1b[");
    expect(message).not.toContain("lint");
    expect((message as string).split("noise").length - 1).toBeLessThan(80);
    expect(message).toContain("Do not force-push.");

    const after = await status(workspace.id);
    expect(after.watch).toMatchObject({ state: "watching", tries: 1 });
    expect(after.tries).toMatchObject([
      { summary: "Sent 1 failed check to the worker (try 1 of 3)" },
    ]);

    // The same head again: nothing new to send.
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(said(agentId)).toHaveLength(1);
    expectOnlyAllowedCalls();
  });

  it("stops after 3 tries in a row and waits for the user, who can resume", async () => {
    const { workspace } = await setUp();
    const agentId = await worker(workspace.id);
    await publish(workspace);
    for (const head of ["h1", "h2", "h3"]) {
      setChecks([run("test", "FAILURE", "999")], head);
      await tick();
    }
    await until(() => said(agentId).length === 3);
    expect(said(agentId)[0]).toContain("(The log could not be read: no log for job 999)");

    setChecks([run("test", "FAILURE")], "h4");
    await tick();
    const waiting = await status(workspace.id);
    expect(waiting.watch).toMatchObject({
      state: "waiting",
      tries: 3,
      message: "Stopped after 3 automatic tries in a row. Waiting for you.",
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(said(agentId)).toHaveLength(3);

    const resumed = await json<PrStatus>(
      await server.request("POST", `/api/github-pr/workspaces/${workspace.id}/watch`, { on: true }),
    );
    expect(resumed.watch).toMatchObject({ state: "watching", tries: 0 });
    await until(() => said(agentId).length === 4);
    expect((await status(workspace.id)).watch).toMatchObject({ state: "watching", tries: 1 });
  });

  it("starts a new run of tries after a head where every check passed", async () => {
    const { workspace } = await setUp();
    const agentId = await worker(workspace.id);
    await publish(workspace);
    setChecks([run("test", "FAILURE")], "h1");
    await tick();
    setChecks([run("test", "SUCCESS")], "h2");
    await tick();
    expect((await status(workspace.id)).watch).toMatchObject({ state: "watching", tries: 0 });
    setChecks([run("test", "FAILURE")], "h3");
    await tick();
    await until(() => said(agentId).length === 2);
    expect(said(agentId)[1]).toContain("try 1 of 3");
  });

  it("sends new review comments from bots once, and not those of people", async () => {
    const { workspace } = await setUp();
    const agentId = await worker(workspace.id);
    await publish(workspace);
    const bot = { login: "claude[bot]", type: "Bot" };
    editGh((state) => {
      state.comments = {
        comment: [
          { id: 1, user: bot, body: "Overall fine.", html_url: "https://gh/c1" },
          {
            id: 2,
            user: { login: "someone", type: "User" },
            body: "Me too",
            html_url: "https://gh/c2",
          },
        ],
        review: [{ id: 3, user: bot, body: "", html_url: "https://gh/r3", state: "COMMENTED" }],
        review_comment: [
          {
            id: 4,
            user: bot,
            body: "Off by one here.",
            html_url: "https://gh/rc4",
            path: "a.txt",
            line: 1,
          },
        ],
      };
    });
    setChecks([run("review", "SUCCESS")], "h1");
    await tick();
    await until(() => said(agentId).length === 1);
    const [message] = said(agentId);
    expect(message).toContain("New review comments from bots:");
    expect(message).toContain("- claude[bot] (https://gh/c1):\n  > Overall fine.");
    expect(message).toContain(
      "- claude[bot] on `a.txt` line 1 (https://gh/rc4):\n  > Off by one here.",
    );
    expect(message).not.toContain("Me too");
    expect(message).not.toContain("Failed checks");

    await tick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(said(agentId)).toHaveLength(1);
  });

  it("waits for the user when the workspace has no worker chat", async () => {
    const { workspace } = await setUp(false);
    await publish(workspace);
    setChecks([run("test", "FAILURE")], "h1");
    await tick();
    expect((await status(workspace.id)).watch).toMatchObject({
      state: "waiting",
      message: "The workspace has no worker chat to send failures to. Waiting for you.",
    });
  });

  it("shows a PR that waits for the user on Home, and drops it when watching resumes", async () => {
    const { workspace } = await setUp(false);
    const notices = async () =>
      (
        await json<{ items: { kind: string; source: string; title: string; href: string }[] }>(
          await server.request("GET", "/api/attention/inbox"),
        )
      ).items.filter((item) => item.kind === "notice");
    await publish(workspace);
    expect(await notices()).toEqual([]);

    setChecks([run("test", "FAILURE")], "h1");
    await tick();
    expect(await notices()).toMatchObject([
      {
        source: "github-pr",
        title: expect.stringContaining("#1"),
        detail: "The workspace has no worker chat to send failures to. Waiting for you.",
        href: `#/workspaces/${workspace.id}`,
      },
    ]);

    await json(
      await server.request("POST", `/api/github-pr/workspaces/${workspace.id}/watch`, {
        on: false,
      }),
    );
    expect(await notices()).toEqual([]);
  });

  it("ends when the PR is merged, and moves the card to Done", async () => {
    const { workspace, cardId } = await setUp();
    await archiveOff(workspace.id);
    await publish(workspace);
    editGh((state) => {
      (state.prs[0] as Record<string, unknown>).state = "MERGED";
    });
    await tick();
    expect((await status(workspace.id)).watch.state).toBe("done");
    expect(scheduledDelays()).toEqual([]);
    const { card } = await json<CardDetail>(
      await server.request("GET", `/api/kanban/cards/${cardId}`),
    );
    expect(card.column).toBe("done");
  });

  it("turns off and on, and pauses while the workspace is parked", async () => {
    const { workspace } = await setUp();
    await publish(workspace);
    await json(
      await server.request("POST", `/api/github-pr/workspaces/${workspace.id}/watch`, {
        on: false,
      }),
    );
    expect(scheduledDelays()).toEqual([]);
    await json(
      await server.request("POST", `/api/github-pr/workspaces/${workspace.id}/watch`, { on: true }),
    );
    // The job polls now, then sets the timer for the next poll.
    await until(() => scheduledDelays().length === 1);
    await json(await server.request("POST", `/api/workspaces/${workspace.id}/park`));
    expect(scheduledDelays()).toEqual([]);
    await json(await server.request("POST", `/api/workspaces/${workspace.id}/resume`));
    await until(() => scheduledDelays().length === 1);
    expect(scheduledDelays()).toEqual([30_000]);
  });

  /** Publishes on a server at `home`, then restarts it `later` ms on, with the timers cleared. */
  async function publishThenRestart(later: number, beforeRestart?: () => void) {
    const home = join(scratch, "home");
    await agents.manager().stopAll();
    server.close();
    replaceServer(await makeServer(home));
    const { workspace } = await setUp();
    await publish(workspace);
    beforeRestart?.();
    await agents.manager().stopAll();
    server.close();
    clearTimers();
    // The restart must not hand out the first server's job ids again, as the discover job starts at once.
    replaceServer(await makeServer(home, 1_700_000_000_000 + later, 5000));
    return workspace;
  }

  it("picks up after a restart with the time that was left", async () => {
    const workspace = await publishThenRestart(10_000);
    await until(() => scheduledDelays().length === 1);
    // The first server's discover timer is cancelled at start; the new one has the discover delay.
    const [delay] = timers
      .filter((entry) => !entry.cancelled && !isDiscover(entry))
      .map((entry) => entry.ms);
    expect(delay).toBeGreaterThan(0);
    expect(delay).toBeLessThan(25_000);
    await tick();
    expect((await status(workspace.id)).watch.polledAt).toBeDefined();
  });

  it("starts a watch job for a watch from before the runner", async () => {
    const workspace = await publishThenRestart(10_000, () =>
      server.store.run("DELETE FROM core_jobs WHERE kind = 'github-pr.watch'"),
    );
    await until(() => scheduledDelays().length === 1);
    await tick();
    expect((await status(workspace.id)).watch.polledAt).toBeDefined();
  });
});
