# 0257. Independent review does not depend on model tier

- Status: Accepted
- Date: 2026-12-25
- Requirements: R4.4, R6, R9.5
- Supersedes [0152](0152-equal-tier-reviews.md) and the reviewer strength rules in
  [0023](0023-model-tiers.md) and [0140](0140-pipeline-stage-agents.md).
- Amends the same rule in [0009](0009-model-routing.md), [0141](0141-router-ladders.md),
  [0158](0158-revise-lane-is-a-fix-pass.md), [0162](0162-orchestrator-starts-pipeline-runs.md),
  [0178](0178-parallel-reviews-and-early-gates.md) and [0256](0256-reviewed-local-implementation.md).

## Context

A worker escalation could block the configured reviewer before it saw the diff. A medium reviewer could not
review a heavy worker, and local work needed a higher tier even in a separate read-only session. A rank is not
a measure of independence.

## Decision

Use a fresh read-only reviewer each round. Do not compare reviewer and author tiers at dispatch or on report.
This includes parallel and adversarial reviews, revisions, retries and full PR reviews after decline. The same
local model can review in a separate session. Intermediate local work still requires independent review and gates.

Keep configured models and actual session evidence distinct. Built-in main reviewers and every reviewer for PR
certification need a configured model. Keep the existing defaults for other stages. Preserve author provenance,
exact revision coverage and all review, proof, gate and approval requirements of [0244](0244-declined-workspace-pr.md).

Omit `min_strength_over` from built-ins. Accept its stage-name syntax in reviewer definitions but ignore its
value, including on retry of a saved run. Do not rewrite files or snapshots.

## Consequences

A lower-ranked model may miss findings a stronger one would catch. Users can still choose the reviewer model.
Tiers still govern routing, lane upgrade approvals and quota replacements relative to the reviewer default.
