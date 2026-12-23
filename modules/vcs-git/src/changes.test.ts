import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChangeOps, PublishOps } from "@pi-spore/mod-projects/server";
import type { Exec } from "@pi-spore/module-api";
import { exec } from "@pi-spore/server-core";
import type { ChangedFile, Project } from "@pi-spore/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGitPublish } from "./changes.js";
import { createGitProvider } from "./server.js";

let root: string;
let repo: string;
let changes: ChangeOps;
let publish: PublishOps;

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
    { cwd, encoding: "utf8" },
  );
}

const project = (): Project => ({
  id: "p",
  name: "p",
  slug: "p",
  path: repo,
  vcs: "git",
  traits: [],
  createdAt: 0,
});
const here = () => ({ path: repo });
const LIMITS = { maxLines: 1000, maxBytes: 100_000 };

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pi-spore-changes-")));
  repo = join(root, "repo");
  git(root, "init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(repo, "old.txt"), "moved\nfile\n");
  writeFileSync(join(repo, "gone.txt"), "bye\n");
  writeFileSync(join(repo, ".gitignore"), "secret.env\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const provider = createGitProvider(exec, join(root, "worktrees"));
  if (!provider.changes || !provider.publish) throw new Error("git has no changes or publish");
  changes = provider.changes;
  publish = provider.publish;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const summary = (files: ChangedFile[]) =>
  files.map((file) =>
    [
      file.status,
      file.oldPath ? `${file.oldPath}->${file.path}` : file.path,
      file.additions,
      file.deletions,
      file.binary,
    ].join(" "),
  );

describe("git changes", () => {
  it("lists uncommitted changes with counts: modified, renamed, deleted, new, and binary files", async () => {
    writeFileSync(join(repo, "a.txt"), "one\nTWO\nthree\nfour\n");
    git(repo, "mv", "old.txt", "new.txt");
    git(repo, "rm", "-q", "gone.txt");
    writeFileSync(join(repo, "fresh.txt"), "x\ny\n");
    writeFileSync(join(repo, "pic.bin"), Buffer.from([0, 1, 2, 0]));
    writeFileSync(join(repo, "secret.env"), "TOKEN=1\n");

    const { files, truncated } = await changes.files(here(), { kind: "uncommitted" }, 100);
    expect(truncated).toBe(false);
    expect(summary(files)).toEqual([
      "modified a.txt 2 1 false",
      "added fresh.txt 2 0 false",
      "deleted gone.txt 0 1 false",
      "renamed old.txt->new.txt 0 0 false",
      "added pic.bin 0 0 true",
    ]);
  });

  it("shows a file's hunks with line numbers on both sides", async () => {
    writeFileSync(join(repo, "a.txt"), "one\nTWO\nthree\nfour");
    const { files } = await changes.files(here(), { kind: "uncommitted" }, 100);
    const diff = await changes.diff(
      here(),
      { kind: "uncommitted" },
      files[0] as ChangedFile,
      LIMITS,
    );
    expect(diff.note).toBeUndefined();
    expect(diff.hunks).toEqual([
      {
        oldStart: 1,
        newStart: 1,
        section: "",
        lines: [
          { kind: "context", oldLine: 1, newLine: 1, text: "one" },
          { kind: "del", oldLine: 2, text: "two" },
          { kind: "add", newLine: 2, text: "TWO" },
          { kind: "context", oldLine: 3, newLine: 3, text: "three" },
          { kind: "add", newLine: 4, text: "four", noNewline: true },
        ],
      },
    ]);
  });

  it("shows a new untracked file as all added lines, and binary or large files as a note", async () => {
    writeFileSync(join(repo, "fresh.txt"), "x\ny\n");
    writeFileSync(join(repo, "pic.bin"), Buffer.from([0, 1, 2, 0]));
    const { files } = await changes.files(here(), { kind: "uncommitted" }, 100);
    const [fresh, pic] = files;

    const diff = await changes.diff(here(), { kind: "uncommitted" }, fresh as ChangedFile, LIMITS);
    expect(diff.hunks[0]?.lines).toEqual([
      { kind: "add", newLine: 1, text: "x" },
      { kind: "add", newLine: 2, text: "y" },
    ]);
    expect(
      (await changes.diff(here(), { kind: "uncommitted" }, pic as ChangedFile, LIMITS)).note,
    ).toBe("binary");
    expect(
      (
        await changes.diff(here(), { kind: "uncommitted" }, fresh as ChangedFile, {
          maxLines: 1,
          maxBytes: 100_000,
        })
      ).note,
    ).toBe("too_large");
    expect(
      (
        await changes.diff(here(), { kind: "uncommitted" }, fresh as ChangedFile, {
          maxLines: 100,
          maxBytes: 20,
        })
      ).note,
    ).toBe("too_large");
  });

  it("separates staged changes from the rest", async () => {
    writeFileSync(join(repo, "a.txt"), "one\nTWO\nthree\n");
    git(repo, "add", "a.txt");
    writeFileSync(join(repo, "gone.txt"), "changed\n");
    expect(summary((await changes.files(here(), { kind: "staged" }, 100)).files)).toEqual([
      "modified a.txt 1 1 false",
    ]);
  });

  it("shows every commit on the branch since its base, and one commit on its own", async () => {
    git(repo, "checkout", "-q", "-b", "work");
    writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\nfour\n");
    git(repo, "commit", "-q", "-am", "add four");
    writeFileSync(join(repo, "b.txt"), "b\n");
    git(repo, "add", "b.txt");
    git(repo, "commit", "-q", "-m", "add b");
    // A commit on main after the branch left it is not part of the branch's changes.
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "main.txt"), "m\n");
    git(repo, "add", "main.txt");
    git(repo, "commit", "-q", "-m", "on main");
    git(repo, "checkout", "-q", "work");

    const records = await changes.records(here(), "main", 50);
    expect(records.map((record) => record.subject)).toEqual(["add b", "add four"]);
    expect(records[0]).toMatchObject({ author: "Test", shortId: expect.any(String) });

    expect(
      summary((await changes.files(here(), { kind: "line", base: "main" }, 100)).files),
    ).toEqual(["modified a.txt 1 0 false", "added b.txt 1 0 false"]);
    const one = await changes.files(
      here(),
      { kind: "record", id: (records[1] as { id: string }).id },
      100,
    );
    expect(summary(one.files)).toEqual(["modified a.txt 1 0 false"]);

    // The first commit has no parent; it diffs against nothing.
    const first = git(repo, "rev-list", "--max-parents=0", "HEAD").trim();
    expect((await changes.files(here(), { kind: "record", id: first }, 100)).files).toHaveLength(4);
  });

  it("shows only the branch's own commits when the local base is behind its upstream", async () => {
    // pi-spore merges PRs on GitHub, so local main falls behind origin/main until the user pulls.
    const origin = join(root, "origin.git");
    git(root, "clone", "-q", "--bare", repo, origin);
    const local = join(root, "local");
    git(root, "clone", "-q", origin, local);
    const other = join(root, "other");
    git(root, "clone", "-q", origin, other);
    for (const name of ["merged1.txt", "merged2.txt"]) {
      writeFileSync(join(other, name), "x\n");
      git(other, "add", name);
      git(other, "commit", "-q", "-m", `merged ${name}`);
    }
    git(other, "push", "-q", "origin", "main");
    git(local, "fetch", "-q", "origin");
    const staleMain = git(local, "rev-parse", "main").trim();

    // A branch that caught up with origin/main, and one that still starts at the stale local main.
    const caughtUp = join(root, "caught-up");
    git(local, "worktree", "add", "-q", "-b", "work", caughtUp, "main");
    git(caughtUp, "merge", "-q", "--ff-only", "origin/main");
    writeFileSync(join(caughtUp, "mine.txt"), "mine\n");
    git(caughtUp, "add", "mine.txt");
    git(caughtUp, "commit", "-q", "-m", "mine");
    const stale = join(root, "stale");
    git(local, "worktree", "add", "-q", "-b", "old", stale, "main");
    writeFileSync(join(stale, "old.txt"), "changed\n");
    git(stale, "commit", "-q", "-am", "old work");
    expect(git(local, "rev-parse", "main").trim()).toBe(staleMain);

    for (const [path, subject, file] of [
      [caughtUp, "mine", "added mine.txt 1 0 false"],
      [stale, "old work", "modified old.txt 1 2 false"],
    ] as const) {
      const records = await changes.records({ path }, "main", 50);
      expect(records.map((record) => record.subject)).toEqual([subject]);
      const { files } = await changes.files({ path }, { kind: "line", base: "main" }, 100);
      expect(summary(files)).toEqual([file]);
    }
    // Reading the changes never moves the user's local main.
    expect(git(local, "rev-parse", "main").trim()).toBe(staleMain);
  });

  it("refuses a base or a commit id that is not a commit, and option-like names", async () => {
    await expect(changes.files(here(), { kind: "line", base: "nope" }, 100)).rejects.toMatchObject({
      code: "base_not_found",
    });
    await expect(
      changes.files(here(), { kind: "line", base: "--output=/tmp/x" }, 100),
    ).rejects.toMatchObject({ code: "base_not_found" });
    await expect(changes.files(here(), { kind: "record", id: "--all" }, 100)).rejects.toMatchObject(
      { code: "bad_record" },
    );
    await expect(
      changes.files(here(), { kind: "record", id: "deadbeef" }, 100),
    ).rejects.toMatchObject({ code: "record_not_found" });
  });

  it("refuses a review inventory when a Git path cannot be decoded losslessly", async () => {
    git(repo, "checkout", "-qb", "work");
    writeFileSync(Buffer.concat([Buffer.from(`${repo}/asset-`), Buffer.from([0xff])]), "x");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "asset");
    await expect(changes.comparison?.(here(), "main")).rejects.toThrow("ambiguous");
  });

  it("cuts the file list at the limit and says so", async () => {
    for (const name of ["f1", "f2", "f3"]) writeFileSync(join(repo, name), "x\n");
    const { files, truncated } = await changes.files(here(), { kind: "uncommitted" }, 2);
    expect(files).toHaveLength(2);
    expect(truncated).toBe(true);
  });

  it("finds the default base from origin's HEAD, else main", async () => {
    expect(await changes.defaultBase(project())).toBe("main");
    const clone = join(root, "clone");
    git(root, "clone", "-q", repo, clone);
    git(clone, "branch", "-q", "-m", "main", "local-only");
    repo = clone;
    expect(await changes.defaultBase(project())).toBe("origin/main");
  });
});

