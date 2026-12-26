# 0261. Let the user delegate one task PR at start

- Status: Accepted, staged. Server binding, revocation, cumulative review evidence, exact Project Agent decisions,
  destination verification and pinned publication with recovery are wired but dormant. Real starts cannot grant
  authority. Conditional merge and reviewed updates are not enabled. Live PRs still use the existing approvals.
- Date: 2026-12-26
- Requirements: R9.1–R9.3, R9.5, R11.4, R11.8, R16.3
- Amends, when enabled: [0142](0142-merge-button.md), [0163](0163-card-work-ends-with-a-pr-by-approval.md),
  [0164](0164-merge-when-checks-pass.md) and [0165](0165-finished-run-pushes-each-merge.md) for server sends;
  [0250](0250-full-project-agents-and-supervision-removal.md), [0253](0253-project-agent-first.md) and
  [0254](0254-delegated-plan-confirmation.md) for one typed Project Agent decision, not advice or plan consent.

## Context

The user may want a reviewed task to reach GitHub without waiting for another Home visit. At start there is no
final diff to inspect. Giving a project or a chat standing consent would also cover work the user never saw.

## Decision

- Keep **Ask first** selected. Only the user approving a primary Project Agent's card start can choose **Open
  only** or **Open and merge when ready**. A suggestion sets neither the default nor the ceiling. Show the full
  task and destination. Require a new isolated branch for an ordinary workspace or new coordinator run. Bind
  one grant to the successful approval, project, requester, workspace, line, optional run, verified repository,
  push destination, target branch and starting commit. Never upgrade, transfer, backfill or reuse it.
- Fix the description and exact titles and bodies of the main card and any listed same-project run companions.
  Listing starts no companion. Require all and only those cards linked at PR filing. Column moves are not edits.
  Keep separate typed confirmations of exact plan and artifact versions, amendments and approved lane coverage.
  A spec alone authorizes no lanes. No new supervision, model, Unity or deployment permissions.
- Require independent cumulative review and all gates on the exact final comparison, including integrated work.
  Reuse equivalent evidence only; otherwise require an approved review-only run. Before any send, a new tip or
  forward base move needs fresh evidence and a fresh proposal. Retargeting, rewind or uncertainty goes manual.
- Require the same active Project Agent to inspect the complete change, scope, proposal, destination and evidence.
  One typed decision within the user's ceiling may cover opening and conditional merge. Never infer it from
  chat, and never ask again at readiness. Use the existing manual approval once on referral, missing safeguards
  or takeover. Never run both paths. A decline grants nothing.
- Only the server sends. Record intent before each step, recheck the binding and exact tips, push the reviewed
  commit without force, and verify the created PR before adoption. Reconcile uncertain sends read-only; never
  replay them. Merge only that open PR at the authorized head and unchanged base after checks and reviews pass.
  Recheck immediately before sending. Never bypass protection, enable auto-merge or delete the branch.
- Record decisions and revocation with actor, time and reason. Revocation is final and stops future sends, not
  one already dispatched. Cancellation, archive, stopped watch or drift after opening stops pending authority.
  No automatic later pushes, even for a finished run. Each update needs fresh review and an explicit user
  confirmation of that exact push. It does not restore merge permission.
- [0130](0130-merge-on-the-users-word.md) still applies to agents. A grant never authorizes an agent to merge.

## Consequences

The user can avoid an interruption but gives up the last human inspection. Read receipts prove access, not
understanding. Agents still judge semantic scope. GitHub can guard the head atomically, but the base can move
between the last check and merge. The server constrains its own operations, not arbitrary shell or external work.
