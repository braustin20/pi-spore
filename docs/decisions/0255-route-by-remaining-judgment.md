# 0255. Classify implementation by the judgment still needed

- Status: Accepted; amends [0141](0141-router-ladders.md) and [0144](0144-routing-calibration.md), supersedes
  [0173](0173-explore-visual-tasks.md); amended by [0256](0256-reviewed-local-implementation.md).
- Date: 2026-12-25
- Requirements: R4.2, R4.3, R4.7, R4.9, R4.10

## Context

The same large migration can follow a fixed mapping or require choosing a new architecture. Adapting a component
and inventing its design are both visual. Treating the medium or scale as a proxy for judgment sends settled work
to the strongest model. Exploring on a visual answer alone can instead send work local without a reference.

## Decision

- Judge the complete task. Give Jev the worker brief without its wrapper. Do not score a missing or
  truncated brief. Keep the full token estimate, large-context cutoff and escalation rules.
- Use rung 3 for unclear scope, missing material evidence, unresolved design or architecture, difficult novel
  reasoning, original visuals and independent fidelity judgment. A classifier failure also requires rung 3.
- Finite work with a known approach and objective stopping criteria can use rung 2 even for infrastructure or a
  large migration. For visual adaptation require a named existing component or a specific approved, available
  mockup and what to match. A keyword or path alone does not establish availability.
- Reserve rung 1 for small familiar nonvisual tasks. Only the straightforward check can relax under pressure or
  through worker exploration. Reuse the six probability keys and configured bars; old records remain readable.

## Consequences

Some settled work uses a cheaper cloud rung. Visual exploration no longer supplies local outcomes. Calibration
can span changes in question wording, so historical shares are not measurements of the new classifier's accuracy.

This first wave changes classification, not permission to run intermediate work locally. A second wave needs
trusted pipeline authorization, actual reference access and modality checks before any such dispatch. Neither the
worker heading nor Jev's assessment supplies that proof.
