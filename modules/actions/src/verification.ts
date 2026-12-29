import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Workspace } from "@pi-spore/shared";

const exec = promisify(execFile);
export interface Verification {
  inputs: string;
  head: string;
  parent?: string;
  dirty: boolean;
  freshness: string;
}

/** Hash actual checkout bytes, not the index: a worker may stage the files only after testing. */
export async function verification(
  workspace: Workspace,
  definition: string,
  command: string,
  env: NodeJS.ProcessEnv,
): Promise<Verification | undefined> {
  const { path: cwd, line, base } = workspace;
  if (!line || !base || Object.keys(env).some((key) => key.startsWith("GIT_"))) return;
  try {
    const git = async (...args: string[]) => {
      const { stdout } = await exec("git", ["--no-optional-locks", ...args], {
        cwd,
        env,
        encoding: "buffer",
        maxBuffer: 16 << 20,
        timeout: 10000,
      });
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout);
    };
    if ((await git("symbolic-ref", "HEAD")).trimEnd() !== `refs/heads/${line}`) return;
    const [head, parent, other] = (await git("rev-list", "--parents", "-1", "HEAD"))
      .trim()
      .split(" ");
    if (!head) return;
    const baseId = await git("rev-parse", "--verify", "--end-of-options", `${base}^{commit}`);
    const status = await git(
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=none",
    );
    const entries = await git("ls-files", "-v", "-z", "--cached", "--others", "--exclude-standard");
    const files = new Set<string>();
    for (const entry of entries.split("\0")) {
      if (!entry) continue;
      if (!/^[H?] /.test(entry)) return;
      files.add(entry.slice(2));
    }
    const hash = createHash("sha256");
    const freshness = createHash("sha256").update(status);
    const checkout = await stat(cwd);
    hash.update(
      JSON.stringify([
        definition,
        cwd,
        checkout.dev,
        checkout.ino,
        line,
        base,
        baseId,
        process.platform,
        process.arch,
        Object.entries(env).sort(([a], [b]) => a.localeCompare(b)),
      ]),
    );
    const paths = command.includes("/") ? [cwd] : (env.PATH?.split(delimiter) ?? []);
    let executable = false;
    for (const path of paths) {
      const file = resolve(cwd, path, command);
      const info = await stat(file).catch(() => undefined);
      if (!info) continue;
      if (!info.isFile() || !(info.mode & 0o111)) return;
      hash.update(JSON.stringify([await realpath(file), info.ino, info.size, info.ctimeMs]));
      executable = true;
      break;
    }
    if (!executable) return;
    for (const path of [
      ".pi-spore/config.local.toml",
      "node_modules",
      "node_modules/.package-lock.json",
    ]) {
      const info = await lstat(join(cwd, path)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      hash.update(JSON.stringify(info ? [info.ino, info.size, info.ctimeMs] : null));
    }
    let size = 0;
    for (const name of [...files].sort()) {
      const file = join(cwd, name);
      const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!info) continue;
      size += info.size;
      if (!info.isFile() || size > 256 << 20 || (await realpath(file)) !== file) return;
      const bytes = await readFile(file);
      if (bytes.length !== info.size) return;
      freshness.update(JSON.stringify([info.ino, info.ctimeMs]));
      hash.update(JSON.stringify([name, info.mode, info.size])).update(bytes);
    }
    return {
      inputs: hash.digest("hex"),
      freshness: freshness.digest("hex"),
      head,
      ...(!other && parent && { parent }),
      dirty: !!status,
    };
  } catch {
    // An unavailable fingerprint never prevents execution or counts as evidence.
    return;
  }
}
