import { constants, lstatSync } from "node:fs";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { ChangeOps, PublishOps, WorkspaceLocation } from "@pi-spore/mod-projects/server";
import { ApiError, type Exec, type ReviewedPushOps } from "@pi-spore/module-api";
import { readFileInside } from "@pi-spore/module-api/node";
import {
  ChangeComparison,
  type ChangedFile,
  ChangeRecord,
  type ChangeScope,
  type ChangeStatus,
  type DiffHunk,
  type DiffLine,
  FileDiff,
  GitRemoteName,
  PublicationInspection,
  parse,
} from "@pi-spore/shared";

/** Flags for every diff: no color, no user diff drivers, renames found. Output then has one fixed format. */
export const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "-M"] as const;

const MIB = 1024 * 1024;
const formatMib = (bytes: number) => `${(bytes / MIB).toFixed(1)} MiB`;

/** Untracked files are diffed one process each; this many run at once. */
const UNTRACKED_CONCURRENCY = 8;

type Run = (cwd: string, args: readonly string[], okCodes?: readonly number[]) => Promise<string>;

function runner(exec: Exec): Run {
  return async (cwd, args, okCodes = [0]) => {
    const result = await exec("git", args, {
      cwd,
      timeoutMs: 120_000,
      env: { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    });
    if (!okCodes.includes(result.code)) {
      const message = result.stderr.trim() || result.stdout.trim() || `git ${args[0]} failed`;
      throw new ApiError(422, "git_failed", `git ${args.join(" ")}: ${message}`);
    }
    return result.stdout;
  };
}

/** A commit id, or undefined when the name is not one. `--end-of-options` keeps a name like `--foo` a name. */
async function resolveCommit(exec: Exec, cwd: string, name: string): Promise<string | undefined> {
  const result = await exec(
    "git",
    ["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`],
    { cwd, timeoutMs: 30_000 },
  );
  return result.code === 0 ? result.stdout.trim() : undefined;
}

/** The tree with nothing in it, to diff against when there is no commit (the first commit, a new repo). */
async function emptyTree(run: Run, cwd: string): Promise<string> {
  return (await run(cwd, ["hash-object", "-t", "tree", "/dev/null"])).trim();
}

/** Splits `-z` output into its fields; the output ends with a NUL. */
function fields(output: string): string[] {
  const parts = output.split("\0");
  if (parts.at(-1) === "") parts.pop();
  return parts;
}

function statusOf(letter: string): ChangeStatus {
  switch (letter[0]) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    // T (type change) and M read as modified.
    case "M":
    case "T":
      return "modified";
    default:
      throw new Error(`git diff --name-status gave an unknown status "${letter}"`);
  }
}

interface Counts {
  additions: number;
  deletions: number;
  binary: boolean;
}

/** `--numstat -z`: `A\tD\tpath\0`, or `A\tD\t\0old\0new\0` for a rename. Binary files count `-`. */
function parseNumstat(output: string): Map<string, Counts> {
  const counts = new Map<string, Counts>();
  const parts = fields(output);
  for (let i = 0; i < parts.length; i++) {
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(parts[i] as string);
    if (!match) throw new Error(`git diff --numstat gave a line it cannot read: ${parts[i]}`);
    let path = match[3] as string;
    if (path === "") {
      i += 2;
      path = parts[i] as string;
      if (path === undefined) throw new Error("git diff --numstat ended inside a rename");
    }
    const binary = match[1] === "-";
    counts.set(path, {
      additions: binary ? 0 : Number(match[1]),
      deletions: binary ? 0 : Number(match[2]),
      binary,
    });
  }
  return counts;
}

/** `--name-status -z`: `X\0path\0`, or `R<score>\0old\0new\0`. */
function parseNameStatus(
  output: string,
): { status: ChangeStatus; path: string; oldPath?: string }[] {
  const parts = fields(output);
  const entries: { status: ChangeStatus; path: string; oldPath?: string }[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const status = statusOf(parts[i] as string);
    const path = parts[i + 1];
    if (path === undefined) throw new Error("git diff --name-status ended without a path");
    if (status === "renamed") {
      const to = parts[i + 2];
      if (to === undefined) throw new Error("git diff --name-status ended inside a rename");
      entries.push({ status, path: to, oldPath: path });
      i++;
    } else entries.push({ status, path });
  }
  return entries;
}

const RAW =
  /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]{40}(?:[0-9a-f]{24})? [0-9a-f]{40}(?:[0-9a-f]{24})? (A|D|M|T|R\d{3})$/;

