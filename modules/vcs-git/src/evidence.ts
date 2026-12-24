import { createHash } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, join, matchesGlob, normalize } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { VcsProvider } from "@pi-spore/mod-projects/server";
import { ApiError, type Exec, type ExecOptions } from "@pi-spore/module-api";
import { ChangeComparison, type ChangeStatus, parse } from "@pi-spore/shared";
import { createGitChanges, DIFF_FLAGS, EMPTY_TREE_ARGS, rawFiles } from "./changes.js";

const maxBytes = 512 * 1024;
const utf8 = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });
const digest = (...parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const unavailable = () =>
  new ApiError(503, "checkout_unavailable", "Cannot verify this checkout or comparison");
const missing = () => new ApiError(404, "file_missing", "No eligible text file in this scope");
const truncated = () =>
  new ApiError(413, "evidence_truncated", "Checkout evidence exceeds the inspection limit");
const stale = () => new ApiError(409, "checkout_changed", "Checkout evidence changed; start again");
const regular = (mode: string | undefined) => mode === "100644" || mode === "100755";
const revision = (value: unknown) => parse(ChangeComparison.properties.from, value, "Git revision");

function identity(path: string) {
  const id = (name: string) => {
    const stat = lstatSync(name, { bigint: true, throwIfNoEntry: false });
    return stat && [stat.dev, stat.ino, stat.birthtimeNs].join(":");
  };
  return digest(id(path), id(join(path, ".git")));
}

function allowed(path: string, copied: Set<string>, patterns: string[]) {
  if (!path || path.length > 512 || /[\\:\p{Cc}\p{Cf}]/u.test(path)) return false;
  let prefix = "";
  for (const part of path.split("/")) {
    if (!part || part.startsWith(".") || part.trim() !== part) return false;
    if (
      /(^|[._-])(env|secrets?|credentials?|passwords?|tokens?|private[-_]?key|api[-_]?key|id_rsa|id_ed25519|config\.local)([._-]|$)|\.(pem|key|p12|pfx|keystore|jks)$|^config\.toml$/i.test(
        part,
      )
    )
      return false;
    prefix = prefix ? `${prefix}/${part}` : part;
    if (copied.has(prefix) || patterns.some((glob) => matchesGlob(prefix, glob))) return false;
  }
  return true;
}

const optionalStat = (path: string) =>
  lstat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });

async function checkPath(root: string, name: string) {
  let directory = root;
  for (const part of name.split("/").slice(0, -1)) {
    directory = join(directory, part);
    const info = await optionalStat(directory);
    if (!info) return;
    if (!info.isDirectory() || (await optionalStat(join(directory, ".git")))) throw missing();
  }
  const file = await optionalStat(join(root, name));
  if (file && (!file.isFile() || file.nlink !== 1)) throw missing();
  return file;
}

async function workingText(root: string, name: string) {
  const path = join(root, name);
  const file = await checkPath(root, name);
  if (!file || (await realpath(path)) !== path) throw missing();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      opened.dev !== file.dev ||
      opened.ino !== file.ino
    )
      throw stale();
    if (opened.size > maxBytes) throw truncated();
    const bytes = Buffer.alloc(opened.size);
    if (
      (await handle.read(bytes)).bytesRead !== opened.size ||
      (await handle.stat()).ctimeMs !== opened.ctimeMs
    )
      throw stale();
    return text(bytes);
  } finally {
    await handle.close();
  }
}

function text(bytes: Buffer) {
  if (bytes.length > maxBytes) throw truncated();
  if (bytes.includes(0)) throw missing();
  try {
    return utf8.decode(bytes);
  } catch {
    throw missing();
  }
}

function renameSources(...inventories: string[]) {
  const sources = new Map<string, Set<string>>();
  for (const { path, oldPath } of inventories.flatMap(rawFiles)) {
    if (!oldPath) throw unavailable();
    const names = sources.get(path) ?? new Set<string>();
    names.add(oldPath);
    sources.set(path, names);
  }
  return sources;
}

