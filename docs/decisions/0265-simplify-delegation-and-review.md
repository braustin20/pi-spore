# 0265. Simplify delegation and review to single-pass evidence

- Status: Accepted. Amended by [0268](0268-task-pr-base-recovery.md) and [0271](0271-linked-pipeline-passes.md).
- Date: 2026-12-27
- Requirements: R4.4, R6, R7, R9, R11.4, R11.8
- Supersedes: [0015](0015-review-rounds.md), [0209](0209-polish-turn-after-approved-reviews.md),
  [0214](0214-last-fix-answers-each-finding.md), [0227](0227-confirm-the-named-action.md), and
  [0254](0254-delegated-plan-confirmation.md) for new work (pre-upgrade grants remain supported).
- Amends: [0120](0120-orchestrator-chat-and-card-models.md), [0140](0140-pipeline-stage-agents.md),
  [0150](0150-run-worktree-and-green-merges.md), [0158](0158-revise-lane-is-a-fix-pass.md),
  [0162](0162-orchestrator-starts-pipeline-runs.md), [0163](0163-card-work-ends-with-a-pr-by-approval.md),
  [0178](0178-parallel-reviews-and-early-gates.md), [0244](0244-declined-workspace-pr.md),
  [0250](0250-full-project-agents-and-supervision-removal.md), [0253](0253-project-agent-first.md),
  [0263](0263-task-pr-authority.md), and [0264](0264-replacement-task-plan-binding.md).

## Context

Over time pi-spore accumulated multiple workflow layers meant to control agent behavior deterministically:
multi-round review/fix loops, the Jev early-stop classifier, round-limit Home approvals, automatic polish turns,
mandatory worker finding-response checklists, `cut_run` and `cut_lane`, mandatory pre-work shared-understanding
and `TaskPlan`/`taskRuns` confirmations, and automatic escalation of reviewer disagreements or local diagnostic
failures. Together these mechanisms caused frequent user interruptions, brittle failure modes when work adapted
after starting, and heavy state-machine code governing decisions capable agents should make themselves.

## Decision

Deterministic server code owns genuine safety boundaries, execution, persistence, and accurate evidence. Agents
exercise engineering judgment within those boundaries.

- **Single-pass review and gates.** Every pipeline runs its worker stage (if any), then one pass of independent
  review and gates. Automatic fix loops, multi-round review loops, the Jev early-stop classifier, automatic polish
  turns, mandatory worker finding-response checklists (`responses` / `missing_responses`), round-limit Home
  approvals, `cut_run`, and `cut_lane` are removed. Legacy TOML keys (`rounds`, `fix_passes`, `early_stop`,
  `polish`) are accepted on parse and ignored at runtime so existing pipeline files keep working. Pre-upgrade open
  `pipeline-round-limit` approvals still resolve cleanly without starting automatic fixes.
- **Outcome-based start without mandatory pre-work plan confirmation.** For new work, including new delegated
  Task PR grants (`directStart: true`), the user-approved card start and scope snapshot authorize implementation.
  Orchestrators and coordinators decide slice structure, supporting file changes, lane layout, and corrective work
  without stopping for mandatory pre-work shared-understanding or `TaskPlan`/`taskRuns` confirmation. File lists in
  briefs are guidance, not exhaustive edit permissions; reviewers evaluate whether each changed file belongs in the
  change and accept necessary supporting edits. Pre-upgrade Task PR grants without `directStart` keep their original
  plan-confirmation terms.
- **Responsible-agent judgment with honest attribution.** When a reviewer returns `revise` or a nonmandatory
  local-only diagnostic fails, the pipeline ends `failed` and reports the findings to the owning chat. The
  orchestrator or coordinator decides whether to fix and re-run or proceed with a short explanation (for `revise`)
  or pre-existing/environmental evidence (for a completed nonzero local-only diagnostic). The server records that
  decision strictly under the responsible agent's role (`orchestrator` or `coordinator`) and agent ID—never
  attributed to the worker. Actual worker reports remain separate under worker identity. Original `revise` verdicts,
  blocking findings, and failed pipeline or check statuses are never hidden or rewritten to `approve` or `passed`.
- **Mandatory checks stay strict.** `check`, `test`, any action declared in tracked `.pi-spore/config.toml` (even
  when overridden in `config.local.toml`), project or built-in pipeline gates, coordinator `run.gates`, and
  protected GitHub checks cannot be waived. Only an extra action defined solely in `.pi-spore/config.local.toml`
  and run by a user pipeline is marked `localOnly: true`; a completed nonzero exit still lets mandatory gates run
  and may be accepted with documented evidence while staying visibly `failed`. Missing, interrupted, cancelled,
  signaled, errored, or unexplained diagnostics cannot be waived.
- **Evidence reuse and trusted Home presentation.** Unchanged clean commits reuse valid review and gate evidence
  (including after a PR decline with title or body edits only). Any commit change, base move, or dirty worktree
  invalidates cached evidence and requires fresh independent review and checks. Home PR approvals attach trusted
  server-verified `evidence` separately from editable title/body fields, keep untrusted declined-lane prose in a
  separate `declinedLanes` field (never inside `approval.reason` or `evidence`), and reject tampering on approve.
- **Project Agent publication judgment within ceiling.** For delegated Task PRs, the Project Agent inspects the
  complete evidence packet—including original `revise` verdicts, findings, worker summaries, responsible-agent
  explanations, and local diagnostic notes—and exercises engineering judgment to decide `open`, `open-and-merge`
  within the user's ceiling, or `refer`. Disagreements and evidenced nonmandatory local diagnostic failures are not
  automatically routed to Home solely because of a `revise` verdict or local diagnostic status. Unexplained failures,
  mandatory gate failures, missing independent review, and all publication ceilings and revocation rules remain
  enforced by the server.
- **Recovery and proof continuity.** Fresh agent replacement preserves failed turns as history while Task PR
  certification and the agent graph evaluate the live replacement turns accurately. Follow-up `revise` and
  cumulative review runs retain earlier contributing tests and regression proof links across single workspaces and
  integrated run lanes.

## Consequences

- Routine cards run with far fewer user interruptions: one start approval and (unless delegated to the Project
  Agent) one publication approval, while keeping independent review, mandatory checks, evidence integrity, and
  explicit publication boundaries intact.
- Pipeline state transitions and prompt rules are substantially smaller and easier to reason about.
- Existing user/project pipeline TOMLs, open round-limit approvals, and pre-upgrade Task PR grants continue to work
  without database migration breakage.
