# 0240. Retry a repeatable test gate once on unchanged work

- Status: Accepted; amended by [0241](0241-approved-gate-recheck.md) for a second failure on approved work
- Date: 2026-12-22
- Requirements: R6.5, R6.6
- Amends [0178](0178-parallel-reviews-and-early-gates.md)

## Context

A test that fails intermittently can send approved work back to the worker or end the run. Starting over
repeats successful checks and reviews. Retrying every red gate could repeat side effects or spend a fresh
permission. Forgetting a failed attempt would hide evidence of an unstable test.

## Decision

A project can set `repeatable_test = true` on an argv action that runs tests without fresh permission.
Never infer this from the name or command. Only a normal nonzero exit qualifies. A shell or provided action,
a launch error, cancellation, a signal or a missing proof does not. Restart recovery of an interrupted action
is separate.

Retry just that gate once per occurrence per round, even while a reviewer works. Bind the round to the clean
worker revision and the effective pipeline and action definitions before reviews or gates start. A separate
gate stage shares that identity. Never repeat without it. Check it before repeating and before accepting the
result. Retry cannot adopt changed work. A fix or polish can start a new gate round on its own revision.

Keep both attempts. A pass on retry counts as intermittent, not as fail-first proof. Continue the remaining
gates and the usual review decisions. A second failure takes the usual red-gate path.

## Consequences

An opted-in suite can cost one more run per occurrence. The project is responsible for declaring only tests
that are safe to repeat. The Pipeline tab keeps bounded failure output folded. The asking chat or lane
coordinator sees the retry outcome even when the pipeline passes.
