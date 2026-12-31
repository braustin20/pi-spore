import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Actions } from "@pi-spore/mod-actions/server";
import type { Projects } from "@pi-spore/mod-projects/server";
import type { Workspaces } from "@pi-spore/mod-workspaces/server";
import type { Exec } from "@pi-spore/module-api";
import { containsCredentialPattern, type NativeWorkerReport } from "@pi-spore/shared";
import Type from "typebox";
import { Check } from "typebox/value";
import { projectInstructions } from "./native-review.js";

const oid = Type.String({ pattern: "^(?:[0-9a-f]{40}|[0-9a-f]{64})$" });
const ident = Type.String({ pattern: "^[^<>\\r\\n]+ <[^<>\\r\\n]+> [0-9]+ [+-][0-9]{4}$" });

function identityParts(value: string) {
  if (!Check(ident, value)) throw new Error("Invalid Git identity");
  return {
    name: value.slice(0, value.indexOf(" <")),
    email: value.slice(value.indexOf("<") + 1, value.indexOf(">")),
  };
}
const unsafe = () =>
  new Error(
    "Native worker needs a clean, unchanged Git worktree on its assigned branch and an eligible tracked text file",
  );
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

// Walk from a pinned directory descriptor. Never create a file or truncate before comparing its bytes.
function source(
  cwd: string,
  path: string,
  expected: string,
  replacement?: { identity: string; next: string },
) {
  const parts = path.split("/");
  if (parts.some((part) => !/^[\w-][\w.-]*$/.test(part))) throw unsafe();
  const name = parts.pop();
  const directory = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const descriptors = [openSync(cwd, directory)];
  const child = (part: string) => `/proc/self/fd/${descriptors.at(-1)}/${part}`;
  try {
    for (const part of parts) {
      descriptors.push(openSync(child(part), directory));
      if (lstatSync(child(".git"), { throwIfNoEntry: false })) throw unsafe();
    }
    if (!name || !lstatSync(child(name)).isFile()) throw unsafe();
    const fd = openSync(
      child(name),
      constants.O_NOFOLLOW |
        constants.O_NONBLOCK |
        (replacement === undefined ? constants.O_RDONLY : constants.O_RDWR),
    );
    descriptors.push(fd);
    const stat = fstatSync(fd, { bigint: true });
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      stat.mode & 0o7111n ||
      stat.size > 65536n ||
      !readFileSync(fd).equals(Buffer.from(expected))
    )
      throw unsafe();
    const identity = `${stat.dev}:${stat.ino}`;
    if (replacement !== undefined) {
      if (replacement.identity !== identity) throw unsafe();
      const bytes = Buffer.from(replacement.next);
      if (writeSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw unsafe();
      ftruncateSync(fd, bytes.length);
    }
    return identity;
  } finally {
    for (const fd of descriptors.reverse()) closeSync(fd);
  }
}

export interface WorkerAttempt {
  runId: string;
  signal: AbortSignal;
  deadline: number;
  current(): void;
}

function matchesFile(path: string, expected: string) {
  const stat = lstatSync(path);
  return stat.isFile() && stat.size <= 8192 && readFileSync(path, "utf8").trimEnd() === expected;
}

export interface NativeServices {
  projects: Projects;
  workspaces: Workspaces;
  actions: Actions;
  exec: Exec;
}

