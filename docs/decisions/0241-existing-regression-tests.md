# 0241. Existing tests count with proof of failure and success

- Status: Accepted
- Date: 2026-12-22
- Requirements: R6.5
- Amends: [0206](0206-fail-first-proof-only-for-bug-fixes.md) (regression coverage and proof)

## Context

Requiring a new test duplicates coverage when an existing test already catches the observed bug. A failed gate
alone does not establish a bug or show that a fix worked.

## Decision

A bug-fix run still needs at least one regression test. Use an existing test if it reproduces the observed bug.
If none does, add one. For each regression test, save both runs in a workspace artifact: the failure for that bug
before the fix or with the fix deliberately reverted, then the same test passing with the fix in place. Restore
any reverted fix. List the test in `report.tests` with `regression: true` and the artifact path as `proof`, even
when no test was added. Other tests need no proof.

Reviewers open each proof. Missing coverage or invalid proof blocks approval. An unrelated or intermittent
failure does not count. The gate still checks the cumulative manifest and non-empty artifacts, not their contents.

## Consequences

Workers can avoid redundant tests but must record the passing run as well. No report field or pipeline setting
changes. Reviewers still judge whether the evidence ties the failure to the observed bug.
