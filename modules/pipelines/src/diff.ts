import type { ChangeOps, WorkspaceLocation } from "@pi-spore/mod-projects/server";
import type { ChangeComparison, ChangeScope, DiffHunk, DiffNote, FileDiff } from "@pi-spore/shared";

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

/** Added lines split by kind of file, for the reviewer's size line. */
export interface AddedLines {
  tests: number;
  other: number;
}

/** The reviewer's diff text, and the counts only when version control produced a real diff. */
export interface DiffRender {
  text: string;
  added?: AddedLines;
  comparisonFiles?: FileDiff[];
  inventory?: {
    from: string;
    to: string;
    baseTips: string[];
    original?: DiffRender["inventory"];
    omitted: (ChangeComparison["files"][number] & { reason: DiffNote | "overflow" })[];
  };
}

const TEST_FOLDERS = ["test-fixtures", "__tests__", "Tests"];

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

const fileText = ({ file, hunks, note, modeHeaders = [] }: FileDiff): string[] => {
  const from = file.status === "added" ? "/dev/null" : `a/${file.oldPath ?? file.path}`;
  const to = file.status === "deleted" ? "/dev/null" : `b/${file.path}`;
  const head = [`diff ${file.status} ${file.path}`, ...modeHeaders];
  if (note === "binary") return [...head, "(binary file: its diff is not shown)"];
  if (note === "too_large") return [...head, "(too large: its diff is not shown; read the file)"];
  return [...head, `--- ${from}`, `+++ ${to}`, ...hunks.flatMap(hunkText)];
};

interface Section {
  complete: boolean;
  notes: Map<string, DiffNote>;
  lines: string[];
  added: AddedLines;
}

/** One scope as a section of unified diff text, with a note for each file or list that was cut short. */
async function section(
  ops: ChangeOps,
  location: WorkspaceLocation,
  scope: ChangeScope | ChangeComparison,
  title: string,
  comparisonFiles?: FileDiff[],
): Promise<Section> {
  const listed =
    "kind" in scope
      ? await ops.files(location, scope, MAX_FILES)
      : { files: scope.files.slice(0, MAX_FILES), truncated: scope.files.length > MAX_FILES };
  const shown = listed.files.slice(0, MAX_DIFF_FILES);
  // Every listed file counts, not only the ones whose diff is shown.
  const added: AddedLines = { tests: 0, other: 0 };
  for (const file of listed.files)
    added[isTestPath(file.path) ? "tests" : "other"] += file.additions;
  const lines = [`## ${title}`, ""];
  if (shown.length === 0) lines.push("(no changes)", "");
  const notes = new Map<string, DiffNote>();
  let complete = "kind" in scope ? !listed.truncated && !shown.length : shown.length > 0;
  for (const file of shown) {
    const diff = await ops.diff(location, scope, file, LIMITS);
    comparisonFiles?.push(diff);
    if (diff.note) notes.set(file.path, diff.note);
    else if (
      !diff.hunks.length &&
      (file.additions || file.deletions || (file.status === "modified" && !diff.modeHeaders))
    )
      complete = false;
    lines.push(...fileText(diff), "");
  }
  if (listed.truncated || listed.files.length > shown.length) {
    lines.push("(more files changed than this diff holds; read the workspace for the rest)", "");
  }
  return { lines, added, complete, notes };
}

/** A section with no files and no counts, for the half of the diff a workspace without a base cannot show. */
const NO_COMMITS: Section = {
  complete: false,
  notes: new Map(),
  lines: [
    "## Committed changes",
    "",
    "(the workspace has no base, so committed changes are not listed)",
    "",
  ],
  added: { tests: 0, other: 0 },
};

/**
 * The reviewer's diff: the commits since `base`, then the uncommitted and untracked files, with their added-line
 * counts. Without a base only the second part exists, and the text says so.
 */
export async function renderDiff(
  ops: ChangeOps,
  location: WorkspaceLocation,
  base: string | undefined,
  comparison?: ChangeComparison,
  keepFiles = false,
): Promise<DiffRender> {
  const comparisonFiles: FileDiff[] | undefined = keepFiles ? [] : undefined;
  const committed = base
    ? await section(
        ops,
        location,
        comparison ?? { kind: "line", base },
        `Committed since ${base}`,
        comparisonFiles,
      )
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
  };
  const result: DiffRender = {
    text: ["# Diff", "", ...committed.lines, ...uncommitted.lines].join("\n"),
    added,
  };
  if (comparison && committed.complete && uncommitted.complete) {
    const { from, to, files } = comparison;
    if (comparisonFiles) result.comparisonFiles = comparisonFiles;
    result.inventory = {
      from,
      to,
      baseTips: comparison.baseTips,
      omitted: files.flatMap((file, index) => {
        const reason = index >= MAX_DIFF_FILES ? "overflow" : committed.notes.get(file.path);
        return reason ? [{ ...file, reason }] : [];
      }),
    };
  }
  return result;
}
