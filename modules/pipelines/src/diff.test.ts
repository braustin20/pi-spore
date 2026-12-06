import type { ChangeOps, WorkspaceLocation } from "@pi-spore/mod-projects/server";
import type { ChangedFile, ChangedFileList } from "@pi-spore/shared";
import { describe, expect, it } from "vitest";
import { renderDiff, sizeLine } from "./diff.js";

const location: WorkspaceLocation = { path: "/work/w1", line: "spore/w1" };

const file = (path: string, additions: number): ChangedFile => ({
  path,
  status: "modified",
  additions,
  deletions: 0,
  binary: false,
});

const list = (files: ChangedFile[], truncated = false): ChangedFileList => ({ files, truncated });

/** A provider that lists the given files and shows no lines: the counts are what these tests read. */
function fakeOps(committed: ChangedFileList, uncommitted: ChangedFileList): ChangeOps {
  return {
    scopes: ["line", "uncommitted"],
    defaultBase: async () => "main",
    head: async () => "abc123",
    records: async () => [],
    files: async (_location, scope) => (scope.kind === "line" ? committed : uncommitted),
    diff: async (_location, _scope, changed) => ({ file: changed, hunks: [] }),
  };
}

describe("the added lines of a reviewer diff", () => {
  it("splits every listed file between test files and other files", async () => {
    const ops = fakeOps(
      list([
        file("src/a.ts", 3),
        file("src/a.test.ts", 2),
        file("src/a.spec.ts", 1),
        file("packages/x/__tests__/b.ts", 4),
        file("Assets/Tests/C.cs", 5),
        file("test-fixtures/scene.json", 6),
        file("Game/FooTests.cs", 7),
        // A file named like a test folder is not in one.
        file("Tests", 8),
      ]),
      list([file("src/d.ts", 1)]),
    );
    const diff = await renderDiff(ops, location, "main");
    expect(diff.added).toEqual({ tests: 25, other: 12 });
    expect(diff.text).toContain("## Committed since main");
    expect(diff.text).toContain("## Uncommitted and untracked");
  });

  it("counts the uncommitted files when the workspace has no base", async () => {
    const withBase = await renderDiff(
      fakeOps(list([]), list([file("a.test.ts", 2)])),
      location,
      undefined,
    );
    expect(withBase.added).toEqual({ tests: 2, other: 0 });
    expect(withBase.text).toContain(
      "(the workspace has no base, so committed changes are not listed)",
    );

    const empty = await renderDiff(fakeOps(list([]), list([])), location, "main");
    expect(empty.added).toEqual({ tests: 0, other: 0 });
    expect(empty.text).toContain("(no changes)");
  });

  it("says the size as a floor when a scope lists more files than it holds", async () => {
    const cut = await renderDiff(
      fakeOps(list([file("a.ts", 3)], true), list([])),
      location,
      "main",
    );
    expect(cut.added).toEqual({ tests: 0, other: 3, partial: true });
    expect(sizeLine(cut.added as NonNullable<typeof cut.added>)).toBe(
      "The change adds at least 0 lines in test files and at least 3 lines in other files, more files changed than the list holds. Weigh this in your conciseness check; it is not a gate.",
    );
    expect(sizeLine({ tests: 2, other: 3 })).toBe(
      "The change adds 2 lines in test files and 3 lines in other files. Weigh this in your conciseness check; it is not a gate.",
    );
  });
});
