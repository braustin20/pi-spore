# 0275. Defer trailing gates and verify individual action results

- Status: Accepted
- Requirements: R6.3–R6.6, R6.9, R6.10, R9.7
- Amends: [0178](0178-parallel-reviews-and-early-gates.md), [0265](0265-simplify-delegation-and-review.md),
  [0271](0271-linked-pipeline-passes.md) and [0274](0274-native-worker.md).

## Context

Running gates alongside reviewers reduces latency when they approve, but spends a full suite on each rejected
revision. A worker may already have run that suite before committing. A broader cumulative review may need
new reviewers without changing a single input to the suite.

## Decision

Run the built-in implementation and correction pipelines' gates after review. Keep explicitly parallel groups.
Return requested changes before trailing gate groups when the revision and gate definitions are pinned.
Otherwise run the gates normally. Keep the same pass and let its owner run deferred groups before explaining
a disagreement. A resumption is neither acceptance nor a new review. Require a new correction strategy after
two unsuccessful implementation corrections unless a legacy plan fixes the brief. Review-only passes do not count.

Store verification provenance with action runs. Independently match each full check and test at gate start.
A matching pre-commit checkout must become the exact clean commit under review. A new cumulative review can
use the same action from a named contributor on that commit. Never infer review coverage from a command.
Missing evidence means execute the gate. Preserve the original action, timing and log reference and validate
reused evidence again at publication. No change to protected checks or authority to publish or merge.

## Consequences

An approved pass without matching results may take longer. Fingerprinting adds local reads. Reuse assumes
project checks test checkout contents, not commit metadata or arbitrary external state. The fingerprint does
not model network services, clocks or arbitrary ignored build caches. Unverifiable checkouts and commands
run normally. Existing action rows without provenance cannot supply a new gate.
