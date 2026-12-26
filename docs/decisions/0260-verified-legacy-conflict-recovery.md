# 0260. Verify one legacy checkout before one approved conflict repair

- Status: Accepted
- Date: 2026-12-25
- Requirements: R9.2, R9.3
- Amends: [0258](0258-pinned-pr-conflict-repair.md)

## Context

Workspaces created before the `checkout_identity` migration have SQL NULL instead of an ownership
fingerprint. Refusing every such workspace also refuses an original, unchanged ordinary checkout,
but guessing from its path or backfilling the column could adopt a replacement. A conflict repair
also needs a durable, exact approval: a brief or a later approval must not authorize different work.

## Decision

Allow one recovery attempt per run for one original active ordinary new-branch isolated Git checkout,
and only for a fresh eligible implementation of one exact tracked PR conflict. The store must show SQL
NULL and workspace creation strictly earlier than the workspaces `checkout_identity` migration
(version 11). Canonical project and root paths, a regular `.git` marker, linked admin and backlink,
positive birth times no later than creation at millisecond precision, a stable fingerprint, unique
path and branch registration, correct project and branch, and a clean exact HEAD are required.
Tracked and fresh same-repository PR evidence and both remote tips must agree. The offer performs
no fetch or ref change; a missing pinned base object is fetched only after approval, without moving
a base ref.

One Home approval is required per run attempt on the original checkout. A later attempt needs fresh
verification and confirmation; no approval transfers. Pipelines privately persists a
schema-validated binding to the immutable run and brief, project and workspace, fingerprint, branch,
PR identity, both pins, and approval ID. Its approval subject contains only the run ID and is checked
against the original subject and exact pending run and approval. The decision is consumed once in
the decision transaction. Decline, stop, invalid evidence, or drift ends the attempt; retries,
restart, and later approvals cannot revive it or transfer it to another run.

The server rechecks the binding, ownership, PR, remote tips, and full target before dispatch,
continuations, review, gates, and final acceptance. It never writes the missing ownership record or
grants publication, PR merge, base movement, cut, revise, or another repair under this approval. The existing pinned
merge, ordered parents, reviewed linear fixes, both comparisons, and exact green final tip remain
unchanged.

## Consequences

This costs additional local and GitHub reads and refuses legacy filesystems without trustworthy
birth metadata. The same refusal is retained for inactive, missing, mismatched, ambiguous, or
unavailable ownership, including lane and integration-owner roles. The tradeoff is a deliberate
per-attempt limit rather than permanent adoption or an uncertain merge. No live failure cause is
inferred, and server checks control dispatch and acceptance rather than shell access.
