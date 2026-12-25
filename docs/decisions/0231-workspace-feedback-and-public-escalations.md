# 0231. Keep feedback in the workspace and separate public escalations

- Status: Accepted; amends [0230](0230-project-agent-questions.md); amended by
  [0249](0249-workspace-evidence.md) (ordinary inquiries),
  [0250](0250-full-project-agents-and-supervision-removal.md) (removed supervised assignment routing from 0239)
  and [0253](0253-project-agent-first.md) (routing and repair limits); amended by
  [0254](0254-delegated-plan-confirmation.md)
- Date: 2026-12-22
- Requirements: R3.5, R3.10, R15.1, R16.3

## Context

A PR decline note can ask about a design choice. Relaying it through the planner adds a round trip and can put
internal instructions and identifiers in front of the user. A real project consultation can still uncover a decision
that only the user can make.

## Decision

- The requesting workspace answers direct feedback itself or asks once with `request_human_input` for a preference,
  scope or design decision. Consult the Project Agent for evidence, reversible gaps in approved work or explicitly
  delegated coordination. A card, decline or idle chat does not delegate coordination. A decline stands. Confirm new
  work by name and get separate permission to publish.
- During consultation, escalate conflicts, missing context and consequential choices once. The server still requires
  escalation for flagged requests. Do not also ask directly.
- For `escalate`, require a fresh public `question`, one concise trade-off as `reason`, two to eight short distinct
  `options` and a zero-based `recommended` index. File the question first, then the trade-off, a link to the Project
  Agent and a reminder that answering does not approve work or publication. Never build this prompt from the internal
  handoff. Keep ordinary question controls, receipts and durable delivery only to the asking chat.

## Consequences

Older calls must be resubmitted with the public fields rather than copying internal text or guessing a recommendation.
Existing questions are unchanged. The server checks shape and bounds; the planner must write self-contained public
prose. Advice, role checks and approval gates are unchanged.
