import { createHash } from "node:crypto";
import {
  constants as c,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, matchesGlob, normalize } from "node:path";
import { containsCredentialPattern, type PipelineStage } from "@pi-spore/shared";
import Type from "typebox";
import { Check } from "typebox/value";
import { type NativeServices, nativeCheckout, type WorkerAttempt } from "./native-worker.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const unsafe = () =>
  new Error(
    "Isolated access requires an unchanged clean worktree, regular public UTF-8 sources, no filters, links, ignored or copied sources or credential matches",
  );
const pathSchema = Type.String({
  pattern: "^(?:[\\w-][\\w.-]*/){0,16}[\\w-][\\w.-]*$",
  maxLength: 240,
});
const entry = Type.String({
  pattern: "^100(644|755) blob ([a-f0-9]{40}|[a-f0-9]{64}) +[0-9]+\\t[^\\t\\n\\r]+$",
});
const privateName =
  /(^|[./_-])(env|secrets?|credentials?|passwords?|tokens?|private|keys?|auth|api[-_]?key|id_rsa|id_ed25519|config\.local|config\.toml|node_modules|vendor)([./_-]|$)|\.(pem|key|p12|pfx|keystore|jks)$/i;
const instruction = /(^|\/)(AGENTS(\.override)?|CLAUDE)\.md$/i;
const hidden = (name: string) => name === ".pi-spore/config.toml" || name === ".gitignore";
const editable = (path: string) =>
  /\.(?:ts|tsx|js|mjs|jsx|py|cs|rs|go|java|md|txt)$/.test(path) &&
  !instruction.test(path) &&
  !/(^|[./_-])(config|settings|hooks?|setup|scripts?|build|auth|keys?)([./_-]|$)/i.test(path);

// Anchor each component to its open parent. A creation never replaces an existing path.
function file(
  root: string,
  path: string,
  expected: string | undefined,
  change?: { next: string | undefined },
) {
  const parts = path.split("/");
  const name = parts.pop();
  if (!name || !Check(pathSchema, path)) throw unsafe();
  const flags = c.O_DIRECTORY | c.O_NOFOLLOW | c.O_RDONLY;
  const fds = [openSync(root, flags)];
  const child = (part: string) => `/proc/self/fd/${fds.at(-1)}/${part}`;
  try {
    for (const part of parts) {
      fds.push(openSync(child(part), flags));
      if (lstatSync(child(".git"), { throwIfNoEntry: false })) throw unsafe();
    }
    const target = child(name);
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (expected === undefined) {
      if (stat) throw unsafe();
      if (change?.next !== undefined)
        writeFileSync(target, change.next, { flag: "wx", mode: 0o644 });
      return;
    }
    if (
      !stat?.isFile() ||
      stat.nlink !== 1 ||
      stat.mode & 0o7111 ||
      stat.size !== Buffer.byteLength(expected)
    )
      throw unsafe();
    const fd = openSync(target, c.O_RDONLY | c.O_NONBLOCK | c.O_NOFOLLOW);
    fds.push(fd);
    const opened = fstatSync(fd);
    if (
      opened.dev !== stat.dev ||
      opened.ino !== stat.ino ||
      !readFileSync(fd).equals(Buffer.from(expected))
    )
      throw unsafe();
    if (change) {
      unlinkSync(target);
      if (change.next !== undefined)
        writeFileSync(target, change.next, { flag: "wx", mode: 0o644 });
    }
    return `${stat.dev}:${stat.ino}`;
  } finally {
    for (const fd of fds.reverse()) closeSync(fd);
  }
}

