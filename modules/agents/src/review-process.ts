import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import { reviewLibraries } from "@pi-spore/module-api/node";
import Type from "typebox";
import { Check } from "typebox/value";
import { installedCli } from "./installed-cli.js";
import { projectWiki } from "./native-skill.js";

export interface ReviewCommand {
  command: string;
  args: string[];
}

const flags = [
  "acp",
  "--sandbox",
  "--process-per-session",
  "--include-default-customizations=false",
  "--disable-telemetry",
];

export async function nativeMounts(binary: string, signal: AbortSignal, relay: boolean) {
  return [
    "--die-with-parent",
    "--unshare-all",
    "--share-net",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    ...(await reviewLibraries(binary, signal, relay)),
    ...[
      "/etc/ssl/certs/ca-certificates.crt",
      "/etc/resolv.conf",
      "/etc/hosts",
      "/etc/nsswitch.conf",
    ].flatMap((path) => ["--ro-bind-try", path, path]),
  ];
}

async function dedicated(root: string) {
  const dir = join(root, "antigravity-review");
  const home = join(dir, "home");
  const binary = join(dir, "agy");
  await access(binary, constants.X_OK).catch(() => {
    throw new Error("Install the official agy executable at antigravity-review/agy");
  });
  const seed = await readdir(home, { recursive: true, withFileTypes: true }).catch(() => {
    throw new Error("Missing isolated Antigravity login in antigravity-review/home");
  });
  if (
    !seed.some((entry) => entry.isFile()) ||
    seed.some(
      (entry) =>
        !entry.isDirectory() &&
        (!entry.isFile() ||
          !/^(?:[\w.-]*[._-])?(?:auth|credentials?|tokens?|oauth)(?:[._-][\w.-]+)?$/i.test(
            entry.name,
          )),
    )
  )
    throw new Error(
      "Use an isolated Antigravity login seed with only credential files and no customizations",
    );
  return { binary, login: ["--overlay-src", home, "--tmp-overlay", "/home/reviewer"] };
}

async function local(signal: AbortSignal) {
  const { binary, auth, relative, verify } = await installedCli("agy");
  const args = [
    ...(await nativeMounts(binary, signal, false)),
    "--ro-bind",
    binary,
    "/bin/agy",
    "--dir",
    "/home/reviewer",
    "--setenv",
    "HOME",
    "/home/reviewer",
    "--",
    "/bin/agy",
    "--version",
  ];
  const result = await promisify(execFile)("/usr/bin/bwrap", args, {
    env: {},
    signal,
    timeout: 5000,
    maxBuffer: 4096,
  }).catch(() => {
    throw new Error("Cannot probe installed agy. Check bubblewrap and system libraries.");
  });
  if (!Check(Type.Literal("1.6.4"), result.stdout.trim())) throw new Error("Install agy 1.6.4");
  return { binary, login: ["--ro-bind", auth, `/home/reviewer/${relative}`], verify };
}

export async function checkAntigravity(root: string, command?: ReviewCommand, cli?: "installed") {
  if (command) {
    await access(command.command, constants.X_OK).catch(() => {
      throw new Error("Antigravity executable unavailable");
    });
    return;
  }
  await sandbox(root, "/broker", "/review", AbortSignal.timeout(5000), cli);
  await access("/usr/bin/bwrap", constants.X_OK).catch(() => {
    throw new Error("Install bubblewrap for Antigravity");
  });
}

// No checkout, server home, shell, host tools or shared writable profile in this mount namespace.
async function sandbox(
  root: string,
  socket: string,
  cwd: string,
  signal: AbortSignal,
  cli?: "installed",
): Promise<ReviewCommand> {
  const installed = cli ? await local(signal) : undefined;
  const { binary, login } = installed ?? (await dedicated(root));
  const mounts = await nativeMounts(binary, signal, true);
  await installed?.verify();
  return {
    command: "/usr/bin/bwrap",
    args: [
      ...mounts,
      "--ro-bind",
      binary,
      "/bin/agy",
      "--ro-bind",
      process.execPath,
      "/bin/node",
      "--ro-bind",
      socket,
      "/broker",
      ...login,
      "--ro-bind",
      cwd,
      "/review",
      "--chdir",
      "/review",
      "--setenv",
      "HOME",
      "/home/reviewer",
      "--setenv",
      "PATH",
      "/bin",
      "--",
      "/bin/agy",
    ],
  };
}

const relay = `const socket = require('node:net').connect(process.env.SPORE_SOCKET);
socket.on('error', () => process.exit(1));
socket.on('close', () => process.exit());
socket.write(process.env.SPORE_NONCE + '\\n');
let ping;
process.stdin.pipe(socket, {end: false});
process.stdin.once('end', () => socket.end(ping ? 'eof:' + ping + '\\n' : ''));
require('node:readline').createInterface({input: socket}).on('line', line => {
  if (/^ping:[0-9a-f]{64}$/.test(line)) {
    ping = line;
    socket.write(line + '\\n');
  } else process.stdout.write(line + '\\n');
});`;

