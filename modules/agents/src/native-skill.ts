import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { NativeRuntime } from "@pi-spore/shared";

export const wikiPath = "skills/project-wiki/SKILL.md";

// Stage the verified bytes, never a bind of a user-controlled directory or a second open of the source.
export function projectWiki(
  root: string,
  runtime: NativeRuntime,
  staging?: string,
  bundled = false,
) {
  const dir = runtime === "codex" ? "codex-stage" : "antigravity-review";
  const path = join(root, dir, "isolated", wikiPath);
  const error = new Error(
    `Install the canonical project-wiki SKILL.md at ${dir}/isolated/${wikiPath}`,
  );
  const bytes = readFileSync(new URL("../../../pi-skills/project-wiki/SKILL.md", import.meta.url));
  if (!bundled)
    try {
      if (realpathSync(path) !== path) throw error;
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) throw error;
        if (!bytes.equals(readFileSync(fd))) throw error;
      } finally {
        closeSync(fd);
      }
    } catch {
      throw error;
    }
  if (staging) {
    const staged = join(staging, wikiPath);
    mkdirSync(dirname(staged), { recursive: true });
    writeFileSync(staged, bytes, { flag: "wx", mode: 0o400 });
  }
}
