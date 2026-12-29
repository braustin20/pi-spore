import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { npmTools, reviewLibraries } from "@pi-spore/module-api/node";
import type { ActionView } from "@pi-spore/shared";
import type { ProvidedAction } from "./contract.js";
import { npmInput, verifyArchive } from "./npm-input.js";

const runner = "/usr/bin/systemd-run";
function command(action: ActionView) {
  const { run } = action;
  if (action.source !== "default" && !action.shell && Array.isArray(run)) {
    if (run[0] === "node") {
      const paths = run.slice(run[1] === "--check" || run[1] === "--test" ? 2 : 1);
      if (
        paths.length &&
        paths.every((path) => !path.startsWith("-") && /^(?:[\w-]+\/)*\w[\w.-]*$/.test(path))
      )
        return { npm: false, run };
    }
    let i = 0;
    if (run[0] === "env") {
      i++;
      while (run[i] === "-u" && /^PI_SPORE_[A-Z_]+$/.test(run[i + 1] ?? "")) i += 2;
      if (i === 1) throw new Error("Isolated env permits only PI_SPORE unsets");
    }
    const script = run.slice(i).join(" ");
    if (
      action.source === "project file" &&
      !run.some((arg) => /\s/.test(arg)) &&
      ((action.name === "check" && script === "npm run check") ||
        (action.name === "test" && script === "npm test"))
    )
      return { npm: true, run };
  }
  throw new Error(
    `Isolated ${action.name} requires a project argv action: node [--check|--test] file..., npm run check or npm test`,
  );
}

// Bootstrap before project code runs. No shell expansion, and npm replaces this process.
const unpack = `
process.on('uncaughtException', () => { console.error('Isolated npm preparation failed'); process.exit(125); });
const fs = require('node:fs');
const [expected,build,...argv] = process.argv.slice(1);
const hash = require('node:crypto').createHash('sha256');
fs.createReadStream('/inputs.tar').on('data', chunk=>hash.update(chunk)).on('end',()=>{
 if (hash.digest('hex') !== expected) throw Error('Changed npm archive');
 fs.cpSync('/src','/work',{recursive:true});
 fs.writeFileSync('/tmp/.gitconfig','[user]\\n name = Sandbox\\n email = sandbox@example.invalid\\n');
 require('node:child_process').execFileSync('/usr/bin/tar',['-xf','/inputs.tar','-C','/'],{stdio:'inherit'});
 if (build === 'tsc') {
   console.log('Building test inputs: tsc -b');
   require('node:child_process').execFileSync('/work/node_modules/.bin/tsc',['-b'],{stdio:'inherit'});
 }
 process.execve('/usr/bin/'+argv[0],argv,process.env);
});`;

async function sandbox(
  signal: AbortSignal,
  home: string,
  project: string,
  npm: boolean,
  pin?: string,
) {
  const base = [
    "--user",
    "--scope",
    "--quiet",
    "-p",
    npm ? "TasksMax=4096" : "TasksMax=64",
    "-p",
    npm ? "MemoryMax=12G" : "MemoryMax=768M",
    "-p",
    "MemorySwapMax=0",
    "-p",
    npm ? "CPUQuota=2400%" : "CPUQuota=200%",
    "-p",
    npm ? "RuntimeMaxSec=620" : "RuntimeMaxSec=320",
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
    npm ? "2147483648" : "67108864",
    "--tmpfs",
    "/tmp",
    "--setenv",
    "HOME",
    "/tmp",
    "--setenv",
    "PATH",
    "/bin",
  ];
  if (!npm)
    return {
      args: [
        ...base,
        ...(await reviewLibraries(process.execPath, signal, false)),
        "--ro-bind",
        process.execPath,
        "/bin/node",
      ],
    };
  const profile = npmInput(home, project);
  if (!profile || pin !== profile.pin)
    throw new Error("Provision the pinned isolated npm profile for this project");
  const tools = await npmTools(signal);
  if (tools.hash !== profile.tools) throw new Error("Isolated npm toolchain changed");
  const path = await verifyArchive(home, project, profile.archive, signal);
  return {
    archive: profile.archive,
    build: profile.build,
    args: [
      ...base,
      ...tools.args,
      "--dir",
      "/usr/share/git-core/templates/info",
      "--proc",
      "/proc",
      "--ro-bind",
      "/dev/null",
      "/proc/cmdline",
      "--tmpfs",
      "/proc/sys",
      "--symlink",
      "usr/bin",
      "/bin",
      "--symlink",
      "/npm/bin/npm-cli.js",
      "/usr/bin/npm",
      "--symlink",
      "git",
      "/usr/bin/git-upload-pack",
      "--symlink",
      "git",
      "/usr/bin/git-receive-pack",
      "--ro-bind",
      path,
      "/inputs.tar",
      "--size",
      "2147483648",
      "--tmpfs",
      "/work",
      "--size",
      "67108864",
      "--tmpfs",
      "/npm",
      "--setenv",
      "npm_config_offline",
      "true",
      "--setenv",
      "npm_config_update_notifier",
      "false",
    ],
  };
}
export async function checkIsolation(
  actions: ActionView[],
  home: string,
  project: string,
  pin?: string,
) {
  const modes = new Set(actions.map((action) => command(action).npm));
  for (const npm of modes) {
    const signal = AbortSignal.timeout(30000);
    const { args } = await sandbox(signal, home, project, npm, pin);
    try {
      await promisify(execFile)(runner, [...args, "--", "/bin/node", "--version"], {
        signal,
        cwd: "/",
        env: { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR },
      });
    } catch {
      throw new Error(
        "Isolated checks need Linux bubblewrap with user namespaces, standalone Node, GNU readelf and a systemd user manager with resource controls",
      );
    }
  }
}
export function isolatedAction(
  action: ActionView,
  files: ReadonlyMap<string, string | Buffer>,
  home: string,
  project: string,
  pin?: string,
): ProvidedAction["prepare"] {
  const { run, npm } = command(action);
  return async ({ signal, log }) => {
    const { args, archive, build } = await sandbox(signal, home, project, npm, pin);
    const root = await mkdtemp("/tmp/spore-check-");
    const cleanup = () => rmSync(root, { recursive: true, force: true });
    try {
      for (const [path, text] of files) {
        signal.throwIfAborted();
        if (
          path !== ".gitignore" &&
          path !== ".nvmrc" &&
          !path.split("/").every((part) => /^[\w-][\w.-]*$/.test(part))
        )
          throw new Error("Unsafe snapshot path");
        const target = join(root, path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, text, { flag: "wx" });
      }
      if (npm) log(`isolated npm profile ${pin} argv ${JSON.stringify(run)}\n`);
      return {
        argv: [
          runner,
          ...args,
          "--ro-bind",
          root,
          npm ? "/src" : "/work",
          "--chdir",
          "/work",
          "--",
          "/bin/node",
          ...(archive
            ? ["-e", unpack, archive, build && action.name === "test" ? "tsc" : "none", ...run]
            : run.slice(1)),
        ],
        timeoutMs: npm ? 600000 : 300000,
        ...(npm && {
          after: async (code: number | null) => {
            if (code === 125)
              throw new Error(
                "Isolated npm setup failed or command returned reserved exit code 125",
              );
          },
        }),
        isolated: { cleanup },
      };
    } catch (error) {
      cleanup();
      throw error;
    }
  };
}
