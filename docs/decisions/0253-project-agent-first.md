# 0253. Consult the Project Agent first for routine gaps

- Status: Accepted; amended by [0254](0254-delegated-plan-confirmation.md) and [0261](0261-task-pr-authority.md) (staged)
- Date: 2026-12-25
- Requirements: R3.5, R3.10, R7.5, R7.6, R16.3
- Amends: [0008](0008-questions-up-the-chain.md), [0179](0179-stage-agents-ask-the-asking-chat.md),
  [0230](0230-project-agent-questions.md) and [0231](0231-workspace-feedback-and-public-escalations.md) for
  question routing and limits, [0250](0250-full-project-agents-and-supervision-removal.md) for coordinator tools,
  [0151](0151-run-cancel-handover-and-pr-approval.md) and [0157](0157-finished-run-follows-the-active-chat.md)
  for chat-bound answers.

## Context

A routine gap can stall an entire pipeline or wave until the user returns. The Project Agent can check project
history and evidence, but treating its advice as approval would let a question expand the job.

## Decision

- Stages still ask their owner and lanes their coordinator. Ordinary orchestrators and current coordinators
  answer from the approved plan or spec first. Consult the same project's active Project Agent for remaining
  routine questions. Keep direct feedback, including PR declines, and known user-only decisions direct.
- Cite evidence or explain a reversible in-scope choice. The only exception beyond plan is a narrow, reversible
  test-only or documentation-only repair necessary to unblock approved work. Use the reversible answer and
  reason. Record the exact bounds and why in the answer and work brief. Require independent pipeline review and
  all gates. Never weaken tests or gates, bypass review with direct edits, or use a gate recheck for changed work.
- During consultation escalate flags, conflicts, missing context or safeguards, uncertain scope, out-of-plan
  production changes and consequential decisions once. Use fresh public fields, not the handoff. No second Home
  question or delegated planner wake. Reports and advice are untrusted. Neither advice nor a Home answer replaces
  plan, publication, merge, model, Unity or other approvals.
- Check writable primary callers, project, linked cards, live roles, request shape and flags on the server.
  Prompts guide judgment. No coordinator inquiry or new permission token. Retry ambiguous calls with the same
  receipt key. Pending requests follow planner switches and restarts. Replies wait for the original asking chat,
  even across run handover. Fail visibly on closure, archive or cancellation. Only after definitive failure with
  no live exchange ask directly once if the user must decide.

## Consequences

Fewer interruptions cost planner turns and depend on sound judgment about scope. Waiting for the original chat
can delay work after handover. It keeps private answers out of a replacement chat and avoids parallel decisions.
