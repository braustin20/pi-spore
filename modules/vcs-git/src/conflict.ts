import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { VcsProvider } from "@pi-spore/mod-projects/server";
import { ApiError, type Exec } from "@pi-spore/module-api";
import { ChangeComparison, parse } from "@pi-spore/shared";
import { identity as checkoutIdentity } from "./evidence.js";

const operations = new Set([
  "MERGE_HEAD",
  "MERGE_AUTOSTASH",
  "NOTES_MERGE_PARTIAL",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "REBASE_HEAD",
  "BISECT_START",
  "rebase-apply",
  "rebase-merge",
  "sequencer",
  "index.lock",
]);

export function createGitConflictVerifier(exec: Exec): NonNullable<VcsProvider["verifyConflict"]> {
  return async (project, { path, line }, revision, published, result, options = {}) => {
    const legacy = options.legacy;
    const allowFetch = options.allowFetch ?? true;
    const refused = (reason: string) => new ApiError(409, "conflict_checkout", reason);
    try {
      if (legacy) {
        if (
          !Number.isSafeInteger(legacy.createdAt) ||
          !Number.isSafeInteger(legacy.migrationAt) ||
          legacy.createdAt < 1 ||
          legacy.createdAt >= legacy.migrationAt ||
          !legacy.fingerprint
        )
          throw refused("Legacy ownership evidence is absent or inconsistent");
        const root = await lstat(path, { bigint: true });
        const markerPath = join(path, ".git");
        const marker = await lstat(markerPath, { bigint: true });
        const commonPath = join(project.path, ".git");
        const commonStat = await lstat(commonPath, { bigint: true });
        const birthIsUsable = (stat: typeof root) =>
          stat.birthtimeNs > 0n &&
          stat.birthtimeMs > 0n &&
          stat.birthtimeMs === stat.birthtimeNs / 1_000_000n &&
          Number.isSafeInteger(Number(stat.birthtimeMs)) &&
          Number(stat.birthtimeMs) <= legacy.createdAt;
        if (
          !root.isDirectory() ||
          !commonStat.isDirectory() ||
          (await realpath(commonPath)) !== commonPath ||
          !marker.isFile() ||
          marker.nlink !== 1n ||
          !birthIsUsable(root) ||
          !birthIsUsable(marker) ||
          (await realpath(path)) !== path ||
          (await realpath(project.path)) !== project.path ||
          (await realpath(markerPath)) !== markerPath ||
          checkoutIdentity(path) !== legacy.fingerprint
        )
          throw refused("Legacy checkout ownership evidence is inconsistent");
      }

      const run = (args: string[]) =>
        exec("git", ["--no-lazy-fetch", "--no-replace-objects", ...args], {
          cwd: path,
          env: { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
        });
      const git = async (...args: string[]) => {
        const result = await run(args);
        if (result.code !== 0 || (args[0] === "status" && result.stderr))
          throw refused(`Cannot verify conflict target: git ${args[0]} failed`);
        return result.stdout;
      };
      const common = join(project.path, ".git");
      const admin = (await git("rev-parse", "--absolute-git-dir")).trimEnd();
      if (
        !line ||
        dirname(admin) !== join(common, "worktrees") ||
        (await realpath(admin)) !== admin ||
        (await git(
          "rev-parse",
          "--path-format=absolute",
          "--show-toplevel",
          "--git-common-dir",
        )) !== `${path}\n${common}\n`
      )
        throw refused("Expected a linked worktree of this project");
      if (legacy) {
        const markerPath = join(path, ".git");
        const backlink = join(admin, "gitdir");
        const backlinkStat = await lstat(backlink, { bigint: true });
        if (
          !backlinkStat.isFile() ||
          backlinkStat.nlink !== 1n ||
          (await realpath(backlink)) !== backlink ||
          (await readFile(markerPath, "utf8")) !== `gitdir: ${admin}\n` ||
          (await readFile(backlink, "utf8")) !== `${markerPath}\n`
        )
          throw refused("Expected a linked worktree with matching backlinks");
      }

      const branch = `refs/heads/${line}`;
      if (published) {
        const { base, baseOid, headOid } = published;
        const remotes = (await git("remote")).split("\n").filter(Boolean);
        const configured = await run(["config", "--get-all", `branch.${line}.remote`]);
        const remote =
          configured.code === 0
            ? configured.stdout.trimEnd()
            : configured.code === 1 && remotes.length === 1
              ? remotes[0]
              : undefined;
        if (!remote || !remotes.includes(remote) || !/^[\w.][\w.-]*$/.test(remote))
          throw refused("Cannot identify the PR branch's remote");
        if (legacy) {
          const urls = await run(["remote", "get-url", "--all", remote]);
          if (
            urls.code !== 0 ||
            urls.stdout.split("\n").filter(Boolean).length !== 1 ||
            !urls.stdout.trim()
          )
            throw refused("Cannot identify one unambiguous PR remote");
        }
        const baseRef = `refs/heads/${base}`;
        const refs = (await git("ls-remote", "--refs", "--", remote, branch, baseRef)).split("\n");
        if (
          refs.length !== 3 ||
          refs[2] !== "" ||
          !refs.includes(`${headOid}\t${branch}`) ||
          !refs.includes(`${baseOid}\t${baseRef}`)
        )
          throw refused("The remote PR branch or base moved or is missing");

        const object = ["cat-file", "-t", baseOid];
        const local = await run(object);
        if (local.code !== 0) {
          if (!allowFetch) {
            if (local.code !== 1 && local.code !== 128)
              throw refused("Cannot inspect the approved base object");
          } else {
            // An empty refmap stops even an explicit fetch from updating configured destinations.
            await git(
              "fetch",
              "--no-tags",
              "--no-prune",
              "--no-write-fetch-head",
              "--no-recurse-submodules",
              "--refmap=",
              "--",
              remote,
              baseOid,
            );
          }
        }
        if (local.code === 0 || allowFetch) {
          if ((local.code === 0 ? local.stdout : await git(...object)) !== "commit\n")
            throw refused("The approved base is not a commit");
        }
      }

      const worktrees = (await git("worktree", "list", "--porcelain", "-z"))
        .split("\0\0")
        .filter(Boolean);
      const copies = worktrees.filter((entry) => entry.split("\0").includes(`branch ${branch}`));
      if (
        copies.length !== 1 ||
        !copies[0]?.startsWith(`worktree ${path}\0HEAD ${revision}\0`) ||
        (legacy &&
          (worktrees.filter((entry) => entry.split("\0").includes(`worktree ${path}`)).length !==
            1 ||
            worktrees.some((entry) =>
              entry.split("\0").some((field) => field.startsWith("prunable")),
            ))) ||
        (await git("symbolic-ref", "HEAD")) !== `${branch}\n` ||
        (await git("rev-parse", "--verify", "HEAD^{commit}")) !== `${revision}\n`
      )
        throw refused("Expected the owned branch at the pinned revision in exactly one worktree");
      const pending = (await readdir(admin)).filter((entry) => operations.has(entry));
      const stable = () => {
        if (legacy && checkoutIdentity(path) !== legacy.fingerprint)
          throw refused("Legacy checkout ownership changed during verification");
      };
      if (result?.kind === "pending" || (result?.kind === "prepare" && pending.length)) {
        if (
          pending.length !== 1 ||
          pending[0] !== "MERGE_HEAD" ||
          (await readFile(join(admin, "MERGE_HEAD"), "utf8")) !== `${result.laneOid}\n` ||
          (await git("write-tree")) !== (await git("rev-parse", `${result.laneOid}^{tree}`)) ||
          (await git("ls-files", "--others", "--exclude-standard", "-z"))
        )
          throw refused("Expected only the staged, reviewed lane merge");
        await git("diff-files", "--quiet", "--ignore-submodules=none", "--");
        stable();
        return;
      }
      if (
        pending.length ||
        (await git("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"))
      )
        throw refused("The worktree has pending operations or uncommitted changes");
      if (result?.kind === "resolution") {
        // The nearest first-parent merge must itself join the two pins. Only linear fixes can follow.
        const merge = await git("rev-list", "--first-parent", "--merges", "-1", revision, "--");
        const oid = parse(ChangeComparison.properties.from, merge.trim(), "resolution merge");
        if (
          (await git("show", "-s", "--format=%P", oid)) !== `${result.headOid} ${result.baseOid}\n`
        )
          throw refused("Expected a merge of the pinned base into the original PR head");
        if (result.ancestor) await git("merge-base", "--is-ancestor", result.ancestor, revision);
      }
      if (result?.kind === "integrated") {
        const tree = await git("rev-parse", `${result.laneOid}^{tree}`);
        if (
          (await git("show", "-s", "--format=%P %T", revision)) !==
          `${result.headOid} ${result.laneOid} ${tree}`
        )
          throw refused("Expected the reviewed lane commit and tree on the integration branch");
      }
      stable();
    } catch (error) {
      if (error instanceof ApiError || !legacy) throw error;
      throw new ApiError(503, "checkout_unavailable", "Cannot verify legacy checkout ownership");
    }
  };
}