interface File {
  path: string;
  status?: ChangeStatus;
  oldPath?: string;
  oldMode?: string | undefined;
  newMode?: string | undefined;
}

const reference = ({ path, oldPath, status }: File) => ({
  path,
  ...(oldPath && { oldPath }),
  ...(status && { status }),
});

export function createGitEvidence(exec: Exec): NonNullable<VcsProvider["evidence"]> {
  // Do not refresh the index, run checkout-supplied filters or fetch missing objects.
  const flags = ["--no-lazy-fetch", "--no-replace-objects", "-c", "core.fsmonitor=false"];
  const run = ((command: string, args: string[], options: ExecOptions) =>
    exec(command, [...flags, ...args], {
      ...options,
      timeoutMs: 5000,
      env: { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_GRAFT_FILE: "" },
    })) as Exec;
  const changes = createGitChanges(run);
  return {
    identity,
    async inspect(project, workspace, protection, input) {
      const cwd = workspace.path;
      const { scope, offset = 0 } = input;
      const copy = workspace.isolation !== "in-place";
      const pin = identity(cwd);
      if (protection.identity === null) {
        // Older workspaces have no creation pin. Never accept a newer replacement at the same path.
        for (const name of [cwd, join(cwd, ".git")]) {
          const { birthtimeMs } = await lstat(name);
          if (!birthtimeMs || Math.floor(birthtimeMs) > workspace.createdAt) throw unavailable();
        }
      } else if (protection.identity !== pin) throw unavailable();
      const git = async (args: readonly string[], path = cwd) => {
        const result = await run("git", args, { cwd: path, encoding: "buffer" });
        if (result.code || result.stderr.length) throw unavailable();
        if (result.stdout.length > 8 * 1024 * 1024) throw truncated();
        return utf8.decode(result.stdout);
      };
      const verify = async () => {
        if (
          identity(cwd) !== pin ||
          (await realpath(cwd)) !== cwd ||
          (await realpath(project.path)) !== project.path
        )
          throw unavailable();
        const common = join(project.path, ".git");
        if (!(await lstat(common)).isDirectory()) throw unavailable();
        if (copy) {
          const marker = await lstat(join(cwd, ".git"));
          if (!marker.isFile() || marker.nlink !== 1) throw unavailable();
        }
        const root = [
          "rev-parse",
          "--path-format=absolute",
          "--show-toplevel",
          "--git-common-dir",
          "--absolute-git-dir",
        ];
        const expected = `${project.path}\n${common}\n${common}\n`;
        if ((await git(root, project.path)) !== expected) throw unavailable();
        if (copy) {
          const [top, shared, admin, end] = (await git(root)).split("\n");
          if (
            top !== cwd ||
            shared !== common ||
            !admin ||
            end !== "" ||
            dirname(admin) !== join(common, "worktrees") ||
            (await realpath(admin)) !== admin ||
            !workspace.line ||
            (await git(["symbolic-ref", "HEAD"])) !== `refs/heads/${workspace.line}\n` ||
            (await workingText(admin, "gitdir").catch(() => {
              throw unavailable();
            })) !== `${join(cwd, ".git")}\n`
          )
            throw unavailable();
        } else if (cwd !== project.path) throw unavailable();
        return revision(await changes.head(workspace));
      };
      const head = await verify();
      const base = workspace.base ?? (await changes.defaultBase(project));
      let fork: string | undefined;
      if (base) {
        if (!/^[\w][\w./-]*$/.test(base) || base.includes("..")) throw unavailable();
        const revs = await changes.lineRevisions(cwd, base);
        if (head !== revs.new) throw stale();
        fork = revision(revs.old);
      } else if (scope === "line") throw unavailable();
      const from = scope === "line" ? fork : undefined;
      const filters = await run(
        "git",
        ["config", "-z", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process|required)$"],
        { cwd },
      );
      if (filters.stderr || filters.code > 1 || filters.stdout.length > 8192) throw unavailable();
      const disable = filters.stdout
        .split("\0")
        .filter(Boolean)
        .flatMap((key) => {
          if (!/^filter\.[\w.-]+\.(clean|process|required)$/.test(key)) throw unavailable();
          return ["-c", `${key}=${key.endsWith(".required") ? "false" : ""}`];
        });
      const options = [
        ...DIFF_FLAGS,
        "--ignore-submodules=all",
        "--no-relative",
        "--raw",
        "--no-abbrev",
        "-z",
      ];
      const diff = [...disable, "--literal-pathspecs", "diff", ...options];
      // Ask Git to honor the intent-to-add flag. A real staged empty file has the same blob ID.
      const empty = revision((await git(EMPTY_TREE_ARGS)).trim());
      const cached = [...diff, "--cached", "--ita-invisible-in-index"];
      const readIndex = () => git([...cached, "--no-renames", empty, "--"]);
      const index = await readIndex();
      const tracked = new Map(rawFiles(index).map(({ path, newMode }) => [path, newMode]));
      const endpoints = from ? [from, head] : [head];
      const raw = scope === "source" ? "" : await git([...diff, ...endpoints, "--"]);
      const files: File[] =
        scope === "source" ? Array.from(tracked.keys(), (path) => ({ path })) : rawFiles(raw);
      // A staged or committed rename must not make a protected path readable as source or a local edit.
      const staged = !from
        ? renameSources(await git([...cached, "--diff-filter=R", head, "--"]))
        : undefined;
      const committed = async () => {
        // The base may already contain the rename. Check ancestry as well as the net branch diff.
        if ((await git(["rev-parse", "--is-shallow-repository"])) !== "false\n")
          throw unavailable();
        const ancestry = await git([
          "-c",
          "core.commitGraph=false",
          "log",
          "--full-history",
          "--format=",
          "--no-show-signature",
          "--no-notes",
          "--diff-merges=separate",
          ...options,
          "--diff-filter=R",
          head,
          "--",
        ]);
        const branch =
          fork && fork !== head ? await git([...diff, "--diff-filter=R", fork, head, "--"]) : "";
        return renameSources(ancestry, branch);
      };
      const history = !from ? await committed() : undefined;
      const namesFor = ({ path, oldPath }: File) => {
        const names = new Set([path, ...(oldPath ? [oldPath] : []), ...(staged?.get(path) ?? [])]);
        for (const name of names) {
          for (const prior of history?.get(name) ?? []) {
            names.add(prior);
            if (names.size > 25) throw truncated();
          }
        }
        return names;
      };
      const copied = new Set(protection.copied);
      const patterns = protection.patterns.map((pattern) => normalize(pattern).replace(/\/$/, ""));
      const blob = async (rev: string, path: string) => {
        const object = `${rev}:${path}`;
        const size = await git(["cat-file", "-s", object]);
        if (!/^\d+\n$/.test(size)) throw unavailable();
        if (Number(size) > maxBytes) throw truncated();
        const result = await run("git", ["cat-file", "blob", object], { cwd, encoding: "buffer" });
        if (result.code || result.stdout.length !== Number(size)) throw unavailable();
        return text(result.stdout);
      };
      const safePath = async (name: string) => {
        if (!allowed(name, copied, patterns) || (tracked.has(name) && !regular(tracked.get(name))))
          throw missing();
        const stat = await checkPath(cwd, name);
        if (stat && !tracked.has(name)) throw missing();
        return stat;
      };
      const ignored = async (names: string[]) => {
        const result = await run("git", ["check-ignore", "--no-index", "--", ...names], { cwd });
        if (result.stderr || result.code !== (result.stdout ? 0 : 1)) throw unavailable();
        return result.stdout;
      };
      const inspect = async (file: File) => {
        const { path, oldPath, status, oldMode, newMode } = file;
        const names = [...namesFor(file)];
        for (const name of names) await safePath(name);
        if (await ignored(names)) throw missing();
        if (scope === "source") return workingText(cwd, path);
        if (
          (status !== "added" && !regular(oldMode)) ||
          (status !== "deleted" && !regular(newMode))
        )
          throw missing();
        if (status !== "added") await blob(from ?? head, oldPath ?? path);
        let working: string | undefined;
        if (status !== "deleted") {
          if (from) await blob(head, path);
          else {
            if (!regular(tracked.get(path))) throw missing();
            working = await workingText(cwd, path);
          }
        }
        if (!("path" in input)) return "";
        const output = await git([
          ...diff,
          "--patch",
          "--text",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          ...endpoints,
          "--",
          ...(oldPath ? [oldPath] : []),
          path,
        ]);
        // A literal path can still select descendants. Require the exact checked pair in the patch.
        const end = output.indexOf("\0\0");
        const patch = output.slice(end + 2);
        if (
          end < 0 ||
          !isDeepStrictEqual(rawFiles(output.slice(0, end + 1)), [file]) ||
          !patch.startsWith("diff --git ") ||
          patch.includes("\0") ||
          (working !== undefined && working !== (await workingText(cwd, path)))
        )
          throw stale();
        return patch;
      };
      const source = { scope, head, ...(from && { from }) };
      const check = (sha256: string) => {
        if ((input.sha256 && input.sha256 !== sha256) || (offset && !input.sha256)) throw stale();
        return { ...source, sha256 };
      };
      if ("path" in input) {
        const file = files.find(({ path }) => path === input.path);
        if (!file) throw missing();
        const text = await inspect(file);
        if (index !== (await readIndex()) || head !== (await verify())) throw stale();
        return { ...check(digest(pin, source, file, text)), ...reference(file), text };
      }
      const query = input.query?.toLowerCase();
      const matches = files.filter(
        ({ path, oldPath }) =>
          !query || path.toLowerCase().includes(query) || oldPath?.toLowerCase().includes(query),
      );
      if (offset > matches.length) throw stale();
      if (matches.length > 1000) throw truncated();
      const names = new Set(matches.flatMap((file) => [...namesFor(file)]));
      if (names.size > 1000) throw truncated();
      // The index alone cannot tell if an earlier match became linked, ignored or binary.
      const fingerprint = async () => {
        const stamps = new Map<string, number[] | undefined>();
        for (const name of names) {
          try {
            const stat = await safePath(name);
            stamps.set(name, stat && [stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs]);
          } catch (error) {
            if (!(error instanceof ApiError && error.status === 404)) throw error;
          }
        }
        const paths = [...stamps.keys()];
        const exclusions = [];
        for (let i = 0; i < paths.length; i += 50)
          exclusions.push(await ignored(paths.slice(i, i + 50)));
        return digest([...stamps], exclusions);
      };
      const working = await fingerprint();
      const snapshot = check(digest(pin, source, fork, index, raw, query, working));
      const page = matches.slice(offset, offset + 25);
      const results = [];
      let cut = false;
      for (const file of page) {
        try {
          await inspect(file);
          results.push(reference(file));
        } catch (error) {
          if (!(error instanceof ApiError) || ![404, 413].includes(error.status)) throw error;
          if (error.status === 413) cut = true;
        }
      }
      if (
        working !== (await fingerprint()) ||
        index !== (await readIndex()) ||
        head !== (await verify())
      )
        throw stale();
      const next = offset + page.length;
      const more = next < matches.length;
      return {
        ...snapshot,
        files: results,
        offset,
        coverage: cut ? "truncated" : more ? "partial" : "complete",
        ...(more && { nextOffset: next }),
      };
    },
  };
}
