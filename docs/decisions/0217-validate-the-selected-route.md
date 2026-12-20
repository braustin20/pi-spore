# 0217. Validate the selected route

- Status: Accepted
- Date: 2026-12-20
- Requirements: R4.1, R4.7
- Supersedes: only the eager catalog failure in [0141](0141-router-ladders.md).

## Context

A catalog change can leave one rung with an unsupported thinking level. Rejecting every request then blocks
unrelated work, even a session pinned to a different plan. Skipping that rung could spend another plan's quota.

## Decision

Warn in chat about missing ladder models and unsupported thinking levels on ladders and local targets. Include
those warnings in recorded reasons. Keep the routing rule unchanged. Check the selected model and level against
Pi's registry before use, including stored choices and fallbacks. If invalid, end the request without substituting
another model or level. A missing local target stays ineligible. File format and routability errors still stop every
request.

## Consequences

Valid routes remain available. A new task can incur a classifier call before its route fails, and a stale rung may
not block work until an earlier plan fills up.
