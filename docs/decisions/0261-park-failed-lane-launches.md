# 0261. Park failed lane launches until explicit Retry

- Status: Accepted
- Date: 2026-12-26
- Requirements: R1.6, R7.1, R7.3, R7.6

## Context

A lane's workspace can be ready but the pipeline can refuse to start, including on a revision or after a
run's PR opens. There is no new pipeline to retry. Replaying the job on restart would attempt a launch
without the user checking the cause or required approvals.

## Decision

Only the lane's `launch` step opts into parking an unscheduled wait with an error. Show the blocker while
keeping the lane `starting`. Retry the job explicitly through normal launch checks. At failure or startup,
record the job ID and attempt on the lane in the same transaction as the coordinator delivery. A null
marker covers lanes that were already stuck at upgrade.

## Consequences

Even transient failures need a user retry. A fresh refusal notifies again. Restart and chat handover do not
enqueue duplicate notices, though delivery to the agent remains at least once. Healthy waits and launches
cut off while running still resume automatically.
