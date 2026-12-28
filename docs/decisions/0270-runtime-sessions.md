# 0270. Bind each chat to its runtime, not its model

- Status: Accepted; supersedes [0002](0002-agent-runtime-pi-rpc.md)
- Date: 2026-12-28
- Requirements: R1.4, R1.6, R3, R4

## Context

Pi extensions need process isolation. That does not mean a workbench chat is an RPC process. A chat outlives
many launches. A model name does not identify the runtime that can read its history. A prompt can still be
pending while text, tool updates and permission requests arrive. Neither a prompt receipt nor a tool result
means the turn has finished.

## Decision

Use an internal runtime and session contract in `modules/agents`. Pi remains the default and only production
runtime. Keep one `pi --mode rpc` process per live Pi session, the existing extensions and spore-bridge, and
SQLite workbench state rather than Pi Durable. The adapter owns Pi requests, event translation and session
files. The manager owns scheduling, lifecycle, delivery attribution, token scope and model policy.

Persist the runtime on each chat. Existing rows are Pi. Keep `session_file` for Pi alone and keep opaque
resume references separate. Reject a mismatched runtime, incompatible history or unsupported operation;
never pick another runtime from a model, copy a foreign session, or replay a turn to rebuild context.

Keep optional operations explicit. A permission reply uses a single live request and an offered choice ID,
not a tool ID or label. Pi extension dialogs stay dialogs. Neither path changes workbench approvals.

## Consequences

The Pi CLI setup, JSONL files, browser streams and existing delivery and pipeline protocols remain usable.
A session implementation must translate its own events and preserve history identity. The workbench cannot
transparently move a chat to another runtime. An unavailable runtime needs to be restored to resume its chat.
There is no runtime picker, new transport or permission endpoint.
