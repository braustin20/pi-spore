// Trusted operator command. Run from a reviewed, built distribution and a separate, reviewed Git tree.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  createReadStream,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { npmTools } from "@pi-spore/module-api/node";
import { containsCredentialPattern } from "@pi-spore/shared";
import Type from "typebox";
import { Check } from "typebox/value";

const [out, cache, ...addons] = process.argv.slice(2);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const git = (...args) =>
  execFileSync("/usr/bin/git", ["--no-lazy-fetch", "--no-replace-objects", ...args], {
    env: { PATH: "/usr/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
const files = {};
const manifests = [];
const rows = git("ls-tree", "-rz", "HEAD").toString().split("\0").filter(Boolean);
for (const row of rows) {
  const match = /^100644 blob ([a-f0-9]{40,64})\t([\w./-]+)$/.exec(row);
  if (!match || match[2].split("/").includes("..")) throw new Error("Unsupported tree");
  const [, oid, path] = match;
  const manifest = /(^|\/)package(-lock)?\.json$/.test(path) || path === ".nvmrc";
  if (!manifest && !/\.(?:md|tsx?|m?js|png)$/.test(path)) continue;
  const bytes = git("cat-file", "blob", oid);
  if (manifest) manifests.push([path, bytes.toString()]);
  else if (
    path.endsWith(".png") ||
    /(^|[./_-])(credentials?|tokens?|private|keys?)([./_-]|$)/i.test(path) ||
    containsCredentialPattern(bytes.toString())
  )
    files[path] = hash(bytes);
}
if (!out) {
  console.log(JSON.stringify(files, null, 2));
  process.exit(0);
}
if (!cache || !process.env.APPROVED_PUBLIC_FILES)
  throw new Error("Supply output directory, offline cache and APPROVED_PUBLIC_FILES");
const approved = JSON.parse(readFileSync(process.env.APPROVED_PUBLIC_FILES, "utf8"));
if (JSON.stringify(approved) !== JSON.stringify(files))
  throw new Error("Review the public file hashes again");
const packages = new Map(manifests);
const build = process.env.ISOLATED_BUILD === "tsc";
if (
  build &&
  !Check(
    Type.Object({
      scripts: Type.Object({ check: Type.String({ pattern: "(?:^|&&\\s*)tsc -b$" }) }),
    }),
    JSON.parse(packages.get("package.json")),
  )
)
  throw new Error("Build requires a project check ending in tsc -b");
const lock = JSON.parse(packages.get("package-lock.json"));
const registry = Type.Object({
  resolved: Type.String({ pattern: "^https://registry[.]npmjs[.]org/" }),
  integrity: Type.String({ pattern: "^sha512-[A-Za-z0-9+/]{86}==$" }),
});
const workspace = Type.Object({
  link: Type.Literal(true),
  resolved: Type.String({ pattern: "^[\\w-]+(?:/[\\w-]+)*$" }),
});
if (
  !Check(
    Type.Object({
      lockfileVersion: Type.Literal(3),
      packages: Type.Record(Type.String(), Type.Object({})),
    }),
    lock,
  )
)
  throw new Error("Require npm lockfile v3");
for (const [name, dep] of Object.entries(lock.packages)) {
  if (!name.split("/").includes("node_modules")) continue;
  if (
    Check(registry, dep) ||
    (Check(workspace, dep) && packages.has(`${dep.resolved}/package.json`)) ||
    (dep.inBundle === true && !dep.resolved)
  )
    continue;
  throw new Error("Require pinned registry packages or local workspaces");
}
const tmp = mkdtempSync("/tmp/spore-pack-");
try {
  const work = join(tmp, "work");
  for (const [path, text] of manifests) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), text, { flag: "wx" });
  }
  const npm = resolve(dirname(process.execPath), "../lib/node_modules/npm");
  const env = { HOME: tmp, PATH: `${dirname(process.execPath)}:/usr/bin` };
  execFileSync(
    process.execPath,
    [
      join(npm, "bin/npm-cli.js"),
      "ci",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--cache",
      resolve(cache),
      "--userconfig=/dev/null",
      `--globalconfig=${tmp}/none`,
    ],
    { cwd: work, env, stdio: "ignore", timeout: 120000 },
  );
  for (const spec of addons) {
    const [dest, digest, src] = spec.split(":");
    if (
      !/^node_modules\/(?:@?[\w-]+\/)+[\w-]+\.node$/.test(dest) ||
      !lstatSync(src).isFile() ||
      hash(readFileSync(src)) !== digest
    )
      throw new Error("Supply a verified native addon: destination:sha256:source");
    const target = join(work, dest);
    mkdirSync(dirname(target), { recursive: true });
    if (realpathSync(dirname(target)) !== dirname(target))
      throw new Error("Linked native addon parent");
    copyFileSync(src, target);
  }
  if (realpathSync(npm) !== npm) throw new Error("Use a regular standalone Node installation");
  cpSync(npm, join(tmp, "npm"), {
    recursive: true,
    verbatimSymlinks: true,
    filter: (path) => !path.split("/").at(-1).startsWith("."),
  });
  const trees = [
    "npm",
    ...readdirSync(work, { recursive: true, withFileTypes: true })
      .filter(
        (entry) =>
          entry.name === "node_modules" &&
          entry.isDirectory() &&
          !entry.parentPath.split("/").includes("node_modules"),
      )
      .map((entry) => join(entry.parentPath, entry.name).slice(tmp.length + 1)),
  ];
  for (const tree of trees) {
    for (const entry of readdirSync(join(tmp, tree), { recursive: true, withFileTypes: true })) {
      if (/^(\.git|\.npmrc|\.env(?:\..*)?)$/.test(entry.name))
        throw new Error("Remove private package inputs");
      if (entry.isFile() || entry.isDirectory()) continue;
      const path = join(entry.parentPath, entry.name);
      if (
        !entry.isSymbolicLink() ||
        readlinkSync(path).startsWith("/") ||
        !realpathSync(path).startsWith(`${join(tmp, tree.split("/")[0])}/`)
      )
        throw new Error("Unsafe offline package link");
    }
  }
  const tools = (await npmTools(AbortSignal.timeout(30000))).hash;
  mkdirSync(out, { mode: 0o700 });
  const tar = join(out, "inputs.tar");
  execFileSync("/usr/bin/tar", ["-cf", resolve(tar), "--", ...trees], { cwd: tmp, env });
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(tar)) digest.update(chunk);
  const archive = digest.digest("hex");
  const inputs = hash(JSON.stringify(manifests.sort()));
  const profile = JSON.stringify({ archive, tools, inputs, build, publicFiles: files });
  writeFileSync(join(out, "profile.json"), profile, { flag: "wx" });
  console.log({ archive, tools, inputs, profile: hash(profile) });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
