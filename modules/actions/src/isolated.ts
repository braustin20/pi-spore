import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { reviewLibraries } from "@pi-spore/module-api/node";
import type { ActionView } from "@pi-spore/shared";
import type { ProvidedAction } from "./contract.js";

const runner = "/usr/bin/systemd-run";
function command(action: ActionView) {
  const { run } = action;
  if (
    action.source === "default" ||
    action.shell ||
    !Array.isArray(run) ||
    run[0] !== "node" ||
    !run[1] ||
    run
      .slice(1)
      .some(
        (arg, i) =>
          !(i === 0 && ["--test", "--check"].includes(arg)) &&
          !/^(?:[\w-]+\/)*[\w][\w.-]*$/.test(arg),
      )
  )
    throw new Error(
      `Isolated ${action.name} requires a project argv action: node [--check|--test] file... (offline, no installed dependencies)`,
    );
  return run.slice(1);
}
async function sandbox(signal: AbortSignal) {
  return [
    "--user",
    "--scope",
    "--quiet",
    "-p",
    "TasksMax=64",
    "-p",
    "MemoryMax=768M",
    "-p",
    "MemorySwapMax=0",
    "-p",
    "CPUQuota=200%",
    "-p",
    "RuntimeMaxSec=320",
    "--",
    "/usr/bin/bwrap",
    "--die-with-parent",
    "--unshare-all",
    "--unshare-user",
    "--disable-userns",
    "--new-session",
    "--clearenv",
    "--cap-drop",
    "ALL",
    "--dev",
    "/dev",
    "--size",
    "67108864",
    "--tmpfs",
    "/tmp",
    "--setenv",
    "HOME",
    "/tmp",
    "--setenv",
    "PATH",
    "/bin",
    ...(await reviewLibraries(process.execPath, signal, false)),
    "--ro-bind",
    process.execPath,
    "/bin/node",
  ];
}
export async function checkIsolation(actions: ActionView[]) {
  for (const action of actions) command(action);
  try {
    const signal = AbortSignal.timeout(10000);
    await promisify(execFile)(
      runner,
      [...(await sandbox(signal)), "--", "/bin/node", "--version"],
      { signal, cwd: "/", env: { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } },
    );
  } catch {
    throw new Error(
      "Isolated checks need Linux bubblewrap with user namespaces, standalone Node, GNU readelf and a systemd user manager with resource controls",
    );
  }
}
export function isolatedAction(
  action: ActionView,
  files: ReadonlyMap<string, string>,
): ProvidedAction["prepare"] {
  const args = command(action);
  return async ({ signal }) => {
    const mounts = await sandbox(signal);
    const root = await mkdtemp("/tmp/spore-check-");
    const cleanup = () => rmSync(root, { recursive: true, force: true });
    try {
      for (const [path, text] of files) {
        signal.throwIfAborted();
        if (!path.split("/").every((part) => /^[\w-][\w.-]*$/.test(part)))
          throw new Error("Unsafe snapshot path");
        const target = join(root, path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, text, { flag: "wx" });
      }
      return {
        argv: [
          runner,
          ...mounts,
          "--ro-bind",
          root,
          "/work",
          "--chdir",
          "/work",
          "--",
          "/bin/node",
          ...args,
        ],
        timeoutMs: 300000,
        isolated: { cleanup },
      };
    } catch (error) {
      cleanup();
      throw error;
    }
  };
}
