# 0215. Settings can change a role's thinking level in Pi's file

- Status: Accepted; amends [0181](0181-role-models-in-pi-settings.md)
- Date: 2026-12-19
- Requirements: R3.1, R3.2, R17.1

## Context

Pi and pi-spore already read `subagents.agentOverrides.<name>.thinking`. Leaving it to manual edits would keep
pi-spore's write access limited to `model`, but users could not check a level against the model in Settings.

## Decision

The user-only role models API may also write `thinking` for the same roles and subagents. Each PUT still changes
one key. `{ thinking: null }` removes it; `{ thinking: "off" }` sets an explicit level. Reject a new level that
Pi says the role's own model cannot use. When support is unknown, offer the standard levels and say it is
unverified. A model change keeps the saved level and the page flags a mismatch.

## Consequences

The two controls share one settings file and write queue. No agent tool can change the defaults. They affect
new sessions only. As before, setting either override for a planner or coordinator stops inheritance of both
from the orchestrator. Settings explains this before the user chooses.
