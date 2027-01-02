# 0282. Resolve pipeline routes before launching the stage

- Status: Accepted
- Amends [0140](0140-pipeline-stage-agents.md), [0141](0141-router-ladders.md),
  [0217](0217-validate-the-selected-route.md), [0256](0256-reviewed-local-implementation.md),
  [0270](0270-runtime-sessions.md), [0273](0273-native-review.md), [0274](0274-native-worker.md),
  [0276](0276-native-codex.md) and [0277](0277-isolated-native-coding.md).

## Context

A Pi virtual model can choose another model inside Pi. It cannot safely turn an already running agent into a
native process. The pipeline needs the worker's access mode before it can capture the inputs to check and commit.
Provider names are not authority to run a CLI or to grant it any tools.

## Decision

The server classifies automatic stages before launch. This replaces the assumption in 0140 that only a Pi
process can call the classifier. Reuse the router's classifier questions, rung decision, local policy and plan
windows. Omitted rung runtime means Pi. Only a separate user pipeline may give a stage a `runtimes`
allowlist. With `tier = "route"` it admits eligible rungs in configured ladder order. Without a tier it requires
an exact `router.stageRoles` pin. Explicit stage pins stand alone. A project definition cannot opt in, shadow
one of these pipelines or set a pin. Neither chat routing nor a coordinator can opt into native work this way.

An explicit allowlist and user-configured ladders authorize trying later eligible candidates on preflight
failure, including paid plans. Defaults and legacy selection retain the selected-model failure rule. This is
not permission to change a pin. Check capability and resource restrictions again on the concrete pipeline.
Persist its routes with the run before dispatch and keep the original definition hash. Keep the decision on
the turn separately from the actual answering model. Start Pi on the selected model and thinking level;
for a local target only, use the extension to enforce the saved choice, task grant, budget and lease in the
process that owns the request. The extension cannot pick a different stage route. In particular, 0256's
escalation from local rung 2 to cloud rung 3 does not apply after a pinned stage launches. Compaction and
extension calls use the same pin even though Pi supplies no branch state for those requests. A mismatch
stops the request instead of switching targets.

Native model and effort negotiation is part of startup, before submitting work. Failure there stops the stage,
even if a different CLI might work. Never fall back across a launched session, resume a native session, replay a
write or grant an extra resource. Independent review, gates, proofs and publication checks do not depend on
which rung won.

## Consequences

Native-only routes need no Pi subprocess. The server classifier uses the built-in provider registry and its
environment authentication, not a running chat's extensions or private Pi login. If unavailable, record the
failure and use the heavy rung. This can cost more. Orchestration still uses Pi. Resolving opted-in stages
together makes their pressure readings snapshots; a later change in quota or login can stop a pinned launch.
The alternative, reselecting at every wake or after a CLI failure, would detach permissions and review evidence
from the actual worker and risk repeating work.
