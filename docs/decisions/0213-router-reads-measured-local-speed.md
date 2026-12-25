# 0213. The router reads a measured snapshot of local prefill speed, and calibration splits outcomes by model

- Status: Accepted (user approved 2026-12-07); first-token check extended to eligible rung 2 tasks by
  [0256](0256-reviewed-local-implementation.md).
- Date: 2026-12-07
- Requirements: R4.2, R4.3, R4.5, R4.7, R18
- Changes: [ADR 0141](0141-router-ladders.md) (when the local target takes a rung-1 task) and
  [ADR 0144](0144-routing-calibration.md) (which outcomes the report and its suggested bar count)
- Builds on: [0208](0208-model-call-metrics.md) (`usage_model_calls`)

## Context

ADR 0208 records every model call with its token counts, first-token time, and prefill and decode speeds. Nothing in
the router uses them. The router sends a rung-1 task to the local target whenever it fits the context budget and the
queue allows it (ADR 0141), however long the target would take to read it.

The router is a Pi extension in every agent process and in plain `pi`. It reads files (`settings.json`,
`usage/<plan>.json`, the lock folder), never pi-spore's database.

The user's data, checked on 2026-12-07 (local target `unraid-strata/qwen3.8-flash-next-unsloth-ud-q4_k_xl`, 663 live
calls with times, 2 days):

- **Prefill speed depends on the prompt size.** The median prefill speed of all calls is about 400 tok/s, because
  most calls add under 1,000 uncached tokens to a cached prompt and the fixed overhead dominates. Calls with at least
  5,000 uncached tokens read 1,000 to 3,200 tok/s. Their token-weighted speed (all their uncached tokens ÷ all their
  first-token time) is **1,372 tok/s over 42 calls**. A median of all calls would overstate the time of a big
  prompt about threefold.
- **Big first prompts are slow.** The 5 calls with over 60,000 uncached tokens took 124 s on average to the first
  token. Of 88 local decisions, the token estimate had a median of 49,178, a 90th percentile of 113,136, and a
  maximum of 168,364. At 1,372 tok/s those wait about 36 s, 82 s, and 123 s before the model writes anything.
- **Errors are rare and isolated.** 23 local calls ended in error since 2026-11-15, 19 of them "the engine stopped
  unexpectedly". Never more than 2 in any hour, against 50 to 170 calls in that hour. A per-session rule already moves
  a session up a rung after a context overflow or two failures in a row (ADR 0141).
- **Outcomes depend on the model.** 80 local pipeline runs have a reviewer verdict: 76 on the Q4 target (61 passed)
  and 4 on the earlier IQ2 target (3 passed). The calibration report (ADR 0144) mixes them, so its suggested bar
  counts outcomes of a model the user no longer runs. The Qwen 4 bench will add another.

## Decision

### The snapshot

- The usage module writes `~/.pi-spore/router-stats.json` (under `PI_SPORE_HOME`) on a timer: at server start, then
  every 10 minutes, as one job. It writes a temp file and renames it, as the plan files do.
- It sits in the home folder, not in `usage/`: the router reads every `usage/<name>.json` as a plan file.
- Content, for each model with `local = 1` in `usage_model_calls`:

  ```json
  {
    "writtenAt": 1765135200000,
    "models": {
      "unraid-strata/qwen3.8-flash-next-unsloth-ud-q4_k_xl": {
        "coldPrefill": { "calls": 42, "tokens": 1135830, "ms": 828107 }
      }
    }
  }
  ```

  `coldPrefill` sums the live calls of the last 7 days with at least 5,000 uncached tokens (input + cache write) and
  a first-token time: their uncached tokens and their milliseconds from start to first token. Backfilled rows have no
  first-token time and never count. The snapshot holds sums, not speeds, so the router applies the sample rule and
  the record can say why it ignored one.
- The schema and the reader live in `@pi-spore/router`. The usage module imports the schema to write the file.

### What the router reads, and what it changes

- On a new decision, when the task's rung is 1 and the local target could take it today, the router computes the
  target's cold prefill speed (tokens ÷ seconds) and the estimated first-token time: token estimate ÷ that speed.
- Over `router.localMaxFirstTokenSeconds` (new setting, whole seconds, 0 = no limit, default 120), the local target
  is passed over like a target over its budget: the task goes to the rung's cloud model on the first plan with room.
  The reason says, for example, `local first token about 123 s (168364 tokens at 1372 tok/s over 42 calls) is over
  router.localMaxFirstTokenSeconds 120`. Explore (ADR 0144, 0173) never overrides it.
- The router ignores the measurement, and decides exactly as before this ADR, when:
  - the file does not exist;
  - it was written more than 60 minutes ago (the server is not running);
  - the target's model has fewer than 10 cold calls, or none;
  - the file does not match the schema. This one adds a reason line that names the file and the error, so a broken
    writer is seen, and never sends the task to rung 3.
- The router only reads. It never writes `router.*` settings, ladders, tiers, or local targets.
- Not used: decode speed, time to first token of small calls, error share, queue wait, and outcomes. Each was weighed:
  - Decode speed and the expected output are the same for every task, so they do not change the choice between two
    tasks. They stay on the Usage page.
  - An error-share rule would not have fired once in the user's data, and the per-session escalation already handles
    a target that keeps failing. Passing a target over for its errors also stops the calls that would show it
    recovered.
  - The queue: with `router.maxQueued` 0 a busy target is already passed over; with a higher value the wait depends
    on how long the task ahead of it runs, which no number predicts well.
  - Outcomes stay with calibration below, where the user applies a suggestion; the router never changes its own bar
    from them.

### Records

- Each `initial` record gets `measured` when a local target is in the catalog and the file exists:

  ```json
  "measured": {
    "model": "unraid-strata/qwen3.8-flash-next-unsloth-ud-q4_k_xl",
    "statsAt": 1765135200000,
    "calls": 42,
    "prefillTps": 1372,
    "firstTokenSeconds": 123
  }
  ```

  When the router ignored it, `measured` has `model`, `statsAt` when there was a file, and `ignored` with the reason
  (`"8 cold calls, fewer than 10"`, `"written 75 min ago"`). No file means no `measured` field.
- When the measurement passed the target over, the reasons say so (above). The Usage page shows the reasons, so it
  explains the choice with no new view.

### Calibration splits outcomes by model

- The report of ADR 0144 counts a local outcome for the model its decision record names.
- Its buckets, bars, and suggested bar count only the outcomes of the first local target's model in the current
  settings. A new model id starts with no outcomes, so "too little data" shows until it has 20.
- It adds one row per local model with outcomes: local outcomes, passed, and the mean review rounds and fix passes
  from `usage_outcomes`. The API, the CLI (`pi-spore usage calibration`), and the Usage page show it.

## Consequences

- A rung-1 task with a big prompt can go to Haiku or Luna instead of the free local model. At the default 120 s,
  about 1 in 88 of the user's past local decisions would have.
- The router reads one more small file per new decision.
- Without a running pi-spore server, plain `pi` routes as before after an hour.
- The estimate is still about 4 characters per token, so the time is as rough as the token estimate.
- A model that runs only small calls for a week has no cold calls and is never passed over for speed.
- After a quant or machine change, calibration shows too little data again until the new model has 20 outcomes. The
  old model's numbers stay in its row.