export async function nativeCheckout(
  { projects, workspaces }: NativeServices,
  workspaceId: string,
  attempt?: WorkerAttempt,
  access?: "workspace" | "isolated",
) {
  const isolated = !!access;
  const workspace = workspaces.get(workspaceId);
  const { path: cwd, line, base } = workspace;
  const project = await projects.get(workspace.projectId);
  const evidence = projects.vcsFor(project).evidence;
  const protection = await workspaces.checkoutProtection(project, workspaceId);
  if (
    workspace.isolation !== "new" ||
    !evidence ||
    !protection.identity ||
    !line ||
    !base ||
    line === base ||
    !/^[\w][\w./-]*$/.test(base)
  )
    throw unsafe();
  const ref = `refs/heads/${line}`;
  let admin: string | undefined;
  const guard = () => {
    attempt?.signal.throwIfAborted();
    attempt?.current();
    const current = workspaces.get(workspaceId);
    if (
      current.state !== "active" ||
      current.projectId !== project.id ||
      current.path !== cwd ||
      current.line !== line ||
      current.base !== base ||
      realpathSync(cwd) !== cwd ||
      evidence.identity(cwd) !== protection.identity
    )
      throw unsafe();
    if (
      admin !== undefined &&
      (dirname(admin) !== join(project.path, ".git", "worktrees") ||
        realpathSync(admin) !== admin ||
        !matchesFile(join(cwd, ".git"), `gitdir: ${admin}`) ||
        !matchesFile(join(admin, "gitdir"), join(cwd, ".git")) ||
        !matchesFile(join(admin, "HEAD"), `ref: ${ref}`))
    )
      throw unsafe();
  };
  let commitIdentity: Record<string, string> | undefined;
  const git = async (args: string[], input?: string) => {
    const binary = isolated && args[0] === "cat-file" && args[1] === "--batch";
    const readIdentity = access === "workspace" && args[0] === "var";
    const commit = access === "workspace" && args[0] === "commit-tree";
    if (commit && !commitIdentity) throw unsafe();
    guard();
    const timeout = attempt
      ? Math.min(5000, Math.floor(attempt.deadline - performance.now()))
      : 5000;
    if (!(timeout > 0)) throw unsafe();
    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile(
        isolated ? "/usr/bin/git" : "git",
        [
          "--no-replace-objects",
          "--no-lazy-fetch",
          ...(args[0] === "check-ignore" ? [] : ["--literal-pathspecs"]),
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.ignoreStat=false",
          ...(readIdentity ? ["-c", "user.useConfigOnly=true"] : []),
          ...args,
        ],
        {
          cwd,
          encoding: binary ? "latin1" : "utf8",
          timeout,
          signal: attempt?.signal,
          killSignal: "SIGKILL",
          maxBuffer: (isolated ? 34 : 8) * 1024 * 1024,
          env: {
            PATH: isolated ? "/usr/bin" : process.env.PATH,
            ...(isolated && !readIdentity
              ? { HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
              : { HOME: process.env.HOME }),
            ...(commit && commitIdentity),
            GIT_TERMINAL_PROMPT: "0",
            GIT_OPTIONAL_LOCKS: "0",
          },
        },
        (error, stdout) =>
          (error && !(args[0] === "check-ignore" && error.code === 1)) ||
          (isolated && stdout.includes("\uFFFD"))
            ? reject(unsafe())
            : resolve(stdout.replace(/\n$/, "")),
      );
      child.stdin?.on("error", () => {
        if (input !== undefined) reject(unsafe());
      });
      child.stdin?.end(input);
    });
    guard();
    return output;
  };
  const object = async (args: string[], input?: string) => {
    const value = await git(args, input);
    if (!Check(oid, value)) throw unsafe();
    return value;
  };
  const pinIdentity = async () => {
    const read = async (key: string) => {
      try {
        return identityParts(await git(["var", key]));
      } catch {
        guard();
        throw new Error("Configure a Git author and committer for native workspace commits");
      }
    };
    const author = await read("GIT_AUTHOR_IDENT");
    const committer = await read("GIT_COMMITTER_IDENT");
    const current = {
      GIT_AUTHOR_NAME: author.name,
      GIT_AUTHOR_EMAIL: author.email,
      GIT_COMMITTER_NAME: committer.name,
      GIT_COMMITTER_EMAIL: committer.email,
    };
    if (commitIdentity && JSON.stringify(commitIdentity) !== JSON.stringify(current))
      throw new Error("Git author or committer changed during the native workspace attempt");
    commitIdentity = current;
    return hash(JSON.stringify(current));
  };
  admin = await git(["rev-parse", "--absolute-git-dir"]);
  guard();
  return {
    cwd,
    ref,
    base,
    admin,
    git,
    object,
    guard,
    evidence,
    project,
    workspace,
    protection,
    pinIdentity,
  };
}

