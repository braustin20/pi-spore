import type { Exec } from "@pi-spore/module-api";
import Type from "typebox";
import { Check } from "typebox/value";

const names = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
const entry = Type.String({
  pattern: "^100(?:644|755) blob (?:[0-9a-f]{40}|[0-9a-f]{64}) +[0-9]+\\t[^\\t\\r\\n]+$",
});
const reading = Type.String({
  pattern: "^(?:README|CONTRIBUTING|docs/(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]+)\\.md$",
});
const instructions = Type.String({ pattern: "^[^\\u0000]*$" });
const limit = 512 * 1024;
const tooLarge = () => new Error("Native review instruction set too large. Use Pi review.");

function candidates(paths: readonly string[] | undefined) {
  if (!paths?.length) throw new Error("Missing native review paths");
  const dirs = new Set([""]);
  for (const path of paths) {
    const parts = path.split("/");
    if (parts.some((part) => !part || part === "." || part === ".." || /[\r\n\t\0]/.test(part)))
      throw new Error("Invalid native review path");
    let dir = "";
    for (const part of parts.slice(0, -1)) {
      dir += `${part}/`;
      dirs.add(dir);
      if (dirs.size > 256) throw tooLarge();
    }
  }
  return [...dirs].sort().flatMap((dir) => names.map((name) => dir + name));
}

/** Only regular blobs at the pinned commit. Never follow checkout links or infer paths from prose. */
export async function projectInstructions(
  exec: Exec,
  cwd: string,
  head: string,
  paths: readonly string[] | undefined,
) {
  const git = async (...args: string[]) => {
    const result = await exec("git", ["--literal-pathspecs", ...args], {
      cwd,
      timeoutMs: 15000,
      encoding: "buffer",
    });
    if (result.code)
      throw new Error("Could not read committed project instructions for native review");
    return new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
  };
  const files: { name: string; text: string }[] = [];
  let remaining = limit;
  const collect = async (wanted: string[], required: boolean) => {
    if (!wanted.length) return;
    if (Buffer.byteLength(wanted.join("\0")) > 64 * 1024) throw tooLarge();
    const tree = await git("ls-tree", "-lz", head, "--", ...wanted);
    const blobs = new Map<string, string>();
    for (const line of tree.split("\0").filter(Boolean)) {
      if (!Check(entry, line))
        throw new Error("Native review needs regular committed instruction and reading files");
      const [info, name] = line.split("\t") as [string, string];
      const [, , oid, size] = info.split(/ +/) as [string, string, string, string];
      if (!wanted.includes(name) || blobs.has(name))
        throw new Error("Ambiguous native review paths");
      remaining -= Number(size);
      if (remaining < 0 || Number(size) > 128 * 1024 || files.length + blobs.size >= 64)
        throw tooLarge();
      blobs.set(name, oid);
    }
    for (const name of wanted) {
      const oid = blobs.get(name);
      if (!oid) {
        if (required) throw new Error(`Missing committed required reading: ${name}`);
        continue;
      }
      const text = await git("cat-file", "blob", oid);
      if (!Check(instructions, text) || !text.trim())
        throw new Error("Invalid native review instruction or reading file");
      files.push({ name, text });
    }
  };
  await collect(candidates(paths), false);
  const docs = new Set<string>();
  for (const file of files) {
    const declarations = file.text
      .split(/\r?\n/)
      .filter((line) => /^Required reading:/i.test(line))
      .map((line) => line.slice("Required reading:".length).trim());
    if (declarations.length === 1 && declarations[0] === "none") continue;
    if (!declarations.length || declarations.some((path) => !Check(reading, path)))
      throw new Error(
        `${file.name} needs explicit Required reading: declarations for native review. Use Pi review instead.`,
      );
    for (const path of declarations) docs.add(path);
  }
  await collect([...docs], true);
  return files;
}
