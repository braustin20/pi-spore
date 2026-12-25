# 0233. Bind Home acceptance to one current non-code result

- Status: Superseded by [ADR 0250](0250-full-project-agents-and-supervision-removal.md)
- Date: 2026-12-22
- Requirements: R11.8, R11.9, R11.10

## Context

A card can move to Done without a deliverable. A workspace file can change at the same path after review.
Neither the board nor a link tells us which result the user accepted. Keeping every copy would allow historical
review but would also retain private content outside its owner's storage.

## Decision

Keep a durable submission receipt and decision, not a copy of the result. A trusted server caller binds a
project, exact immutable supervision version and non-code member to its linked workspace and one text artifact.
A fresh submission always gets a new approval and supersedes the project's previous submission for that card.
A retry returns the original receipt. Proposing or reviewing a version never submits a result.

Use the existing user-only attention decision, with the review controls on Home, not in chat. Store acceptance
or return with that decision in one transaction. Resolve the artifact from the server record, not the approval
subject. Check current membership, scope, workspace link, submission and file fingerprint when reading,
accepting and using evidence. A return, missing file or mismatch leaves dependent work waiting. Only verified
merge and checkout evidence can satisfy code dependencies. Neither check grants execution authority.

## Consequences

An accepted file may need resubmission after a replacement or metadata change. Historical bytes cannot be
recovered from the receipt. The authenticated reader and approvals share the existing user-token boundary;
the server authenticates the user, not a particular browser screen. No submission tool, planner grant, graph
check or dispatcher is implied. Outside work needs trusted evidence of its own or must wait.
