# 0266. Route around confirmed Google AI Ultra monthly exhaustion

- Status: Accepted; amends [0141](0141-router-ladders.md) for Ultra plan identity and fallback and
  [0208](0208-model-call-metrics.md) for Ultra error storage.
- Date: 2026-12-28
- Requirements: R18, R4.10

## Context

The coding-agent allowance follows the physical `google-ai-ultra` provider across models and apps. A ladder name
is configurable and does not identify that pool. Pi gives no verified balance. Its own monthly hint can accompany
a daily quota or even a long retry delay. Skipping a plan on weak evidence could move work to a paid fallback.

## Decision

Use one passive snapshot per pi-spore home. Only an attributed monthly rejection with explicit Google wording
counts as full. Use the physical provider on each rung, not the ladder label. If a rung includes fresh exhausted
Ultra, even internal-error fallback and direct requests without a previous model use the first plan with room
on that rung, or wait. Otherwise retain first-ladder fallback. Keep pins, approvals and defaults unchanged.

Keep only typed outcomes and times in the allowance snapshot. To avoid copying Google's response into Usage
through the separate metrics path, keep the stop reason but omit error text on new or backfilled Ultra rows.

## Consequences

A changed or unrecognized message may let another request reach a full plan. So may an expired reading. A later
successful Ultra request clears exhaustion; an ambiguous failure does not refresh it. Like other plan snapshots,
this is not account-specific. Switching logins alone does not clear the previous observation.
