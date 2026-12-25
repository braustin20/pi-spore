# 0243. Share one deliberate recheck of an approved test gate

- Status: Accepted; amended by [0250](0250-full-project-agents-and-supervision-removal.md) (removed supervised authority check)
- Date: 2026-12-22
- Requirements: R6.5, R6.6
- Amends [0242](0242-repeatable-test-gates.md)

## Context

A repeatable test can fail twice even on approved work. Starting a fix changes the revision under review.
Repeating an entire pipeline loses the connection between attempts and repeats successful checks. An
unlimited retry button would let callers run a broken test until it passes.

## Decision

After two normal failing exits, wait red in the same job if all reviewers approved this worker revision
and only eligible test failures remain. A missing review, a REVISE, a blocking finding or a final fix
without review cannot qualify. The automatic retry can still overlap reviews.

The asking chat, or the current coordinator for a lane, shares one deliberate recheck with the user in
the Pipeline tab. Bind the request to the failed automatic attempt. A duplicate, a restart or an ordinary
Retry cannot authorize another attempt. Check the run, ownership, supervised authority, approvals, proofs,
clean revision and definitions before dispatch and before accepting a pass. No new grants.

Keep both failures visible. A green recheck is intermittent, not regression proof. Continue with later
gates and normal review decisions, including polish. A third normal nonzero exit ends the run failed.
Other red outcomes follow ordinary gate rules. An interrupted launch that never started may recover,
but do not repeat an interrupted deliberate attempt that already started.

## Consequences

An eligible run can hold the workspace until someone rechecks or cancels. The owner inspects the evidence
read-only. A matching failure on the unchanged base is evidence only. Changed work needs ordinary review
and gates. No worker, checkout or base comparison starts to investigate the failure.