export async function isolatedInput(
  services: NativeServices,
  workspaceId: string,
  stage: PipelineStage,
  brief: string,
  gates: string[],
  attempt?: WorkerAttempt,
) {
  const { actions } = services;
  const { guard, git, object, cwd, admin, project, protection, ref, base } = await nativeCheckout(
    services,
    workspaceId,
    attempt,
    true,
  );
  const worker = stage.role === "worker";
  if (
    worker &&
    (project.traits.some((trait) => trait.id === "unity") ||
      lstatSync(join(cwd, "ProjectSettings", "ProjectVersion.txt"), { throwIfNoEntry: false }))
  )
    throw new Error("Unity editors can execute proposed changes outside isolation. Use Pi.");
  if (containsCredentialPattern(brief)) throw unsafe();
  const allowed = (path: string) => {
    if (!Check(pathSchema, path) || privateName.test(path)) return false;
    let prefix = "";
    for (const part of path.split("/")) {
      prefix = prefix ? `${prefix}/${part}` : part;
      if (
        protection.copied.includes(prefix) ||
        protection.patterns.some((pattern) =>
          matchesGlob(prefix, normalize(pattern).replace(/\/$/, "")),
        )
      )
        return false;
    }
    return true;
  };
  const paths = (raw: string) => raw.split("\0").filter(Boolean);
  const config = paths(
    await git(["config", "--local", "--no-includes", "--name-only", "--null", "--list"]),
  );
  const common = join(project.path, ".git");
  if (
    config.some(
      (key) =>
        !/^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode)|user\.(name|email)|remote\.[\w-]+\.(url|fetch|pushurl)|branch\.[\w./-]+\.(remote|merge)|extensions\.objectformat)$/i.test(
          key,
        ),
    ) ||
    (await git(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"])) !==
      `${cwd}\n${common}` ||
    (await git(["rev-parse", "--is-shallow-repository"])) !== "false" ||
    (await git(["for-each-ref", "--format=%(objectname)", "refs/replace/"])) ||
    ["info/grafts", "info/attributes", "objects/info/alternates"].some((path) =>
      lstatSync(join(common, path), { throwIfNoEntry: false }),
    )
  )
    throw new Error(
      "Isolated stages need standard local Git settings and complete history without custom hooks, filters, alternate objects or replacements",
    );
  if (worker && !(config.includes("user.name") && config.includes("user.email")))
    throw new Error(
      "Configure the repository-local Git author name and email before isolated coding",
    );
  const head = await object(["rev-parse", "--verify", "HEAD"]);
  const baseId = await object(["rev-parse", "--verify", `${base}^{commit}`]);
  const verify = async (expected = head) => {
    if (
      (await object(["rev-parse", "--verify", "HEAD"])) !== expected ||
      (await object(["rev-parse", "--verify", `${base}^{commit}`])) !== baseId ||
      (await git(["symbolic-ref", "--no-recurse", "HEAD"])) !== ref ||
      (await git(["rev-parse", "--absolute-git-dir"])) !== admin ||
      [
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "rebase-apply",
        "rebase-merge",
        "sequencer",
        "index.lock",
      ].some((name) => lstatSync(join(admin, name), { throwIfNoEntry: false }))
    )
      throw unsafe();
  };
  const clean = async (expected = head) => {
    await verify(expected);
    if (
      (await git([
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignore-submodules=none",
      ])) ||
      (await git(["ls-files", "-v", "-z"]))
        .split("\0")
        .some((line) => line && !line.startsWith("H "))
    )
      throw unsafe();
  };
  const rows = paths(await git(["ls-tree", "-rlz", head]));
  if (rows.length > 4096) throw new Error("Isolated snapshot exceeds 4096 files");
  const ignored = new Set(
    paths(await git(["ls-files", "--cached", "--ignored", "--exclude-standard", "-z"])),
  );
  const blobs = new Map<string, string>();
  let total = 0;
  for (const row of rows) {
    const [info, path] = row.split("\t");
    if (!info || !path || !Check(entry, row)) throw unsafe();
    if (hidden(path)) continue;
    const [mode, , oid, size] = info.split(/ +/);
    if (!allowed(path) || ignored.has(path) || !oid || mode !== "100644") {
      if (
        worker ||
        instruction.test(path) ||
        ["docs/index.md", "docs/architecture.md"].includes(path)
      )
        throw unsafe();
      continue;
    }
    total += Number(size);
    if (Number(size) > 4 * 1024 * 1024 || total > 32 * 1024 * 1024)
      throw new Error("Isolated snapshot exceeds 4 MiB per file or 32 MiB total");
    blobs.set(path, oid);
  }
  if (!blobs.size) throw unsafe();
  const changed = paths(
    await git([
      "diff",
      "--name-only",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "-z",
      `${baseId}...${head}`,
    ]),
  );
  // A rename cannot make a private source public, even if it predates this branch.
  const sources = new Set([...blobs.keys(), ...changed]);
  const history = paths(
    await git([
      "log",
      "--full-history",
      "--format=",
      "--no-notes",
      "--no-show-signature",
      "--diff-merges=separate",
      "--no-ext-diff",
      "--no-textconv",
      "--name-status",
      "-z",
      "--find-renames",
      "--diff-filter=R",
      head,
      "--",
    ]),
  );
  for (let i = 0; i < history.length; i += 3) {
    const old = history[i + 1],
      next = history[i + 2];
    if (!old || !next || !/^R[0-9]+$/.test(history[i] ?? "")) throw unsafe();
    if (sources.has(next)) sources.add(old);
  }
  if (
    sources.size > 8192 ||
    [...sources].some((path) => !allowed(path) || ignored.has(path)) ||
    (await git(["check-ignore", "--no-index", "--stdin", "-z"], `${[...sources].join("\0")}\0`))
  )
    throw unsafe();
  const batch = Buffer.from(
    `${await git(["cat-file", "--batch"], `${[...blobs.values()].join("\n")}\n`)}\n`,
  );
  const files = new Map<string, string>();
  const identities = new Map<string, string | undefined>();
  let offset = 0;
  for (const [path, oid] of blobs) {
    const end = batch.indexOf(10, offset);
    const header = batch.toString("ascii", offset, end);
    const size = Number(header.split(" ")[2]);
    if (!Number.isSafeInteger(size) || size < 0 || header !== `${oid} blob ${size}`) throw unsafe();
    const text = batch.toString("utf8", end + 1, end + 1 + size);
    offset = end + size + 2;
    if (text.includes("\0") || containsCredentialPattern(text) || batch[offset - 1] !== 10)
      throw unsafe();
    files.set(path, text);
    if (worker) identities.set(path, file(cwd, path, text));
  }
  if (offset !== batch.length) throw unsafe();
  const definitions = worker ? await actions.list(workspaceId) : [];
  if (definitions.some((action) => action.name === "teardown"))
    throw new Error("Isolated coding cannot protect a host teardown action from proposed code");
  const checks = gates.map((name) => {
    const action = definitions.find((a) => a.name === name);
    if (!action || action.localOnly)
      throw new Error(`Missing mandatory isolated project action ${name}`);
    return { name, hash: actions.hash(action), action };
  });
  await clean();
  const original = new Map(files);
  let size = total;
  const edits = new Set<string>();
  const revision = { head, base: baseId, changed };
  const packet = JSON.stringify({
    brief,
    head,
    reading: [...files.keys()].filter(
      (path) => instruction.test(path) || ["docs/index.md", "docs/architecture.md"].includes(path),
    ),
    skill: "project-wiki",
    context7: stage.context7,
  });
  const pin = digest([
    packet,
    stage,
    revision,
    ref,
    base,
    admin,
    protection,
    checks,
    [...identities],
    [...blobs],
  ]);
  const checkPath = async (path: string) => {
    if (
      !worker ||
      !allowed(path) ||
      !editable(path) ||
      ![...original.keys()].some((name) => dirname(name) === dirname(path)) ||
      (await git(["check-ignore", "--no-index", "--", path])) ||
      (await git(["check-attr", "filter", "--", path])) !== `${path}: filter: unspecified` ||
      file(cwd, path, original.get(path)) !== identities.get(path)
    )
      throw unsafe();
  };
  return {
    files,
    head,
    packet,
    pin,
    verify,
    checks,
    revision,
    edits,
    async edit(path: string, next?: string) {
      if (
        !attempt ||
        (next === undefined && !files.has(path)) ||
        (next !== undefined &&
          (!next.isWellFormed() ||
            next.includes("\0") ||
            containsCredentialPattern(next) ||
            Buffer.byteLength(next) > 262144))
      )
        throw unsafe();
      await checkPath(path);
      size += Buffer.byteLength(next ?? "") - Buffer.byteLength(files.get(path) ?? "");
      if (size > 32 * 1024 * 1024 || (next !== undefined && !files.has(path) && files.size >= 4096))
        throw unsafe();
      if (next === undefined) files.delete(path);
      else files.set(path, next);
      if (next === original.get(path)) edits.delete(path);
      else edits.add(path);
      if (edits.size > 64) throw unsafe();
    },
    async commit() {
      if (!worker || !attempt || !edits.size) throw unsafe();
      await clean();
      const index = [];
      for (const path of edits) {
        await checkPath(path);
        const next = files.get(path);
        const oid =
          next === undefined
            ? "0".repeat(head.length)
            : await object(["hash-object", "-w", "--stdin"], next);
        if (next === undefined) blobs.delete(path);
        else blobs.set(path, oid);
        index.push(`${next === undefined ? "0" : "100644"} ${oid}\t${path}\0`);
      }
      await clean();
      guard();
      for (const path of edits) file(cwd, path, original.get(path), { next: files.get(path) });
      await git(["update-index", "-z", "--index-info"], index.join(""));
      const tree = await object(["write-tree"]);
      const actual = paths(await git(["ls-tree", "-rz", tree])).sort();
      const expected = [...blobs].map(([name, id]) => `100644 blob ${id}\t${name}`);
      for (const row of rows)
        if (hidden(row.split("\t")[1] ?? "")) expected.push(row.replace(/ +[0-9]+\t/, "\t"));
      if (JSON.stringify(actual) !== JSON.stringify(expected.sort())) throw unsafe();
      const commit = await object([
        "commit-tree",
        tree,
        "-p",
        head,
        "-m",
        "Implement isolated workspace change",
      ]);
      await verify();
      for (const path of edits) file(cwd, path, files.get(path));
      await git(["update-ref", "--no-deref", ref, commit, head]);
      await clean(commit);
      return commit;
    },
  };
}