const incomplete = () => new Error("Incomplete or ambiguous Git review inventory");

export function rawFiles(raw: string) {
  if (raw && (!raw.endsWith("\0") || raw.includes("\ufffd"))) throw incomplete();
  const parts = fields(raw);
  const files = [];
  for (let i = 0; i < parts.length; ) {
    const header = RAW.exec(parts[i++] as string);
    if (!header) throw incomplete();
    const [, oldMode, newMode, letter] = header;
    const status = statusOf(letter as string);
    const oldPath = status === "renamed" ? parts[i++] : undefined;
    const path = parts[i++];
    if (!path || (status === "renamed" && !oldPath)) throw incomplete();
    files.push({ path, ...(oldPath && { oldPath }), status, oldMode, newMode });
  }
  return files;
}

function comparisonFiles(raw: string, numbers: string) {
  if (numbers && (!numbers.endsWith("\0") || numbers.includes("\ufffd"))) throw incomplete();
  const counts = parseNumstat(numbers);
  const files = [];
  for (const file of rawFiles(raw)) {
    const count = counts.get(file.path);
    if (!count) throw incomplete();
    counts.delete(file.path);
    files.push({ ...file, ...count });
  }
  if (counts.size) throw incomplete();
  return files;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

/** Lines before the first hunk of a one-file `git diff` are headers. */
function parsePatch(file: ChangedFile, patch: string): FileDiff {
  const modeHeaders: string[] = [];
  const hunks: DiffHunk[] = [];
  let hunk: DiffHunk | undefined;
  let oldLine = 0;
  let newLine = 0;
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const text of lines) {
    if (text.startsWith("@@")) {
      const match = HUNK_HEADER.exec(text);
      if (!match) throw new Error(`git diff gave a hunk header it cannot read: ${text}`);
      oldLine = Number(match[1]);
      newLine = Number(match[3]);
      hunk = { oldStart: oldLine, newStart: newLine, section: match[5] ?? "", lines: [] };
      hunks.push(hunk);
      continue;
    }
    if (!hunk) {
      if (/^(old|new|new file|deleted file) mode /.test(text)) modeHeaders.push(text);
      continue;
    }
    const marker = text[0];
    const body = text.slice(1);
    let line: DiffLine;
    if (marker === " ")
      line = { kind: "context", oldLine: oldLine++, newLine: newLine++, text: body };
    else if (marker === "+") line = { kind: "add", newLine: newLine++, text: body };
    else if (marker === "-") line = { kind: "del", oldLine: oldLine++, text: body };
    else if (marker === "\\") {
      const last = hunk.lines.at(-1);
      if (last) last.noNewline = true;
      continue;
    } else throw new Error(`git diff gave a line it cannot read: ${text.slice(0, 80)}`);
    hunk.lines.push(line);
  }
  return parse(
    FileDiff,
    { file, hunks, ...(modeHeaders.length ? { modeHeaders } : {}) },
    "git diff",
  );
}

/** Runs `work` over `items`, `limit` at a time, keeping the order. */
async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index] as T);
    }
  };
  const lanes: Promise<void>[] = [];
  for (let i = 0; i < Math.min(limit, items.length); i++) lanes.push(lane());
  await Promise.all(lanes);
  return results;
}

