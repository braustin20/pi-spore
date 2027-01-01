import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { WorkerEditor } from "@pi-spore/mod-projects/server";
import type { Workspaces } from "@pi-spore/mod-workspaces/server";
import type { Exec, Logger } from "@pi-spore/module-api";
import {
  type createEditors,
  type ListProcesses,
  projectPathOf,
  type UnityCommand,
} from "./editors.js";

// Open the pidfd before checking the process. PID reuse after the check cannot redirect the signal.
const stopProcess: UnityCommand = {
  command: "/usr/bin/python3",
  args: [
    "-IS",
    "-c",
    `import os, select, signal, sys
if len(sys.argv) == 1:
    signal.pidfd_send_signal(os.pidfd_open(os.getpid()), 0)
    sys.exit(0)
pid, path, marker = sys.argv[1:]
fd = os.pidfd_open(int(pid))
with open('/proc/' + pid + '/cmdline', 'rb') as source:
    argv = source.read().split(b'\\0')
paths = [argv[i+1] for i, arg in enumerate(argv[:-1]) if arg.lower() == b'-projectpath']
if os.path.basename(argv[0]) != b'Unity' or paths != [os.fsencode(path)] or os.fsencode(marker) not in argv:
    sys.exit(1)
signal.pidfd_send_signal(fd, signal.SIGTERM)
if not select.select([fd], [], [], 30)[0]:
    sys.exit(1)`,
  ],
};

const changed = () =>
  new Error("Unity MCP lost its exclusive editor. Inspect the workspace manually.");

export function workerEditor(
  workspaces: Workspaces,
  editors: ReturnType<typeof createEditors>,
  processes: ListProcesses,
  sleep: (ms: number, signal: AbortSignal) => Promise<void>,
  log: Logger,
  exec: Exec,
  relay?: UnityCommand,
  stop: UnityCommand = stopProcess,
) {
  return async (
    workspaceId: string,
    signal: AbortSignal,
    current: () => void,
  ): Promise<WorkerEditor> => {
    const { path, projectId, isolation } = workspaces.get(workspaceId);
    if (isolation !== "new" || (await realpath(path)) !== path) throw changed();
    const command = relay?.command ?? join(homedir(), ".unity/relay/relay_linux");
    if (!relay) {
      const binary = await lstat(command).catch(() => undefined);
      if (
        !binary?.isFile() ||
        binary.mode & 0o022 ||
        (binary.uid !== process.getuid?.() && binary.uid !== 0) ||
        (await realpath(command)) !== command
      )
        throw new Error("Install a trusted Unity AI relay at ~/.unity/relay/relay_linux");
      await access(command, constants.X_OK);
    }
    const control = async (...args: string[]) => {
      const result = await exec(stop.command, [...stop.args, ...args], {
        cwd: "/",
        timeoutMs: 35000,
      });
      if (result.code !== 0) throw changed();
    };
    await control().catch(() => {
      throw new Error("Unity workers need /usr/bin/python3 with Linux pidfd support");
    });
    const marker = `-sporeWorker-${randomUUID()}`;
    const guard = () => {
      signal.throwIfAborted();
      current();
    };
    guard();
    const { lease, alreadyOpen } = await editors.open(workspaceId, "agent", {
      marker,
      current: guard,
    });
    if (alreadyOpen || lease.workspaceId !== workspaceId || lease.path !== path) throw changed();
    // Only the process from our launch can be a target. A path or a persisted lease alone can be reused.
    const identify = async () => {
      if ((await realpath(path)) !== path) throw changed();
      const state = await editors.scan(projectId, { status: false });
      const open = state.editors[0];
      if (
        state.lease?.owner !== "agent" ||
        state.lease.workspaceId !== workspaceId ||
        state.lease.openedAt !== lease.openedAt ||
        state.editors.length !== 1 ||
        open?.path !== path
      )
        throw changed();
      const all = await processes();
      if (!all) throw changed();
      const matches = all.filter(
        (p) => projectPathOf(p.argv) === path && basename(p.argv[0] ?? "") === "Unity",
      );
      const candidate = matches[0];
      if (matches.length > 1 || (candidate && !candidate.argv.includes(marker))) throw changed();
      if (!candidate || !open.seenBy.includes("lockfile")) return;
      if (!Number.isSafeInteger(candidate.pid) || candidate.pid <= 0 || candidate.pid !== open.pid)
        throw changed();
      return candidate.pid;
    };
    const relinquish = () => {
      log.warn(
        "Unity worker lost ownership or could not close its editor. Check the worktree manually.",
        { workspaceId },
      );
      editors.relinquish(lease);
    };
    try {
      for (let i = 0; i < 120; i++) {
        const pid = await identify();
        if (pid) {
          const check = async () => {
            if ((await identify()) !== pid) throw changed();
          };
          return {
            command,
            args: [
              ...(relay?.args ?? []),
              "--mcp",
              "--project-path",
              path,
              "--instance-id",
              String(pid),
            ],
            check,
            async close() {
              try {
                await check();
                await control(String(pid), path, marker);
                const state = await editors.scan(projectId, { status: false });
                if (state.editors.some((item) => item.path === path)) throw changed();
              } catch {
                relinquish();
                throw changed();
              }
            },
          };
        }
        guard();
        await sleep(1000, signal);
      }
      throw changed();
    } catch (error) {
      relinquish();
      throw error;
    }
  };
}
