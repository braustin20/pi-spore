# 0209. An approved review's findings get one polish turn

- Status: Accepted; amended by [0239](0239-declined-workspace-pr.md) for review without a worker
- Date: 2026-12-06
- Requirements: R6.3, R6.4, R6.5
- Changes: [ADR 0140](0140-pipeline-stage-agents.md) and [ADR 0178](0178-parallel-reviews-and-early-gates.md) (how a
  review stage or group ends), [ADR 0162](0162-orchestrator-starts-pipeline-runs.md) (the end message)

## Context

- A reviewer often approves with `important` or `minor` findings. An APPROVE ends the member's review, and its
  findings never reach the worker. A fix turn starts only for a REVISE or a red gate.
- The end message names only the last review's findings. In a parallel group, the other approving member's notes
  are lost, so the orchestrator never sees them either.
- The user's own pipeline files (`~/.pi-spore/pipelines/default.toml` and `light.toml`) put the gates in a later,
  separate stage, not in the review group. The change must work for them with no edit.

## Decision

1. **When.** A review stage, or a parallel group with reviewers, ends with every reviewer member's last review an
   APPROVE, and the gates of that round green. If at least one of those reviews has an `important` or `minor`
   finding from a stage with polish on, the worker gets one **polish turn** before the group ends. With no such
   finding there is no polish turn. Both `reviewer` and `adversarial-reviewer` count.
2. **Not after a fix.** A group that ends through a fix (a REVISE, a Jev stop, a last fix, an accepted round limit,
   or a red gate's fix) gets no polish turn; the normal fix covers that round. A group whose next review round
   approves after a fix gets the polish as in 1.
3. **The polish turn** is a worker turn of kind `polish`, on the run's worker, in the group's round. Its prompt lists
   each finding once, numbered, with its stage, severity, title, file, and line. It says the reviewers approved, the
   findings are optional, to fix the ones worth it and decline the rest with one line each, and to keep the change
   small and start no new work. No review follows it.
4. **Responses.** The polish report has `responses`: one entry per finding number, `fixed` or `declined`, and a
   decline needs a one-line `reason`. `responses` on any other turn, a number that names no finding, or a decline
   with no reason is 400 `bad_report`. The first polish report that leaves a finding out is refused once with 409
   `missing_responses`, which names the missing numbers. The next report is taken as it is.
5. **Gates after it.** Gates in the group (`with_previous = true`) run once more after the polish, as after the last
   fix. Gates in a later stage run after the polish, because the group ends only when the polish reported. A red gate
   after the polish is handled as after any last fix: in the group it ends the run `failed`, and a gate stage alone
   ends it `failed` as it always does.
6. **Stage key `polish`.** A reviewer stage may set `polish = false` to keep its findings out of the polish turn. A
   missing key means `true`, so every existing file, built-in or the user's, gets the polish turn. A value that is not
   a boolean, or the key on a worker or gate stage, is 422 `bad_pipeline`.
7. **Failed polish turn.** Retry and Fresh agent (ADR 0198) treat it as a failed fix turn: a fresh worker gets the
   handoff note and the same polish prompt. A fresh worker of a fix or polish turn runs on the worker stage's model,
   not the model of the review stage that holds the turn.
8. **End message.** It lists each reviewer stage's last review with its verdict and findings, not only the last
   review. A finding the polish turn answered shows `fixed` or `declined: <reason>`.
9. **Pipeline tab.** The timeline shows the polish turn as its own row, with each finding's response.

## Consequences

- Reviewer notes reach the worker in every pipeline, with no file edit, and the orchestrator reads what was done
  with each one.
- A run that approves with findings costs one more worker turn and, with grouped gates, one more gate run.
- The polish change gets no review. A polish that breaks a gate fails the run, as a last fix does.
- A group whose last round has a red gate gets the normal fix and no polish, so its approving findings still go
  unanswered. The end message lists them.