export async function workerInput(
  services: NativeServices,
  workspaceId: string,
  path: string,
  brief: string,
  attempt?: WorkerAttempt,
) {
  const { actions, exec } = services;
  const { cwd, ref, base, admin, git, object, guard, evidence, project, workspace, protection } =
    await nativeCheckout(services, workspaceId, attempt);
  const read = async (name: string) => {
    guard();
    const file = await evidence.inspect(project, workspace, protection, {
      workspaceId,
      scope: "source",
      path: name,
    });
    guard();
    if (!("text" in file) || containsCredentialPattern(file.text)) throw unsafe();
    return file;
  };
  const { head, text } = await read(path);
  if (!Check(oid, head) || Buffer.byteLength(text) > 65536 || containsCredentialPattern(brief))
    throw unsafe();
  const instructions = await projectInstructions(exec, cwd, head, [path]);
  for (const file of instructions) {
    const checked = await read(file.name);
    if (checked.head !== head || checked.text !== file.text) throw unsafe();
  }
  const packet = JSON.stringify({ brief, instructions, head, path, text });
  if (Buffer.byteLength(packet) > 512 * 1024)
    throw new Error("Native worker packet exceeds 512 KiB");
  const definitions = await actions.list(workspaceId);
  const checks = ["check", "test"].map((name) => {
    const action = definitions.find((candidate) => candidate.name === name);
    if (!action || action.localOnly)
      throw new Error(`Native worker needs mandatory project action ${name}`);
    return { name, expectedHash: actions.hash(action) };
  });
  const baseId = await object(["rev-parse", "--verify", `${base}^{commit}`]);
  const blob = await object(["hash-object", "--stdin"], text);
  const identity = source(cwd, path, text);
  const pin = hash(
    JSON.stringify([packet, checks, ref, base, baseId, admin, protection, identity]),
  );
  const location = (expectedText: string) => {
    guard();
    const dir = admin;
    if (
      !dir ||
      [
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "rebase-apply",
        "rebase-merge",
        "sequencer",
        "index.lock",
      ].some((name) => lstatSync(join(dir, name), { throwIfNoEntry: false })) ||
      source(cwd, path, expectedText) !== identity
    )
      throw unsafe();
  };
  const verify = async (
    expectedHead: string,
    expectedText: string,
    state: "clean" | "edited" | "staged",
  ) => {
    const status = state === "clean" ? "" : `${state === "edited" ? " M" : "M "} ${path}\0`;
    if (
      (await git(["rev-parse", "--absolute-git-dir"])) !== admin ||
      (await git(["symbolic-ref", "--no-recurse", "HEAD"])) !== ref ||
      (await git(["check-attr", "filter", "--", path])) !== `${path}: filter: unspecified` ||
      (await git(["ls-files", "--cached", "--ignored", "--exclude-standard", "-z", "--", path])) !==
        "" ||
      (await git(["ls-files", "-v", "-z"]))
        .split("\0")
        .some((entry) => entry && !entry.startsWith("H ")) ||
      (await git(["ls-tree", head, "--", path])) !== `100644 blob ${blob}\t${path}` ||
      (await git([
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignore-submodules=none",
      ])) !== status ||
      (await object(["rev-parse", "--verify", `${base}^{commit}`])) !== baseId ||
      (await object(["rev-parse", "--verify", "HEAD"])) !== expectedHead
    )
      throw unsafe();
    location(expectedText);
  };
  await verify(head, text, "clean");
  return {
    pin,
    packet,
    head,
    async apply(proposal: NativeWorkerReport) {
      if (!attempt) throw unsafe();
      const next = proposal.text;
      if (
        proposal.path !== path ||
        text === next ||
        !next.trim() ||
        !next.isWellFormed() ||
        Buffer.byteLength(next) > 65536 ||
        containsCredentialPattern(next)
      )
        throw unsafe();
      await verify(head, text, "clean");
      guard();
      source(cwd, path, text, { identity, next });
      for (const { name, expectedHash } of checks) {
        const started = await actions.start(workspaceId, name, "pipeline", {
          key: `native:${proposal.turn}:${name}`,
          verificationRunId: attempt.runId,
          expectedHash,
          signal: attempt.signal,
          requireCurrent: guard,
          checkGate: () => verify(head, next, "edited"),
        });
        if ((await actions.wait(started.id)).status !== "succeeded")
          throw new Error(`Pre-commit ${name} failed`);
      }
      const checked = await read(path);
      if (checked.head !== head || checked.text !== next) throw unsafe();
      return async () => {
        await verify(head, next, "edited");
        // Build from the checked bytes, not from a pathspec or a checkout-supplied clean filter.
        const replacement = await object(["hash-object", "-w", "--stdin"], next);
        await verify(head, next, "edited");
        await git(["update-index", "--cacheinfo", `100644,${replacement},${path}`]);
        location(next);
        const tree = await object(["write-tree"]);
        if (
          (await git(["diff-tree", "--no-renames", "--no-abbrev", "-r", head, tree])) !==
          `:100644 100644 ${blob} ${replacement} M\t${path}`
        )
          throw unsafe();
        location(next);
        const commit = await object(["commit-tree", tree, "-p", head, "-m", `Update ${path}`]);
        await verify(head, next, "staged");
        await git(["update-ref", "--no-deref", ref, commit, head]);
        await verify(commit, next, "clean");
        return commit;
      };
    },
  };
}
