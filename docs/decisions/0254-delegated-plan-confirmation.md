# 0254. Confirm a named routine plan for a delegated card

- Status: Accepted; amended by [0261](0261-task-pr-authority.md) (staged)
- Date: 2026-12-25
- Requirements: R3.5, R3.10, R7.5, R7.6, R15.1, R16.3
- Amends: [0008](0008-questions-up-the-chain.md), [0162](0162-orchestrator-starts-pipeline-runs.md) and
  [0227](0227-confirm-the-named-action.md) for the final plan Yes; [0230](0230-project-agent-questions.md),
  [0231](0231-workspace-feedback-and-public-escalations.md), [0250](0250-full-project-agents-and-supervision-removal.md)
  and [0253](0253-project-agent-first.md) for the narrow exception to advice-only routing.

## Context

Even after the user approves a Project Agent's card start, settled work can stall on another Home question.
Letting advice start work would make the scope of consent unclear. A workspace can also hold unrelated cards.

## Decision

- Only the specific linked card started at its Project Agent's request with user approval qualifies. Resolve open
  choices first. Ordinary orchestrators and coordinators send the final shared understanding for settled work
  following established patterns, including production code, to the active Project Agent. Require independent
  pipeline review and all gates. Keep explicit user review, post-decline refinement, unsettled design, security
  or data risks, new public contracts, material scope changes, conflicts and missing safeguards with the user.
- Use a distinct request and answer in the existing durable project exchange. Bind the original chat, card,
  exact public prompt, Yes action and artifact versions. The active primary planner of the same project inspects
  the plan. Only `confirm-plan` says Yes, only for the named action and runs. A spec alone grants no lanes.
  Recheck delegation and versions. Changed plans need a fresh confirmation. Advice never grants authority.
- `refer-plan`, missing or failed planner, or a completed planner turn without a decision sends the original
  confirmation and attachments to Home once. Keep recoverable deliveries pending. No timer or second planner
  notice. Only a typed user Yes counts there. Record the source and deliver to the original chat. Keep the same
  receipts, cancellation rules and single decision through retries, restarts and handover.
- Card starts, publication, merge, model, Unity and all other separate permissions remain separate. No execution
  token, new supervision service or automatic start. The server checks identity, eligibility, versions and typed
  replies. Agents judge the content and carry out only what was named.

## Consequences

Fewer interruptions cost a planner turn and depend on both agents judging scope correctly. A changed or missing
attachment can require asking again. A recoverable delivery can wait, and a repeated delivery can repeat a prompt,
but it cannot record a second decision.
