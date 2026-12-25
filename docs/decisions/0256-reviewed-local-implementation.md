# 0256. Allow reviewed intermediate implementation on the local target

- Status: Accepted; amends [0009](0009-model-routing.md), [0141](0141-router-ladders.md),
  [0144](0144-routing-calibration.md), [0213](0213-router-reads-measured-local-speed.md) and
  [0255](0255-route-by-remaining-judgment.md); amended by [0257](0257-tier-independent-review.md).
- Date: 2026-12-25
- Requirements: R4.2, R4.3, R4.4, R4.7, R4.9, R4.10

## Context

Some large or visual changes need careful implementation but no new design. Local execution can save plan usage.
A worker role alone promises neither independent review nor gates. A reusable worker can even take a cut with
no further review. Treating an intermediate task as routine to try it locally hides the risk in calibration.

## Decision

- Keep the difficulty rung separate from the route. Try the configured local target for rung 2 only on a fresh
  worker task with a required downstream reviewer or adversarial reviewer, check and test, and artifact proof
  enforcement for bug fixes. Use the stored stages, not a pipeline name, prompt or role assertion. Keep the
  pipeline's existing strength policy, including `min_strength_over` when configured. This is not the PR-only
  review eligibility rule.
- Bind permission to the implementation turn. Do not carry it into another brief, fix, polish or cut. Leave
  ordinary chats, routine routing and fixed role selections alone.
- Keep the judgment checks. Ask about required inputs in a separate call only for authorized rung 2 tasks.
  Require explicit, accessible workspace references for adaptation and catalog support for every required
  modality. Count attached images in the context estimate. Do not send file contents
  to prove access. Missing evidence needs rung 3; a target limitation needs cloud, not a different classification.
- Use the same local budget, queue, latency and startup checks as rung 1. Fall back on the original rung;
  escalate from local rung 2 to cloud rung 3. Retire the exploration draw: a straightforward-only miss is
  intermediate and already goes local whenever eligible. Keep reading its setting and historical records.

## Consequences

Some briefs need clearer reference declarations to qualify. A text model can adapt an existing component without
seeing an image, but cannot inspect screenshots. An independent review or original design still needs judgment.
The per-rung report can distinguish local rung 2 from cloud rung 2. Historical bar simulations do not estimate
the share of newly eligible work: they do not replay turn authorization, file access or model capabilities.
