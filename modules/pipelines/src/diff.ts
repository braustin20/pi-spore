import type { ChangeOps, WorkspaceLocation } from "@pi-spore/mod-projects/server";
import type { ChangeScope, DiffHunk, FileDiff } from "@pi-spore/shared";

/** Same bounds as the Changes tab: a larger file or list gets a note instead of its lines. */
const MAX_FILES = 1000;
const MAX_DIFF_FILES = 200;
const LIMITS = { maxLines: 3000, maxBytes: 512 * 1024 };

export const NO_DIFF = [
  "# No diff",
  "",
  "This project has no version control that shows changes, so pi-spore cannot make a diff.",
  "Read the files in the workspace instead.",
  "",
].join("\n");

/**
 * Added lines split by kind of file, for the reviewer's size line. `partial` marks a file list cut short, where the
 * counts hold the files listed and no more.
 */
export interface AddedLines {
  tests: number;
  other: number;
  partial?: true;
}

/** The reviewer's diff text, and the counts only when version control produced a real diff. */
export interface DiffRender {
  text: string;
  added?: AddedLines;
}

/** The reviewer's size line: a floor when a file list was cut short, so the counts read as a minimum. */
export function sizeLine(added: AddedLines): string {
  const atLeast = added.partial ? "at least " : "";
  const rest = added.partial ? ", more files changed than the list holds" : "";
  return `The change adds ${atLeast}${added.tests} lines in test files and ${atLeast}${added.other} lines in other files${rest}. Weigh this in your conciseness check; it is not a gate.`;
}

const TEST_FOLDERS = ["test-fixtures", "__tests__", "Tests"];

/** Test files by path, since the size line weighs a test line against a source line. */
function isTestPath(path: string): boolean {
  const parts = path.split("/");
  const name = parts.at(-1) ?? path;
  return (
    name.includes(".test.") ||
    name.includes(".spec.") ||
    parts.slice(0, -1).some((part) => TEST_FOLDERS.includes(part)) ||
    name.endsWith("Tests.cs")
  );
}

const hunkText = (hunk: DiffHunk): string[] => {
  const oldLength = hunk.lines.filter((line) => line.kind !== "add").length;
  const newLength = hunk.lines.filter((line) => line.kind !== "del").length;
  const section = hunk.section === "" ? "" : ` ${hunk.section}`;
  const lines = hunk.lines.flatMap((line) => {
    const marker = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
    return line.noNewline
      ? [`${marker}${line.text}`, "\\ No newline at end of file"]
      : [`${marker}${line.text}`];
  });
  return [
    `@@ -${hunk.oldStart},${oldLength} +${hunk.newStart},${newLength} @@${section}`,
    ...lines,
  ];
};

const fileText = ({ file, hunks, note }: FileDiff): string[] => {
  const from = file.status === "added" ? "/dev/null" : `a/${file.oldPath ?? file.path}`;
  const to = file.status === "deleted" ? "/dev/null" : `b/${file.path}`;
  const head = [`diff ${file.status} ${file.path}`];
  if (note === "binary") return [...head, "(binary file: its diff is not shown)"];
  if (note === "too_large") return [...head, "(too large: its diff is not shown; read the file)"];
  return [...head, `--- ${from}`, `+++ ${to}`, ...hunks.flatMap(hunkText)];
};

interface Section {
  lines: string[];
  added: AddedLines;
}

/** One scope as a section of unified diff text, with a note for each file or list that was cut short. */
async function section(
  ops: ChangeOps,
  location: WorkspaceLocation,
  scope: ChangeScope,
  title: string,
): Promise<Section> {
  const listed = await ops.files(location, scope, MAX_FILES);
  const shown = listed.files.slice(0, MAX_DIFF_FILES);
  // Every listed file counts: the cap on shown diffs keeps its lines out of the text and not out of the total.
  const added: AddedLines = { tests: 0, other: 0, ...(listed.truncated ? { partial: true } : {}) };
  for (const file of listed.files)
    added[isTestPath(file.path) ? "tests" : "other"] += file.additions;
  const lines = [`## ${title}`, ""];
  if (shown.length === 0) lines.push("(no changes)", "");
  for (const file of shown) {
    lines.push(...fileText(await ops.diff(location, scope, file, LIMITS)), "");
  }
  if (listed.truncated || listed.files.length > shown.length) {
    lines.push("(more files changed than this diff holds; read the workspace for the rest)", "");
  }
  return { lines, added };
}

/** A section with no files and no counts, for the half of the diff a workspace without a base cannot show. */
const NO_COMMITS: Section = {
  lines: [
    "## Committed changes",
    "",
    "(the workspace has no base, so committed changes are not listed)",
    "",
  ],
  added: { tests: 0, other: 0 },
};

/**
 * The reviewer's diff: the commits since `base`, then the uncommitted and untracked files, with the added lines of
 * both sections. Without a base only the second part exists, and the text says so.
 */
export async function renderDiff(
  ops: ChangeOps,
  location: WorkspaceLocation,
  base: string | undefined,
): Promise<DiffRender> {
  const committed = base
    ? await section(ops, location, { kind: "line", base }, `Committed since ${base}`)
    : NO_COMMITS;
  const uncommitted = await section(
    ops,
    location,
    { kind: "uncommitted" },
    "Uncommitted and untracked",
  );
  const added: AddedLines = {
    tests: committed.added.tests + uncommitted.added.tests,
    other: committed.added.other + uncommitted.added.other,
    ...(committed.added.partial || uncommitted.added.partial ? { partial: true } : {}),
  };
  return {
    text: ["# Diff", "", ...committed.lines, ...uncommitted.lines].join("\n"),
    added,
  };
}
