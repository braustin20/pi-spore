# 0207. Few, targeted tests and brief comments; reviewers check both

- Status: Accepted
- Date: 2026-12-05
- Requirements: R6.3, R6.5
- Changes: [0199](0199-proof-by-breaking-the-code.md) (which tests the brief suggests, how they are checked on
  return, and what a reviewer blocks on). Agrees with [0206](0206-fail-first-proof-only-for-bug-fixes.md).

## Context

ADR 0199 asks that the tests cover "the outcome, its edge cases, and its failure paths". A reviewer blocks on any
behavior with no test, and the adversarial reviewer names each edge case no test covers. On 2026-12-05 the user said
that test code often outgrows the code it tests and that many tests check things that do not matter. The user also
said that comments often narrate the code and point at documents or artifacts. Both cost review time and slow
changes down.

## Decision

- **Tests.** A brief, a lane brief, or a card names few tests: the golden path, plus each failure that would do real
  harm (data loss, security, money) or that a bug showed. That is usually 1 to 4 per slice; more needs a reason in
  the brief. Do not test framework behavior, trivial wiring, log text, UI copy that is not the feature, every input
  combination, or private helpers. Prefer one test of a whole flow, and reuse fixtures. When the change adds more
  test lines than other lines, the worker says why in its report.
- **A regression test for an observed bug** is always worth it, with its proof (ADR 0206).
- **Comments.** A comment is written only for what the code cannot say: a why, a trap, a constraint that is not
  obvious. One or two lines. Try a clearer name or a simpler shape first. No comment restates the code, narrates
  steps, or tells history.
- **No references in comments.** Comments and test names hold no ADR or requirement numbers, card ids, doc or
  artifact paths, or PR or issue links. They say the reason itself. Links go in the commit message or the PR
  description.
- **Checked on return.** The orchestrator and the coordinator check that the golden path and the harmful failures
  are tested, not every edge case. Test bloat and comment noise go back with the exact cuts, like any other
  conciseness finding.
- **Reviewers.**
  - A missing test is blocking only for the golden path, a harmful failure, or an observed bug.
  - A test of trivial behavior, a duplicate test, or test code far larger than needed is `important`. It is
    `blocking` when tests clearly dominate the change and the report gives no reason.
  - A comment that restates the code, a long comment where a name would do, or a comment that cites a document is
    `minor`, and `important` when there are many.
  - In the review prompt's revise-only rule, "a missing or wrong test" becomes "a wrong test, a missing test of the
    golden path or of a harmful failure".
- **Adversarial reviewer.** It names the edge cases and failure paths that could do real harm and are not handled or
  not tested. It does not ask for tests of minor cases.
- **Size line.** Each reviewer prompt says how many lines the change adds in test files and in other files, counted
  from the diff's file list. A file is a test file when:
  - its name has `.test.` or `.spec.`, or ends in `Tests.cs`;
  - or it sits under a `test-fixtures`, `__tests__`, or `Tests` folder.
  The line is information for the reviewer, not a gate. It is left out without version control, and for a reviewer
  that takes a failed review over.

## Consequences

- Slices carry fewer tests, and reviews take less time. Coverage of minor branches drops on purpose.
- Rules for the worker, reviewers, orchestrator, coordinator, and planner say this in short form; `AGENTS.md` says it
  in full.
- Existing tests and comments, including ADR references in comments, are not cleaned up by this decision. That work
  is its own plan.
- The test-file rule is a heuristic by path. A project with another layout gets a less useful size line.
