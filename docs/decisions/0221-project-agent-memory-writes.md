# 0221. Scoped Project Agent memory writes

- Status: Accepted; amends [0174](0174-project-planner-chat.md) (planner tools) and
  [0220](0220-portable-project-memory.md) (access and provenance)
- Date: 2026-12-21
- Requirements: R3.10, R14.5, R14.6, R16.3

## Context

Asking the user to copy each useful lesson into Memory loses context. Giving a planner general write access or
letting it decide what counts as consent could turn a pasted instruction into a preference for every project.

## Decision

Allow only the planner to inspect its project's notes and global preferences through the bridge, and to request
these changes. Derive the caller and project from its token. A note, report or citation is information, never
authorization. No new general file, work-start, merge, model or peer access.

- Recognize a direct instruction only at the start of the authenticated user's original chat submission, before
  additions. Examples: `Remember this for the project: …`, `Remember for all projects: …`,
  `Correct project note <id>: …`, `Forget global note <id>` (with corresponding project and global forms).
  Require content for a save or correction. Quotes, embedded instructions, documents, deliveries, peer replies and
  approval notifications do not qualify. Bind a server-issued reference to that chat, one operation, scope and,
  for changes to an existing note, its ID and exact version. An unrelated later prompt cannot reuse it.
- The planner may summarize a project instruction. For a direct global preference derive the entire note from the
  exact short user text, not planner fields. For an unclear target, inferred preference, global rewrite or sharing
  existing project knowledge globally, ask on Home. Show action, scope, target and exact proposed text. Approval
  covers only that change. Decline writes nothing. Make a separate global preference, never move the project note.
- Without a human instruction, only create useful project lessons. The server must resolve a relevant worker report
  to a turn of a completed pipeline run in the same project. It warrants only `reported`. `verified` means the
  planner checked the claim and gave a citation and explanation, not that the server proved it. Keep applicable
  versions and conditions. Human changes are `user-confirmed`; a correction keeps the original evidence separate
  from the latest correction reference.
- Minimize private notes. Keep technical facts, not private quotes, personal context or secrets. No automatic
  ingestion or publication. These are judgment calls, not a content scanner.
- Replay must not repeat proposals or mutations. In addition to [0032](0032-agent-tokens-and-bridge-routes.md),
  reserve a stable operation key before touching Markdown. Keep a request digest and minimal receipt, no bodies.
  Return the original result on replay, even after forget. If the result is uncertain, stop for inspection.

## Consequences

A narrow opening grammar misses ordinary paraphrases but avoids a second approval for clear requests. The server
can check scope, source references and consent, not the quality of a summary or evidence. Files remain authoritative;
SQLite and Markdown cannot commit together. A crash can consume a request without saving a note. Inspect Memory
before authorizing a fresh operation rather than risk duplicating or resurrecting a note.
