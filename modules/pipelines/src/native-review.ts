import type { Exec } from "@pi-spore/module-api";
import Type from "typebox";
import { Check } from "typebox/value";

const names = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
const entry = Type.String({ pattern: "^100(?:644|755) blob [0-9a-f]{40,64}\\t[^\\t\\n]+$" });
const instructions = Type.String({ maxLength: 128 * 1024, pattern: "^[^\\u0000]*$" });

/** Read the committed blob, never a checkout symlink, ignored file or user-level instructions. */
export async function projectInstructions(exec: Exec, cwd: string, head: string) {
  const git = async (...args: string[]) => {
    const result = await exec("git", args, { cwd, timeoutMs: 15000 });
    if (result.code) throw new Error("Could not read project instructions for native review");
    return result.stdout;
  };
  const files = (await git("ls-tree", "-z", head, "--", ...names)).split("\0");
  for (const name of names) {
    const file = files.find((line) => line.endsWith(`\t${name}`));
    if (!file) continue;
    if (!Check(entry, file)) throw new Error(`Native review requires a regular ${name} file`);
    const text = await git("cat-file", "blob", `${head}:${name}`);
    if (!Check(instructions, text))
      throw new Error(`Invalid or oversized project instructions in ${name}`);
    return { name, text };
  }
}