describe("git publish", () => {
  it("pushes the branch to origin with an upstream, and never forces a rejected push", async () => {
    const origin = join(root, "origin.git");
    git(root, "init", "-q", "--bare", origin);
    git(repo, "remote", "add", "origin", origin);
    git(repo, "checkout", "-q", "-b", "work");
    writeFileSync(join(repo, "a.txt"), "pushed\n");
    git(repo, "commit", "-q", "-am", "work");

    expect(await publish.push(here(), "work")).toEqual({ remote: "origin" });
    expect(git(origin, "rev-parse", "work").trim()).toBe(git(repo, "rev-parse", "HEAD").trim());
    expect(git(repo, "rev-parse", "--abbrev-ref", "work@{upstream}").trim()).toBe("origin/work");

    // Someone else's commit on the remote branch: a plain push is rejected and the remote keeps it.
    const other = join(root, "other");
    git(root, "clone", "-q", "-b", "work", origin, other);
    writeFileSync(join(other, "theirs.txt"), "theirs\n");
    git(other, "add", ".");
    git(other, "commit", "-q", "-m", "theirs");
    git(other, "push", "-q", "origin", "work");
    const theirs = git(origin, "rev-parse", "work").trim();
    git(repo, "commit", "-q", "--amend", "-m", "rewritten");

    await expect(publish.push(here(), "work")).rejects.toMatchObject({ code: "push_failed" });
    expect(git(origin, "rev-parse", "work").trim()).toBe(theirs);
  });

  it("pushes only the pinned commit even if the branch advances, and sets its upstream", async () => {
    const origin = join(root, "origin.git");
    git(root, "init", "-q", "--bare", origin);
    git(repo, "remote", "add", "origin", origin);
    git(repo, "checkout", "-q", "-b", "work");
    const approved = git(repo, "rev-parse", "HEAD").trim();
    git(repo, "commit", "--allow-empty", "-qm", "later");
    await publish.push(here(), "work", approved);
    expect(git(origin, "rev-parse", "work").trim()).toBe(approved);
    expect(git(repo, "rev-parse", "--abbrev-ref", "work@{upstream}").trim()).toBe("origin/work");
  });

  function reviewedPush() {
    const origin = join(root, "origin.git");
    git(root, "init", "-q", "--bare", origin);
    const repository = "github.com/example/game";
    const url = `https://${repository}.git`;
    git(repo, "remote", "add", "origin", url);
    const baseId = git(repo, "rev-parse", "main").trim();
    git(repo, "checkout", "-qb", "work");
    git(repo, "commit", "--allow-empty", "-qm", "reviewed");
    const headId = git(repo, "rev-parse", "HEAD").trim();
    // Substitute only the transport at launch. Git still parses the push and writes its own porcelain.
    const local = (async (command, args, options) =>
      exec(
        command,
        args.map((arg) => (arg === url ? origin : arg)),
        {
          ...options,
          env: { ...options.env, GIT_ALLOW_PROTOCOL: "file", SPORE_PUSH_URL: origin },
        },
      )) as Exec;
    const target = { repository, line: "work", baseId, headId, from: baseId };
    const prepare = async (expectedPriorHeadId?: string) => {
      const send = await createGitPublish(local).prepareReviewedPush(
        repo,
        expectedPriorHeadId === undefined ? target : { ...target, expectedPriorHeadId },
      );
      return (submit: () => void) => send(async () => {}, submit);
    };
    return { origin, baseId, headId, prepare };
  }

  it("pins the reviewed commit and rejects up-to-date and fast-forward pushes as branch creation", async () => {
    const { origin, baseId, headId, prepare } = reviewedPush();
    const send = await prepare();
    git(repo, "commit", "--allow-empty", "-qm", "later");
    await send(() => {});
    expect(git(origin, "show-ref").trim()).toBe(`${headId} refs/heads/work`);
    await expect(send(() => {})).rejects.toMatchObject({ code: "push_failed" });

    git(origin, "update-ref", "refs/heads/work", baseId);
    await expect(send(() => {})).rejects.toMatchObject({ code: "push_failed" });
    expect(git(origin, "rev-parse", "work").trim()).toBe(baseId);
  });

  it("fast-forwards only from the trusted prior head advertised for the branch", async () => {
    const { origin, baseId, headId, prepare } = reviewedPush();
    const update = await prepare(baseId);
    await expect(update(() => {})).rejects.toMatchObject({ code: "push_failed" });
    expect(git(origin, "for-each-ref")).toBe("");
    git(repo, "push", "-q", origin, "main:work");
    const mismatched = await prepare(headId);
    await expect(mismatched(() => {})).rejects.toMatchObject({ code: "push_failed" });
    expect(git(origin, "rev-parse", "work").trim()).toBe(baseId);
    await update(() => {});
    expect(git(origin, "rev-parse", "work").trim()).toBe(headId);
  });

  it("refuses URL rewrites both after preparation and at Git launch", async () => {
    const { origin, prepare } = reviewedPush();
    const other = join(root, "other.git");
    git(root, "init", "-q", "--bare", other);
    const send = await prepare();
    const redirect = () => git(repo, "config", `url.${other}.insteadOf`, origin);
    redirect();
    let submitted = false;
    await expect(
      send(() => {
        submitted = true;
      }),
    ).rejects.toMatchObject({ code: "push_failed" });
    expect(submitted).toBe(false);
    git(repo, "config", "--unset", `url.${other}.insteadOf`);
    await expect(
      send(() => {
        redirect();
        git(repo, "config", "hook.pre-push.enabled", "false");
      }),
    ).rejects.toMatchObject({ code: "push_failed" });
    expect(git(other, "for-each-ref")).toBe("");
    expect(git(origin, "for-each-ref")).toBe("");
  });

  it("refuses to displace a custom pre-push hook installed after preparation", async () => {
    const { origin, prepare } = reviewedPush();
    const send = await prepare();
    git(repo, "config", "core.hooksPath", "project hooks");
    const hooks = join(repo, "project hooks");
    mkdirSync(hooks);
    writeFileSync(join(hooks, "pre-push"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    let dispatched = false;
    await expect(
      send(() => {
        dispatched = true;
      }),
    ).rejects.toMatchObject({ code: "push_failed" });
    expect(dispatched).toBe(false);
    expect(git(origin, "for-each-ref")).toBe("");
  });

  it("says when there is no remote", async () => {
    await expect(publish.push(here(), "main")).rejects.toMatchObject({ code: "no_remote" });
  });
});
