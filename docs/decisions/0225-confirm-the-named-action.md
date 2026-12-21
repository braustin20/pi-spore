# 0225. Confirm only the named action

- Status: Accepted; amends [0120](0120-orchestrator-chat-and-card-models.md) (the routine plan-review offer only)
- Date: 2026-12-21
- Requirements: R3, R6, R7, R11, R15
- Changes: [0120](0120-orchestrator-chat-and-card-models.md) (the workspace plan-review offer and conditional branch)
- Preserves: [0162](0162-orchestrator-starts-pipeline-runs.md) (plan consent covers described runs) and
  [0200](0200-questions-link-to-artifacts.md) (artifact links)

## Context

The workspace, Project Agent, and run coordinator used different planning confirmations. The workspace offered a
routine plan-review choice and a conditional reviewer branch, while the planner and coordinator used a pre-output
confirm with a parenthesized assumptions summary. On 2026-12-21 the user chose one final, self-contained confirmation
across those roles. Yes should authorize only the action explicitly named in it, not an implied chain of later work.

## Decision

- Preserve necessary clarification rounds. End planning with one final `request_human_input` on Home containing
  exactly one confirm step, as the last tool call of the turn; then stop. Small jobs still get this one confirmation,
  with no earlier or second approval for the same action.
- Make the confirm prompt self-contained Markdown: **Is this the shared understanding?**, then **Outcome** with short
  `-` bullets, separate **Decisions** and **Assumptions**, and **Implementation and checks** when relevant. Omit empty
  groups, do not add a parenthesized summary, and end with a bold role-specific Yes action. Keep dated decisions and
  assumptions in the resulting plan, cards, spec, and relevant briefs.
- A Yes covers only the final bold action. The planner writes proposed cards only and never starts work. The
  coordinator names the actual next action, normally writing the agreed spec artifact, and does not gain lane or other
  authority. The workspace starts the described implementation and covers all its described runs, including small
  jobs. No starts nothing; gather feedback, revise, and reconfirm. Material scope, design, or pipeline changes need a
  fresh confirmation.
- Remove the routine plan-review offer and its conditional branch. An explicitly requested reviewer remains allowed;
  declared implementation and adversarial reviews, tests, gates, and required visual comparisons remain. Separate
  GitHub, model, and Unity permissions remain separate. The workspace drafts the full plan with `artifacts_write`
  before asking, attaches the plan, relevant existing briefs, and approved visuals for optional reading, and names
  slices, pipelines, routing, and checks. Settle unresolved design with required comparisons first; picking a design
  never starts work.
- This is guidance only. Reuse the existing trusted prompt composition and Markdown/Read controls. Do not add a
  supervision mechanism, runtime authorization, remote power, UI, schema, configuration, or validation change. Ordinary
  card text is not a grant; a future explicitly approved supervision grant would cover only its named work without
  re-asking.

## Consequences

The confirmation is easier to read and the consent boundary is explicit, but each role must still write a useful
summary rather than relying on an attachment. Existing pipeline reviews and separate permissions are not skipped.
The prompts guide the agent; the existing tools and consent boundaries remain the enforcement mechanism.