export function createGitChanges(exec: Exec): ChangeOps & {
  lineRevisions(path: string, base: string): Promise<{ old: string | undefined; new?: string }>;
} {
  const run = runner(exec);

  /** The commit HEAD points at, or undefined in a repo with no commits yet. */
  const head = async (cwd: string) => resolveCommit(exec, cwd, "HEAD");

  const baseCommit = async (cwd: string, base: string): Promise<string> => {
    const commit = await resolveCommit(exec, cwd, base);
    if (!commit)
      throw new ApiError(409, "base_not_found", `The base "${base}" is not a commit here`);
    return commit;
  };

  /**
   * The base commit, and its upstream commit too when it has one. Local main falls behind origin/main
   * while PRs merge on GitHub, so the local base alone is a stale fork point, and commits the
   * line already took from the upstream are not the line's own work. Both lookups can miss: a base given
   * as a sha, or a base that is already `origin/main`.
   */
  const baseCommits = async (cwd: string, base: string): Promise<[string, ...string[]]> => {
    const commit = await baseCommit(cwd, base);
    const upstream =
      (await resolveCommit(exec, cwd, `${base}@{upstream}`)) ??
      (await resolveCommit(exec, cwd, `refs/remotes/origin/${base}`));
    return upstream && upstream !== commit ? [commit, upstream] : [commit];
  };

  const recordCommit = async (cwd: string, id: string): Promise<string> => {
    if (!/^[0-9a-f]{4,64}$/i.test(id)) {
      throw new ApiError(400, "bad_record", `"${id}" is not a commit id`);
    }
    const commit = await resolveCommit(exec, cwd, id);
    if (!commit) throw new ApiError(404, "record_not_found", `No commit ${id}`);
    return commit;
  };

  /**
   * The two sides of a scope. `old` is undefined for the empty tree (no commit before it). `new` is undefined for
   * the working tree (`uncommitted`) and the index (`staged`).
   */
  const scopeRevs = async (
    cwd: string,
    scope: ChangeScope,
    uniqueFork = false,
  ): Promise<{ old: string | undefined; new?: string }> => {
    switch (scope.kind) {
      case "uncommitted":
      case "staged":
        return { old: await head(cwd) };
      case "line": {
        const [base, ...otherBases] = await baseCommits(cwd, scope.base);
        const tip = await head(cwd);
        if (!tip) return { old: base, new: base };
        // Given more than two commits, git returns the merge base of the first and a hypothetical merge of
        // the rest, so a newer upstream base beats the stale local one.
        const args = ["merge-base", ...(uniqueFork ? ["--all"] : []), tip, base, ...otherBases];
        const fork = (await run(cwd, args, [0, 1])).trim();
        if (fork.includes("\n")) throw new Error("Ambiguous PR comparison: multiple merge bases");
        if (!fork) {
          throw new ApiError(
            409,
            "no_common_base",
            `The branch shares no history with "${scope.base}"`,
          );
        }
        return { old: fork, new: tip };
      }
      case "record": {
        const commit = await recordCommit(cwd, scope.id);
        return { old: await resolveCommit(exec, cwd, `${commit}^`), new: commit };
      }
    }
  };

  /** The `git diff` arguments that select a scope, before the flags and paths. */
  const scopeArgs = async (cwd: string, scope: ChangeScope): Promise<string[]> => {
    const revs = await scopeRevs(cwd, scope);
    return [
      "diff",
      ...(scope.kind === "staged" ? ["--cached"] : []),
      revs.old ?? (await emptyTree(run, cwd)),
      ...(revs.new ? [revs.new] : []),
    ];
  };

  const untracked = async (cwd: string, paths: readonly string[] = []): Promise<string[]> =>
    fields(
      await run(cwd, [
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
        ...(paths.length ? ["--", ...paths] : []),
      ]),
    ).filter((path) => !path.endsWith("/"));

  /** A new file against nothing. `git diff --no-index` exits 1 when the sides differ. */
  const noIndex = (cwd: string, extra: readonly string[], path: string) =>
    run(cwd, ["diff", "--no-index", ...DIFF_FLAGS, ...extra, "--", "/dev/null", path], [0, 1]);

  return {
    scopes: ["uncommitted", "staged", "line", "record"],
    lineRevisions: (path, base) => scopeRevs(path, { kind: "line", base }, true),

    async defaultBase(project) {
      const cwd = project.path;
      const remoteHead = await exec(
        "git",
        ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
        { cwd, timeoutMs: 30_000 },
      );
      const candidates: string[] = [];
      if (remoteHead.code === 0) {
        const remote = remoteHead.stdout.trim();
        candidates.push(remote.replace(/^origin\//, ""), remote);
      }
      candidates.push("main", "master");
      for (const candidate of candidates) {
        if (await resolveCommit(exec, cwd, candidate)) return candidate;
      }
      return undefined;
    },

    head: (location) => head(location.path),

    async records(location, base, limit) {
      const cwd = location.path;
      const tip = await head(cwd);
      if (!tip) return [];
      const exclude: string[] = base
        ? (await baseCommits(cwd, base)).map((commit) => `^${commit}`)
        : [];
      const output = await run(cwd, [
        "log",
        "--no-color",
        `--max-count=${limit}`,
        "--format=%H%x1f%h%x1f%an%x1f%at%x1f%s%x1e",
        tip,
        ...exclude,
      ]);
      return output
        .split("\x1e")
        .map((entry) => entry.replace(/^\n/, ""))
        .filter((entry) => entry !== "")
        .map((entry) => {
          const [id, shortId, author, at, ...subject] = entry.split("\x1f");
          return parse(
            ChangeRecord,
            { id, shortId, author, at: Number(at) * 1000, subject: subject.join("\x1f") },
            "git log record",
          );
        });
    },

    async files(location, scope, limit) {
      const cwd = location.path;
      const args = await scopeArgs(cwd, scope);
      const [names, numbers] = await Promise.all([
        run(cwd, [...args, ...DIFF_FLAGS, "--name-status", "-z"]),
        run(cwd, [...args, ...DIFF_FLAGS, "--numstat", "-z"]),
      ]);
      const counts = parseNumstat(numbers);
      const files: ChangedFile[] = parseNameStatus(names).map((entry) => {
        const count = counts.get(entry.path);
        if (!count) throw new Error(`git diff --numstat has no line for ${entry.path}`);
        return { ...entry, ...count };
      });
      if (scope.kind === "uncommitted") {
        const fresh = (await untracked(cwd)).slice(0, Math.max(0, limit + 1 - files.length));
        const added = await mapLimited(fresh, UNTRACKED_CONCURRENCY, async (path) => {
          const [count] = [...parseNumstat(await noIndex(cwd, ["--numstat", "-z"], path)).values()];
          return {
            path,
            status: "added" as const,
            ...(count ?? { additions: 0, deletions: 0, binary: false }),
          };
        });
        files.push(...added);
        files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      }
      return { files: files.slice(0, limit), truncated: files.length > limit };
    },

    async comparison({ path }, base) {
      const { old: from, new: to } = await scopeRevs(path, { kind: "line", base }, true);
      if (!from || !to) throw new Error("Missing PR comparison revision");
      const args = ["diff", from, to, ...DIFF_FLAGS, "--ignore-submodules=none", "-z"];
      const [raw, numbers] = await Promise.all([
        run(path, [...args, "--raw", "--no-abbrev", "--"]),
        run(path, [...args, "--numstat", "--"]),
      ]);
      return parse(
        ChangeComparison,
        { from, to, files: comparisonFiles(raw, numbers) },
        "git diff",
      );
    },

    async diff(location, scope, file, limits) {
      const omitted = (note: NonNullable<FileDiff["note"]>): FileDiff => ({
        file,
        hunks: [],
        note,
      });
      if (file.binary) return omitted("binary");
      if (file.additions + file.deletions > limits.maxLines) return omitted("too_large");
      const cwd = location.path;
      const isNew =
        "kind" in scope &&
        scope.kind === "uncommitted" &&
        file.status === "added" &&
        (await untracked(cwd, [file.path])).includes(file.path);
      const patch = isNew
        ? await noIndex(cwd, [], file.path)
        : await run(cwd, [
            ...("kind" in scope
              ? await scopeArgs(cwd, scope)
              : [
                  "--literal-pathspecs",
                  "diff",
                  scope.from,
                  scope.to,
                  "--ignore-submodules=none",
                  "--submodule=short",
                ]),
            ...DIFF_FLAGS,
            "--",
            ...(file.oldPath ? [file.oldPath] : []),
            file.path,
          ]);
      if (Buffer.byteLength(patch) > limits.maxBytes) return omitted("too_large");
      if (/^Binary files .* differ$/m.test(patch) && !patch.includes("\n@@")) {
        return omitted("binary");
      }
      return parsePatch(file, patch);
    },

    async content(location, scope, file, side, maxBytes) {
      const missing = () =>
        new ApiError(404, "side_missing", `${file.path} has no ${side} side in this scope`);
      if (side === "old" ? file.status === "added" : file.status === "deleted") throw missing();
      const cwd = location.path;
      if (side === "new" && scope.kind === "uncommitted") {
        return (await readFileInside(join(cwd, file.path), [cwd], maxBytes)).bytes;
      }
      const revs = await scopeRevs(cwd, scope);
      // The index for `staged`: `:<path>` names its blob.
      const rev = side === "old" ? revs.old : (revs.new ?? "");
      if (rev === undefined) throw missing();
      const object = `${rev}:${side === "old" ? (file.oldPath ?? file.path) : file.path}`;
      const options = { cwd, timeoutMs: 120_000, env: { GIT_OPTIONAL_LOCKS: "0" } };
      const size = await exec("git", ["cat-file", "-s", object], options);
      if (size.code !== 0) throw missing();
      const bytes = Number(size.stdout.trim());
      if (bytes > maxBytes) {
        throw new ApiError(
          413,
          "file_too_large",
          `The file is ${formatMib(bytes)}; the limit is ${formatMib(maxBytes)}`,
        );
      }
      const blob = await exec("git", ["cat-file", "blob", object], {
        ...options,
        encoding: "buffer",
      });
      if (blob.code !== 0) {
        throw new ApiError(422, "git_failed", `git cat-file blob ${object}: ${blob.stderr}`);
      }
      return blob.stdout;
    },
  };
}

// Compare the whole input: Git must propose exactly one update, including the advertised old OID.
const PRE_PUSH = `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv[3] !== process.env.SPORE_PUSH_URL ||
    !fs.readFileSync(0).equals(Buffer.from(process.env.SPORE_PUSH_UPDATE))) process.exit(1);
fs.writeFileSync(process.argv[1] + '.ok', '', { flag: 'wx' });
`;

async function installPushGuard(run: Run, cwd: string, hook: string) {
  await writeFile(hook, PRE_PUSH, { mode: 0o700 });
  // Git silently ignores a hook it cannot execute, including on a noexec mount.
  await access(hook, constants.X_OK);
  const events = await run(
    cwd,
    ["config", "--name-only", "--get-regexp", "^hook\\..*\\.event$", "^pre-push$"],
    [0, 1],
  );
  const enabled = await run(cwd, ["config", "--bool", "--get", "hook.pre-push.enabled"], [0, 1]);
  const path = await run(cwd, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "hooks/pre-push",
  ]);
  if (
    events ||
    (enabled && enabled !== "true\n") ||
    !isAbsolute(path) ||
    !path.endsWith("/pre-push\n") ||
    path.includes("\uFFFD") ||
    lstatSync(path.slice(0, -1), { throwIfNoEntry: false })
  )
    throw new Error("Cannot reserve the pre-push hook");
}

function confirmsPush(stdout: string, refspec: string, head: string, prior?: string) {
  const row = /^To [^\n]+\n([^\n]+)\nDone\n$/.exec(stdout)?.[1];
  if (!prior) return row === `*\t${refspec}\t[new branch]`;
  const prefix = ` \t${refspec}\t`;
  if (!row?.startsWith(prefix)) return false;
  const range = /^([0-9a-f]{4,40})\.\.([0-9a-f]{4,40})$/.exec(row.slice(prefix.length));
  return range?.[1] && range[2] && prior.startsWith(range[1]) && head.startsWith(range[2]);
}

/** Pushes a branch to its remote without force: a rejected push is an error, never a rewrite. */
export function createGitPublish(exec: Exec): PublishOps & ReviewedPushOps {
  const run = runner(exec);
  async function destination(cwd: string, line?: string) {
    const remote = parse(
      GitRemoteName,
      (await run(cwd, ["remote"])).replace(/\n$/, ""),
      "publication remote",
    );
    const keys = ["remote.pushDefault"];
    if (line) keys.push(`branch.${line}.remote`, `branch.${line}.pushRemote`);
    for (const key of keys) {
      const configured = await run(cwd, ["config", "--get-all", key], [0, 1]);
      if (configured && configured !== `${remote}\n`) throw new Error("Ambiguous remote");
    }
    // A literal push URL can itself be rewritten a second time by Git.
    const rewrites = await run(
      cwd,
      ["config", "--name-only", "--get-regexp", "^url\\..*\\.(push)?insteadof$"],
      [0, 1],
    );
    if (rewrites) throw new Error("Cannot verify rewritten URLs");
    const address = async (...flags: string[]) => {
      const output = await run(cwd, ["remote", "get-url", "--all", ...flags, remote]);
      const url = output.slice(0, -1);
      const match =
        /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^\s]+)$/.exec(
          url,
        );
      if (!output.endsWith("\n") || !match?.[1]) throw new Error("Expected one GitHub URL");
      const repository = parse(
        PublicationInspection.properties.repository,
        `github.com/${match[1].replace(/\.git$/, "")}`,
        "GitHub repository",
      );
      return { url, repository };
    };
    const fetch = await address();
    const push = await address("--push");
    if (fetch.repository !== push.repository) throw new Error("Push and fetch repositories differ");
    return push;
  }
  return {
    async publicationRepository(cwd) {
      return (await destination(cwd)).repository;
    },
    async prepareReviewedPush(
      cwd,
      { repository, line, headId, baseId, from, expectedPriorHeadId },
    ) {
      const branch = `refs/heads/${line}`;
      const invalid = () =>
        new ApiError(
          409,
          "publication_target",
          "Cannot verify a single Git push destination and reviewed branch for this repository",
        );
      let pushUrl: string;
      try {
        if (expectedPriorHeadId !== undefined)
          parse(PublicationInspection.properties.headId, expectedPriorHeadId, "prior branch head");
        const git = (...args: string[]) => run(cwd, args);
        const push = await destination(cwd, line);
        if (push.repository !== repository) throw invalid();
        pushUrl = push.url;
        if (
          (await git("symbolic-ref", "HEAD")) !== `${branch}\n` ||
          (await git("rev-parse", "--verify", branch)) !== `${headId}\n` ||
          (await git("--no-replace-objects", "merge-base", "--all", baseId, headId)) !==
            `${from}\n` ||
          (await git("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"))
        )
          throw invalid();
      } catch {
        throw invalid();
      }
      return async (verify, submit) => {
        const failed = () => {
          throw new ApiError(409, "push_failed", "Reviewed push failed or could not be confirmed");
        };
        const hooks = await mkdtemp(resolve(tmpdir(), "spore-push-")).catch(failed);
        try {
          const hook = join(hooks, "pre-push");
          await installPushGuard(run, cwd, hook).catch(failed);
          const refspec = `${headId}:${branch}`;
          const old = expectedPriorHeadId ?? "0".repeat(headId.length);
          if ((await destination(cwd, line).catch(failed)).url !== pushUrl) failed();
          await verify();
          submit();
          const result = await exec(
            "git",
            [
              "--no-replace-objects",
              "-c",
              `core.hooksPath=${hooks}`,
              "-c",
              "hook.pre-push.enabled=true",
              "push",
              "--verify",
              "--porcelain",
              "--no-follow-tags",
              "--recurse-submodules=no",
              "--",
              pushUrl,
              refspec,
            ],
            {
              cwd,
              timeoutMs: 300_000,
              env: {
                GIT_TERMINAL_PROMPT: "0",
                LC_ALL: "C",
                SPORE_PUSH_URL: pushUrl,
                SPORE_PUSH_UPDATE: `${headId} ${headId} ${branch} ${old}\n`,
              },
            },
          ).catch(failed);
          if (
            result.code !== 0 ||
            !confirmsPush(result.stdout, refspec, headId, expectedPriorHeadId)
          )
            failed();
          await access(`${hook}.ok`).catch(failed);
        } finally {
          await rm(hooks, { recursive: true, force: true }).catch(failed);
        }
      };
    },
    async push(location: WorkspaceLocation, line: string, pinnedHeadId?: string) {
      const cwd = location.path;
      const configured = await exec("git", ["config", "--get", `branch.${line}.remote`], {
        cwd,
        timeoutMs: 30_000,
      });
      let remote = configured.code === 0 ? configured.stdout.trim() : "";
      if (!remote) {
        const remotes = (await run(cwd, ["remote"])).split("\n").filter(Boolean);
        if (remotes.includes("origin")) remote = "origin";
        else if (remotes.length === 1) remote = remotes[0] as string;
        else if (remotes.length === 0) {
          throw new ApiError(409, "no_remote", "The repository has no remote to push to");
        } else {
          throw new ApiError(
            409,
            "no_remote",
            `The repository has several remotes and none is "origin": ${remotes.join(", ")}`,
          );
        }
      }
      const branch = `refs/heads/${line}`;
      const result = await exec(
        "git",
        ["push", "--porcelain", "--set-upstream", remote, `${pinnedHeadId ?? branch}:${branch}`],
        { cwd, timeoutMs: 300_000, env: { GIT_TERMINAL_PROMPT: "0" } },
      );
      if (result.code !== 0) {
        const message = result.stderr.trim() || result.stdout.trim();
        throw new ApiError(409, "push_failed", `git push to ${remote} failed: ${message}`);
      }
      // Git cannot infer the local branch for --set-upstream from a commit refspec.
      if (pinnedHeadId) {
        await run(cwd, ["config", `branch.${line}.remote`, remote]);
        await run(cwd, ["config", "--replace-all", `branch.${line}.merge`, branch]);
      }
      return { remote };
    },
  };
}