function lines(stream: Readable, receive: (line: string) => void, fail: (reason: string) => void) {
  let buffer = "";
  let bytes = 0;
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > 32 * 1024 * 1024) return fail("Antigravity stream exceeds limit");
    buffer += chunk;
    if (buffer.length > 1024 * 1024) return fail("Antigravity message too large");
    while (true) {
      const end = buffer.indexOf("\n");
      if (end < 0) break;
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      receive(line);
    }
  });
  stream.on("end", () => {
    if (buffer.trim()) fail("Incomplete Antigravity message");
  });
}

export async function reviewProcess(
  root: string,
  command: ReviewCommand | undefined,
  callbacks: {
    acp(message: string): void;
    mcp(message: string): Promise<string | undefined>;
    fail(reason: string): void;
    exit(success: boolean): void;
  },
  signal: AbortSignal,
  access?: "isolated" | "workspace",
  cli?: "installed",
) {
  const dir = await mkdtemp(join(tmpdir(), "spore-review-"));
  const cwd = join(dir, "empty");
  const path = join(dir, "broker");
  const nonce = randomBytes(32).toString("hex");
  const server = createServer();
  let client: Socket | undefined;
  const ping = `ping:${randomBytes(32).toString("hex")}`;
  let echo: (() => void) | undefined;
  let closeRequested = false;
  let graceful = false;
  const relayClosed = Promise.withResolvers<void>();
  const disconnected = "Antigravity transport exited unexpectedly: MCP relay disconnected";
  const cleanup = async () => {
    client?.destroy();
    if (server.listening) server.close();
    await rm(dir, { recursive: true, force: true });
  };
  try {
    signal.throwIfAborted();
    const launch = command ?? (await sandbox(root, path, cwd, signal, cli));
    signal.throwIfAborted();
    await mkdir(cwd);
    if (access) projectWiki(root, "antigravity", cwd, access === "workspace");
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      server.listen({ path, signal }, resolve);
    });
    server.on("error", () => callbacks.fail("Antigravity broker failed"));
    server.on("connection", (socket) => {
      if (client) {
        socket.destroy();
        callbacks.fail("Duplicate Antigravity broker connection");
        return;
      }
      client = socket;
      let authenticated = false;
      lines(
        socket,
        (line) => {
          if (!authenticated) {
            if (line !== nonce) return callbacks.fail("Antigravity broker authentication failed");
            authenticated = true;
            return;
          }
          if (echo && line === ping) {
            echo();
            echo = undefined;
            return;
          }
          if (closeRequested && !graceful && line === `eof:${ping}`) {
            graceful = true;
            return;
          }
          void callbacks
            .mcp(line)
            .then((reply) => {
              if (reply && !socket.destroyed) socket.write(`${reply}\n`);
            })
            .catch(() => callbacks.fail("Antigravity workbench refused the request"));
        },
        callbacks.fail,
      );
      socket.on("error", () => callbacks.fail(disconnected));
      socket.once("end", () => {
        if (!graceful && !signal.aborted) callbacks.fail(disconnected);
      });
      socket.once("close", (hadError) => {
        if (signal.aborted) return;
        if (hadError || !socket.readableEnded || !graceful) return callbacks.fail(disconnected);
        relayClosed.resolve();
      });
    });
    signal.throwIfAborted();
    const child = spawn(launch.command, [...launch.args, ...flags], {
      cwd,
      detached: true,
      env: {},
      stdio: ["pipe", "pipe", "ignore"],
    });
    child.on("error", () =>
      callbacks.fail("Cannot launch agy ACP. Check the isolated CLI and bubblewrap installation."),
    );
    child.stdin.on("error", () => callbacks.fail("Antigravity input closed"));
    child.stdout.on("error", () => callbacks.fail("Antigravity transport failed"));
    lines(child.stdout, callbacks.acp, callbacks.fail);
    const closed = new Promise<void>((resolve) =>
      child.once("close", (code) => {
        callbacks.exit(code === 0);
        resolve();
      }),
    );
    return {
      cwd,
      containsCredential: (text: string) => text.includes(nonce),
      mcpServer: {
        name: "spore",
        command: command ? process.execPath : "/bin/node",
        args: ["-e", relay],
        env: [
          { name: "SPORE_SOCKET", value: command ? path : "/broker" },
          { name: "SPORE_NONCE", value: nonce },
        ],
      },
      send(message: Record<string, unknown>) {
        if (message.method === "session/close") closeRequested = true;
        child.stdin.write(`${JSON.stringify(message)}\n`);
      },
      async beginClose() {
        // ACP and MCP are independent streams. An end_turn can overtake an earlier relay EOF.
        if (!client?.readable || !client.writable) throw new Error(disconnected);
        const reply = Promise.withResolvers<void>();
        echo = reply.resolve;
        client.write(`${ping}\n`);
        await reply.promise;
      },
      end() {
        child.stdin.end();
        return relayClosed.promise;
      },
      async dispose() {
        if (child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
        }
        await closed;
        await cleanup();
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
