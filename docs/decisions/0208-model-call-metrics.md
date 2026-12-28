# 0208. Record every model call in a table, with a backfill and a daily rollup

- Status: Accepted; Ultra error storage amended by [0266](0266-google-ultra-allowance.md)
- Date: 2026-12-05
- Requirements: R18.2, R4.7
- Builds on: [0004](0004-state-in-sqlite.md) (jobs), [0022](0022-usage-tracking.md) (usage module),
  [0121](0121-retention.md) (retention pattern), [0144](0144-routing-calibration.md) (outcomes)

## Context

The user wants real numbers to compare models, quants, and machines (such as Qwen 4 against Qwen 3.8 Flash Next,
or Q5 against Q4), to follow pipelines and tasks over time, and later to feed the router. Before this, nothing
recorded time to first token or prompt-processing speed. Token sums were recomputed from session files on each
request. The user's pi-observability extension measures output tokens over a whole turn's wall time, which mixes
prefill and decode, and pi-spore must not depend on it.

What Pi gives (checked in Pi's code and session files on 2026-12-05):

- Each assistant message has `provider`, `model`, `usage` (`input`, `output`, `cacheRead`, `cacheWrite`,
  `reasoning`), `stopReason`, `errorMessage`, `thinkingLevel`, `timestamp`, and `durationMs`.
- `timestamp` is set inside the provider call, just before the HTTP request, after the router's own work
  (classifier call, local queue wait, cold start of a local server). `durationMs` runs from there to the end.
- `message_start` is a poor start time: some providers (pi-claude-bridge) send it only with the first text.
  `turn_start` is a poor start time too: on a session's first turn it includes the router's work.

## Decision

### What is measured, and where

- The agents module watches each agent's RPC stream. On every assistant `message_end` it calls the listeners of
  `AgentsKey.onModelCall` with a `ModelCall`: agent, workspace, role, chat kind, session file, the chat's model (such
  as `spore/auto`), the answering `provider` and `model`, thinking level, the three times, the five token counts,
  stop reason, and error text. Never the prompt, the reply, thinking, or tool arguments.
- Start: the message's `timestamp` (the user's choice). First token: the server time of the message's first
  `text_delta`, `thinking_delta`, or `toolcall_delta`. End: `timestamp + durationMs`, else the server time of
  `message_end`. Pi and the server run on one machine, so they share one clock.
- Prefill speed = (input + cache write) ÷ (first token − start). Pi's `input` is already the uncached part, and
  cache writes are processed too. Decode speed = output ÷ (end − first token). Both in tokens per second; null when
  a time is missing or a span is not positive.

### The table

- The usage module owns `usage_model_calls`: one row per assistant message. Beside the fields above it stores the
  project, for a stage agent its pipeline run, stage, turn, and turn kind (from `PipelinesKey.runsOf`: the agent's
  newest turn created at or before the start), the router rung for a `spore/auto` chat (the agent's newest
  `routing.jsonl` record at or before the start), whether the model's tier is `local`, the stop reason, the error
  text cut to 200 characters, and `backfilled`.
- The key for comparisons is `provider/model`. Two quants or two machines stay apart only when their ids or provider
  names differ, so the user gives each quant and each server its own model id in `models.json`.
- `(session_file, started_at)` is unique, so a message is one row. A live row replaces a backfilled row of the same
  message, because only the live row has the first token and the chat's model.
- Indexes: the unique key, `(provider, model, started_at)`, `(run_id)`, `(agent_id)`, and `(started_at)` for the
  prune.
- A failed lookup leaves its field null and the row is still written. A failed write is logged with the agent and
  the error's name only, and never touches the chat.

### Backfill

- A one-time job, `usage.model-calls-backfill`, reads `~/.pi-spore/sessions/<workspace>/*.jsonl` and writes a row
  for each assistant message, with `backfilled = 1` and null first token and speeds. It skips entries a forked
  session copied from its parent (as the token sums do), symlinked files and folders, messages without a provider,
  model, integer timestamp, usage, or stop reason, and messages older than the raw keep window. A row
  `model-calls-backfill` in `usage_state` marks it done, so it runs once. Running it again adds nothing.
- The daily prune starts only after the backfill committed its marker, so it never rolls up a day the backfill is
  still filling.

### Retention: two levels

- Raw rows are kept `usage.modelCalls.keepDays` days (global, whole number 0 or more, default 180; 0 keeps them
  forever). A daily job, `usage.model-calls-prune`, sums whole UTC days older than that into `usage_model_days` and
  deletes their raw rows, one day per transaction.
- `usage_model_days` has one row per UTC day, `provider/model`, role, and local or cloud: calls, errors, token and
  cache sums, summed duration, timed calls, and p50 and p90 (nearest rank) of decode speed, prefill speed, and
  first-token time. It is kept forever unless `usage.modelDays.keepDays` (default 0 = forever) is set.
- These are separate from `retention.days`, which is shorter and does not touch either table.

### Measured size

The backfill ran on a copy of the user's sessions folder on 2026-12-05 (1,294 session files, 491 MB, 27 days):

- 27,601 rows in 2.2 s. The table with its indexes, with agent fields filled, is 17.7 MB: about **640 bytes a row**.
- Calls a day: median 447, average about 1,020, busiest 5,911.
- At the average, raw rows grow about 0.65 MB a day, about **120 MB** at the 180-day cap. If every day were as busy
  as the busiest, the cap would hold about 680 MB.
- The rollup has a few to about 20 rows a day, about 2 to 3 MB a year.

## Consequences

- Speeds and first-token time exist only for calls made after this change. Backfilled rows have tokens and total
  duration only.
- Retries inside one provider call count in the first-token time.
- A write still waiting at shutdown is lost.
- Card 2 (chat display), card 3 (queries and the Usage page, which shows the table size), and card 4 (router use)
  read this table. Nothing reads it yet.
