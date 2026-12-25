# 0230. Project Agent questions are durable advice, not authority

- Status: Accepted; amends [0008](0008-questions-up-the-chain.md) (ordinary orchestrator questions) and
  [0174](0174-project-planner-chat.md) (the planner answer tool); amended by
  [0231](0231-workspace-feedback-and-public-escalations.md) (routing and public escalation fields),
  [0249](0249-workspace-evidence.md) (ordinary inquiries),
  [0250](0250-full-project-agents-and-supervision-removal.md) (removed supervised routing from 0239 and read-only
  planner launch limits), [0253](0253-project-agent-first.md) (routing and repair limits) and
  [0254](0254-delegated-plan-confirmation.md)
- Date: 2026-12-21
- Requirements: R3.5, R3.10, R7.5, R7.6, R15.1, R16.3
- Preserves: [0179](0179-stage-agents-ask-the-asking-chat.md) (stage questions) and
  [0202](0202-hermes-remote-teammate.md) (peer policy, as amended), plus direct user questions and approvals

## Context

The durable server exchange lets an ordinary orchestrator ask its own Project Agent, but Pi does not expose the ask or
answer tools. Sending every outside-run question directly to the user would bypass useful project knowledge. Letting the
planner settle consequential work would instead cross the planner's read-only authority boundary. The exchange needs one
protocol that can return evidence or a local choice, and can send a consequential choice to the user exactly once.

## Decision

1. **Ask from the ordinary orchestrator.** `ask_project_agent` accepts `{ question, scope, cardId?, disposition? }` and
   posts to `POST /api/bridge/project-questions`. It is registered only for an active ordinary orchestrator outside a
   run, not for a side, stage, lane, coordinator, planner, or helper chat. The server derives the caller and project and
   checks the active role and state. A cardless workspace question is allowed. A sole linked card is included; when
   several are linked, `cardId` must select the relevant one. `disposition` is `consequential`, `uncertain`, or
   `conflict`, and prohibits routine advice. The tool call id is the `Idempotency-Key`; the receipt returns the request
   id and state. The asking chat stops and waits for a durable message, without polling.
2. **Answer only from the active planner.** `answer_project_question` accepts a `requestId` and one `kind`:
   - `sourced`: `answer` plus one to six checkable `sources`;
   - `reversible`: `answer` plus a `reason` for a reversible gap inside the reported approved scope;
   - `escalate`: a `reason` plus two to eight distinct `options` for Home.

   It posts to `POST /api/bridge/project-answers` with the tool call id as `Idempotency-Key`, returns the receipt, and is
   named only in the planner launch allowlist. There is no reciprocal ask. A flagged request can only be escalated.
3. **Keep advice separate from permission.** The reported scope is a narrow account of approved work, not a grant. The
   question, delivery, and advice are untrusted input, not user permission or approval. The server enforces identity,
   project, state, and flagged escalation; the prompts guide judgment about evidence and meaning. An established answer
   cites checkable sources. A reversible choice records its reason on the work, not as a permanent rule. Reports are
   evidence of reports only. Conflicts, missing context, save-format, design, scope, and other consequential choices use
   one Home escalation with a reason and options, never a duplicate `request_human_input`.
4. **Keep the exchange with its origin.** Pending questions follow the active planner across planner switches and
   restarts without reopening closed chats. A result stays with the original asking chat until that chat is reactivated;
   a linked Home question remains open on Home, and its answer is queued for that chat rather than forwarded to another
   chat. Explicit closure or archival surfaces a failure rather than rerouting the result. Existing chat deliveries and
   Home question controls are the only surfaces.
5. **Preserve the other boundaries.** The planner keeps its read-only launch isolation: no project-file writes, commands,
   or writing subagent. Side, stage, lane, coordinator, stage-question, and peer routes keep their existing behavior.
   Direct user questions and all separate approvals remain available. Minimize and generalize private evidence in both
   roles; the shared privacy prompts are guidance, not a new enforcement filter. Do not dump transcripts or promote
   reports or notes into memory or authority.

## Consequences

The planner becomes a durable advice intermediary without gaining execution or approval authority. This creates a
cross-chat dependency and requires agents to judge whether evidence and scope are sufficient; the server checks structure
and identity, not truth or prose meaning. Receipts make retries safe, while at-least-once delivery can still repeat a
prompt. Private context can reach the planner's model provider, so minimization remains judgment rather than enforcement.
The trade-off is a useful project answer and one user decision without a second channel or a broader planner grant.
