import { describe, expect, it } from "vitest";
import { bashSummary } from "./bash-summary.js";

describe("bashSummary", () => {
  it.each([
    ["cd /x/.pi-spore/worktrees/p/s-1 && npm test", "npm test"],
    ["cd /x/.pi-spore/worktrees/p/s-1; git status --short", "git status --short"],
    ["cd src && ls", "cd src && ls"],
    ["npm run check", "npm run check"],
    ["cd /x/.pi-spore/worktrees/p/s-1 && git add -A\ngit commit -m x", "git add -A"],
  ])("shows %j as %j", (command, shown) => {
    expect(bashSummary(command)).toBe(shown);
  });
});
