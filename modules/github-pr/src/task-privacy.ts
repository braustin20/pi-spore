import { parse } from "@babel/parser";
import { traverseFast } from "@babel/types";
import type { TaskPrEvidence } from "@pi-spore/mod-pipelines/server";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import type { ServerHost } from "@pi-spore/module-api";
import type { Workspace } from "@pi-spore/shared";

// Refuse rather than redact: a partial comparison cannot support a decision.
export function privateText(text: string, diff = false) {
  if (
    /\/(?:home|Users|root|tmp|private|var|opt|mnt|Volumes|etc|usr|srv|workspace)\/|\b[A-Za-z]:[\\/]|file:\/\/|:\/\/[^\s/]+@/i.test(
      text,
    ) ||
    /\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{12,}|-----BEGIN [\w ]*PRIVATE KEY/i.test(text)
  )
    return true;
  // Only skip the labels on runtime expressions in diff lines. Still scan their contents.
  const scan = diff
    ? text
        .replace(
          /^[+ -][ \t]*const token[ \t]*=[ \t]*(?=\w+(?:\.\w+)+\([\w.,: {}]*\);?[ \t]*$)/gm,
          "",
        )
        .replace(
          /^[+ -][ \t]*authorization:[ \t]*`Bearer[ \t]+(?=\$\{\w+(?:\(\w*\))?(?:\??\.\w+)*\}`,?[ \t]*$)/gm,
          "",
        )
    : text;
  return /\bBearer\s+\S+|(?:authorization|token|password|api[_-]?key|secret)["'\\]*\s*[:=]\s*\S{4,}/i.test(
    scan,
  );
}

const member = /^[ \t]*[a-z][a-zA-Z]*Token:[ \t]+[a-z][a-zA-Z]*\.token,[ \t]*\r?$/;

// Hunk context alone cannot distinguish an object from a multiline string or comment.
function objectMembers(bytes: Buffer, path: string) {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (/\r(?!\n)|[\u2028\u2029]/.test(source)) throw new Error("Ambiguous source lines");
  const tree = parse(source, {
    sourceType: "unambiguous",
    plugins: path.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
  });
  const lines = source.split("\n");
  const members = new Map<number, string>();
  traverseFast(tree, (node) => {
    if (node.type !== "ObjectExpression") return;
    for (const property of node.properties) {
      if (
        property.type !== "ObjectProperty" ||
        property.value.type !== "MemberExpression" ||
        property.value.object.type !== "Identifier"
      )
        continue;
      const line = property.loc?.start.line;
      if (!line || line !== property.loc?.end.line) continue;
      const text = lines[line - 1];
      if (text && member.test(text)) members.set(line, text);
    }
  });
  return members;
}

export async function privateComparison(
  host: ServerHost,
  workspace: Workspace,
  evidence: TaskPrEvidence,
) {
  const { comparison, comparisonFiles } = evidence;
  if (!privateText(comparison, true)) return false;
  if (!comparisonFiles) return true;
  let candidates = 0;
  const scan = comparison
    .split("\n")
    .map((line) => {
      if (!/^[+ -]/.test(line) || !member.test(line.slice(1))) return line;
      candidates++;
      return line.replace(":", " ");
    })
    .join("\n");
  if (!candidates || privateText(scan, true)) return true;

  // Account for every occurrence, including identical text in another file or a diff header.
  try {
    const projects = host.use(ProjectsKey);
    const ops = projects.vcsFor(await projects.get(workspace.projectId)).changes;
    if (!ops?.content) return true;
    for (const { file, hunks } of comparisonFiles) {
      const matches = hunks.flatMap((hunk) => hunk.lines.filter((line) => member.test(line.text)));
      if (!matches.length) continue;
      for (const side of ["old", "new"] as const) {
        const old = side === "old";
        const lines = matches.filter((line) => line.kind !== (old ? "add" : "del"));
        if (!lines.length) continue;
        const path = old ? (file.oldPath ?? file.path) : file.path;
        if (!/\.tsx?$/.test(path) || path.endsWith(".d.ts")) return true;
        const scope = { kind: "record" as const, id: old ? evidence.mergeBase : evidence.headId };
        const bytes = await ops.content(
          workspace,
          scope,
          { ...file, path, status: "modified" },
          "new",
          1024 * 1024,
        );
        const members = objectMembers(bytes, path);
        for (const line of lines) {
          const number = old ? line.oldLine : line.newLine;
          if (!number || members.get(number) !== line.text) return true;
        }
      }
      candidates -= matches.length;
    }
    return candidates !== 0;
  } catch {
    // Source lookup and parse failures cannot establish an exception. Never echo diagnostics.
    return true;
  }
}
