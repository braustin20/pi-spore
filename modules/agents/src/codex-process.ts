import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import Type from "typebox";
import { Check } from "typebox/value";
import { installedCli } from "./installed-cli.js";
import { projectWiki, wikiPath } from "./native-skill.js";
import { nativeMounts, type ReviewCommand } from "./review-process.js";

export const version = "0.179.0";
export const codexHome = "/home/stage/.codex";
const disabled = [
  "shell_tool",
  "unified_exec",
  "shell_snapshot",
  "view_image",
  "plugins",
  "remote_plugin",
  "apps",
  "browser_use",
  "computer_use",
  "image_generation",
  "multi_agent",
  "multi_agent_v2",
  "goals",
  "hooks",
  "daemon_auto_start",
  "code_mode_host",
  "tool_suggest",
  "sleep_tool",
  "auth_elicitation",
  "model_catalog_lookup",
  "workspace_dependencies",
];
const launchError =
  "Cannot launch isolated Codex. Check bubblewrap, system libraries and CLI installation.";

async function dedicated(root: string) {
  const dir = join(root, "codex-stage");
  const binary = join(dir, "codex");
  const auth = join(dir, "login", "auth.json");
  if (
    !(await lstat(dir).catch(() => undefined))?.isDirectory() ||
    !(await lstat(binary).catch(() => undefined))?.isFile() ||
    !(await access(binary, constants.X_OK).then(
      () => true,
      () => false,
    ))
  )
    throw new Error(`Install standalone codex-cli ${version} at codex-stage/codex`);
  const login = await lstat(auth).catch(() => undefined);
  if (
    !(await lstat(join(dir, "login")).catch(() => undefined))?.isDirectory() ||
    !login?.isFile() ||
    login.nlink !== 1 ||
    login.uid !== process.getuid?.() ||
    (login.mode & 0o7777) !== 0o600
  )
    throw new Error(
      "Codex needs a private CLI file login at codex-stage/login/auth.json (mode 0600)",
    );
  return { binary, auth };
}

async function sandbox(
  { binary, auth }: { binary: string; auth: string },
  signal: AbortSignal,
  skill?: string,
) {
  const mounts = [
    ...(await nativeMounts(binary, signal, false)),
    "--ro-bind",
    binary,
    "/bin/codex",
    "--tmpfs",
    "/review",
    "--remount-ro",
    "/review",
    "--chdir",
    "/review",
    "--dir",
    codexHome,
    "--setenv",
    "HOME",
    "/home/stage",
    "--setenv",
    "CODEX_HOME",
    codexHome,
    "--setenv",
    "PATH",
    "/bin",
  ];
  // Probe without exposing the login.
  return (signedIn: boolean) => ({
    command: "/usr/bin/bwrap",
    args: [
      ...mounts,
      ...(signedIn ? ["--ro-bind", auth, `${codexHome}/auth.json`] : []),
      ...(signedIn && skill ? ["--ro-bind", skill, `${codexHome}/${wikiPath}`] : []),
      "--",
      "/bin/codex",
    ],
  });
}

export async function checkCodex(root: string, command?: ReviewCommand, cli?: "installed") {
  const cwd = await mkdtemp(join(tmpdir(), "spore-probe-"));
  try {
    await prepare(root, command, AbortSignal.timeout(6000), cwd, cli);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function prepare(
  root: string,
  command: ReviewCommand | undefined,
  signal: AbortSignal,
  cwd: string,
  cli?: "installed",
  access?: "isolated" | "workspace",
) {
  const installed = cli && !command ? await installedCli("codex") : undefined;
  const launch = command
    ? () => command
    : await sandbox(
        installed ?? (await dedicated(root)),
        signal,
        access ? join(cwd, wikiPath) : undefined,
      );
  const probe = launch(false);
  const result = await promisify(execFile)(probe.command, [...probe.args, "--version"], {
    cwd,
    env: {},
    signal,
    timeout: 5000,
    maxBuffer: 4096,
  }).catch(() => {
    throw new Error(launchError);
  });
  if (!Check(Type.Literal(`codex-cli ${version}`), result.stdout.trim()))
    throw new Error(`Unsupported Codex CLI. Install codex-cli ${version}`);
  await installed?.verify();
  signal.throwIfAborted();
  return launch;
}

export async function codexProcess(
  root: string,
  command: ReviewCommand | undefined,
  signal: AbortSignal,
  receive: (line: string) => void,
  fail: (reason: string) => void,
  access?: "isolated" | "workspace",
  cli?: "installed",
) {
  const cwd = await mkdtemp(join(tmpdir(), "spore-codex-"));
  const cleanup = () => rm(cwd, { recursive: true, force: true });
  try {
    const launch = await prepare(root, command, signal, cwd, cli, access);
    if (access) projectWiki(root, "codex", cwd, access === "workspace");
    const app = launch(true);
    const child = spawn(
      app.command,
      [
        ...app.args,
        "app-server",
        "--stdio",
        "--strict-config",
        ...disabled.flatMap((name) => ["--disable", name]),
      ],
      {
        cwd,
        env: {},
        detached: true,
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    let ending = false;
    let total = 0;
    let buffer = "";
    const decoder = new TextDecoder("utf-8", { fatal: true });
    child.stdout.on("data", (chunk: Buffer) => {
      if (signal.aborted) return;
      total += chunk.length;
      if (total > 16 * 1024 * 1024) return fail("Codex output exceeds limit");
      try {
        buffer += decoder.decode(chunk, { stream: true });
        while (!signal.aborted) {
          const end = buffer.indexOf("\n");
          if ((end < 0 ? buffer.length : end) > 2 * 1024 * 1024)
            return fail("Codex message exceeds limit");
          if (end < 0) break;
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          receive(line);
        }
      } catch {
        fail("Invalid Codex protocol message");
      }
    });
    child.on("error", () => fail(launchError));
    child.stdin.on("error", () => fail("Codex input failed"));
    child.stdout.on("error", () => fail("Codex transport failed"));
    child.stdout.once("end", () => {
      try {
        if (decoder.decode() || buffer || !ending) fail("Codex stream ended unexpectedly");
      } catch {
        fail("Invalid Codex output");
      }
    });
    const closed = new Promise<void>((resolve) =>
      child.once("close", (code) => {
        if (!ending || code !== 0 || !child.stdout.readableEnded || !child.stdin.writableFinished)
          fail("Codex did not shut down cleanly");
        resolve();
      }),
    );
    async function closedWithin(ms: number) {
      const timeout = Promise.withResolvers<boolean>();
      const timer = setTimeout(() => timeout.resolve(false), ms);
      try {
        return await Promise.race([closed.then(() => true), timeout.promise]);
      } finally {
        clearTimeout(timer);
      }
    }
    function send(message: object) {
      if (ending || !child.stdin.writable) throw new Error("Codex input closed");
      const frame = `${JSON.stringify(message)}\n`;
      if (Buffer.byteLength(frame) > 1024 * 1024) throw new RangeError("Codex input exceeds 1 MiB");
      child.stdin.write(frame);
    }
    return {
      send,
      end() {
        ending = true;
        child.stdin.end();
        return closed;
      },
      async dispose(interrupt?: object) {
        if (interrupt && !ending && child.stdin.writable) {
          try {
            send(interrupt);
            child.stdin.end();
            await closedWithin(500);
          } catch {
            fail("Codex interrupt failed");
          }
        }
        // A descendant may still own stdout after the group leader has exited.
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        } finally {
          child.stdin.destroy();
          child.stdout.destroy();
          await cleanup();
        }
        if (!(await closedWithin(1000))) throw new Error("Codex cleanup timed out");
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
