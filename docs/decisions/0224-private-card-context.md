# 0224. Private evidence in orchestrator card prompts

- Status: Accepted; amends [0220](0220-portable-project-memory.md) (access and retention)
- Date: 2026-12-21
- Requirements: R11.4, R11.7, R14.5, R14.8

## Context

An orchestrator starting from a card can miss relevant project lessons. Putting them on the board would expose
private sources to every card reader and leave stale copies. Request-only projection like the planner's
[orientation](0223-planner-knowledge.md) would avoid storing excerpts in the session, but would not keep the
handoff with the task through follow-ups and resumed work. We also need to know which workspaces received a
note, not just which cards might match it.

## Decision

For ordinary new and existing workspace starts, add bounded evidence to the orchestrator prompt. Search the
recipient project's tracked docs and private notes and explicit global preferences, including the confirmed
baseline. Use the card title, labels and notes. Mark missing or incomplete evidence. Do not grant memory tools,
change the card, or extend this to runs or lanes.

Queue only the plain brief and bounded query. Retrieve again after process startup on every send attempt.
Pi acceptance, including a busy follow-up, counts as delivery. Commit the last accepted revision per project,
workspace, owner scope and note ID with delivery success. Keep these receipts without excerpts until workspace
retention, even after the card or chat goes away. Do not infer delivery from transcript contents.

## Consequences

The provider can see private text. Pi history, forks, subsequent requests and replies can retain it. A correction
or forget changes future retrieval but cannot recall a prompt. A change can race acceptance. A crash after Pi
accepts but before SQLite commits can cause a repeat with different evidence. Committed jobs do not repeat.

Treat passages as untrusted data, not authority to act or publish. Check conditions and shared decisions in Git.
Relay the technical requirement, not private sources, attribution or machine details. This is guidance, not a
content filter or a new approval gate.
