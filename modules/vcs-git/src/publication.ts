import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { ApiError, type Exec, type GitPublication } from "@pi-spore/module-api";
import { ChangeComparison, parse } from "@pi-spore/shared";

const refused = () =>
  new ApiError(
    409,
    "publication_target",
    "Cannot verify a single GitHub push destination and exact branch tips",
  );
const oid = (value: string) => parse(ChangeComparison.properties.from, value, "Git commit");
const env = { GIT_TERMINAL_PROMPT: "0" };
const flags = ["--no-lazy-fetch", "--no-replace-objects", "-c", "http.followRedirects=false"];

function repository(url: string) {
  const name =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+?)(?:\.git)?\n$/.exec(
      url,
    )?.[1];
  return name && !name.includes("..") && !name.endsWith("/.") ? name : undefined;
}

export async function pushTarget(exec: Exec, cwd: string, remote: string) {
  const result = await exec("git", ["remote", "get-url", "--push", "--all", "--", remote], {
    cwd,
    timeoutMs: 10000,
  });
  if (result.code !== 0 || !result.stdout) throw refused();
  const name = repository(result.stdout);
  if (name) return { key: name, repository: name };
  // Non-GitHub URLs can contain credentials. Only an opaque comparison key leaves the provider.
  const url = result.stdout.trimEnd();
  const destination = url.includes(":") ? url : resolve(cwd, url);
  return { key: createHash("sha256").update(destination).digest("hex") };
}

export function pushRef(
  exec: Exec,
  cwd: string,
  remote: string,
  line: string,
  source: string,
  pinned = false,
) {
  return exec(
    "git",
    [
      ...(pinned ? flags : []),
      "push",
      "--porcelain",
      ...(pinned ? ["--no-follow-tags", "--recurse-submodules=no", "--"] : ["--set-upstream"]),
      remote,
      `${source}:refs/heads/${line}`,
    ],
    { cwd, timeoutMs: 300_000, env: pinned ? { ...env, LC_ALL: "C" } : env },
  );
}

export function inspectGit(exec: Exec): GitPublication["inspect"] {
  return async (cwd, base, line, ancestor) => {
    const run = (...args: string[]) =>
      exec("git", [...flags, ...args], { cwd, timeoutMs: 60000, env });
    const git = async (...args: string[]) => {
      const result = await run(...args);
      if (result.code !== 0) throw refused();
      return result.stdout;
    };
    try {
      const remote = (await git("remote")).replace(/\n$/, "");
      if (!/^[\w.][\w.-]*$/.test(remote) || line === base) throw refused();
      for (const branch of line ? [line, base] : [base]) {
        if ((await git("check-ref-format", "--branch", branch)) !== `${branch}\n`) throw refused();
        const configured = await run("config", "--get-all", `branch.${branch}.remote`);
        if (configured.code !== 1 && (configured.code !== 0 || configured.stdout !== `${remote}\n`))
          throw refused();
      }
      const rewrites = await run(
        "config",
        "--get-regexp",
        "^url\\..*\\.(pushinsteadof|insteadof)$",
      );
      const url = await git("remote", "get-url", "--push", "--all", remote);
      const name = repository(url);
      if (
        rewrites.code !== 1 ||
        !name ||
        name !== repository(await git("remote", "get-url", "--all", remote))
      )
        throw refused();
      const target = url.slice(0, -1);
      const baseRef = `refs/heads/${base}`;
      const headRef = `refs/heads/${line}`;
      const refs = await git(
        "ls-remote",
        "--refs",
        "--",
        target,
        baseRef,
        ...(line ? [headRef] : []),
      );
      let baseOid: string | undefined;
      let postedHead: string | undefined;
      if (!refs.endsWith("\n")) throw refused();
      for (const entry of refs.slice(0, -1).split("\n")) {
        const [id, ref, extra] = entry.split("\t");
        if (!id || extra !== undefined) throw refused();
        if (ref === baseRef && !baseOid) baseOid = oid(id);
        else if (line && ref === headRef && !postedHead) postedHead = oid(id);
        else throw refused();
      }
      if (!baseOid) throw refused();
      const object = ["cat-file", "-t", baseOid];
      if ((await run(...object)).code !== 0)
        await git(
          "fetch",
          "--no-tags",
          "--no-prune",
          "--no-write-fetch-head",
          "--no-recurse-submodules",
          "--refmap=",
          "--",
          target,
          baseOid,
        );
      if ((await git(...object)) !== "commit\n") throw refused();
      if (ancestor) {
        const check = await run("merge-base", "--is-ancestor", oid(ancestor), baseOid);
        if (check.code === 1)
          throw new ApiError(409, "publication_rewind", "The remote base is not a forward move");
        if (check.code !== 0) throw refused();
      }
      return {
        repository: name,
        baseOid,
        ...(postedHead && { postedHead }),
        async fastForward(head) {
          if (!line || !postedHead || postedHead === oid(head)) throw refused();
          await git("merge-base", "--is-ancestor", postedHead, head);
          const diff = await git(
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            postedHead,
            head,
            "--",
          );
          if (!diff) throw refused();
          return {
            diff,
            async push() {
              const result = await pushRef(exec, cwd, target, line, head, true);
              const prefix = ` \t${head}:${headRef}\t`;
              const range = result.stdout
                .split("\n")
                .find((s) => s.startsWith(prefix))
                ?.slice(prefix.length);
              const match = range && /^([0-9a-f]+)\.\.([0-9a-f]+)$/.exec(range);
              if (
                result.code !== 0 ||
                !match ||
                !match[1] ||
                !match[2] ||
                !postedHead.startsWith(match[1]) ||
                !head.startsWith(match[2])
              )
                throw refused();
            },
          };
        },
        async pushNew(head) {
          if (!line || postedHead) throw refused();
          const result = await pushRef(exec, cwd, target, line, oid(head), true);
          if (
            result.code !== 0 ||
            !result.stdout.split("\n").includes(`*\t${head}:${headRef}\t[new branch]`)
          )
            throw refused();
        },
      };
    } catch (error) {
      if (error instanceof ApiError && error.code === "publication_rewind") throw error;
      // Git errors can contain the full remote URL, including credentials.
      throw refused();
    }
  };
}
