# 0220. Portable Markdown for private Project Agent memory

- Status: Accepted; amends [0218](0218-project-agent.md) (chat-only view); amended by
  [0221](0221-project-agent-memory-writes.md) (access and provenance),
  [0223](0223-planner-knowledge.md) (automatic access),
  [0225](0225-private-card-context.md) (persistent card handoffs and workspace receipts) and
  [0229](0229-isolated-project-answers.md) (automatic access for external questions)
- Date: 2026-12-21
- Requirements: R1.6, R2.8, R14.5, R16.1

## Context

A useful decision can outlast a chat, workspace or project registration. SQLite alone would make queries and
transactions easy, but reading, moving or recovering a note would require the workbench or an export. A project
artifact is already outside Git, but agents have tools to read and replace artifacts. Memory needs its own
ownership and access rules.

## Decision

Shared requirements, architecture and decisions belong in Git. Private notes live outside Git under the workbench
home. Keep the technical decision, not personal details or secrets. Private means local, not encrypted, and not
permission to publish. The workbench does not scan or rewrite private details.

- `memory/projects/<projectId>/<id>.md` belongs to that project only. A global development preference lives at
  `memory/global/<id>.md` and applies to **every** project. Sharing requires writing a separate new preference
  with explicit global scope. No promotion, scope changes or per-project overrides.
- One file is authoritative, not a database row plus an editable copy. Format 1 is UTF-8, at most 64 KiB:
  a line `---`, one line of JSON, another line `---`, then the Markdown body. `MemoryMetadata` defines the JSON:
  `format: 1`, generated `id`, `owner` (`{ scope: "project", projectId }` or `{ scope: "global" }`), `title`,
  `source` (`kind`, `reference`, optional `evidence`), `conditions`, `status`, `revision` starting at 1,
  `createdAt`, `updatedAt` and optional `correctedAt` in Unix milliseconds. ID and owner must match the filename
  and directory.
- Only the authenticated workbench has an API. No bridge tool or prompt injection. Files may record `reported`,
  `verified` or `user-confirmed`. File labels are not proof. Human creation and correction set `user-confirmed`,
  never `verified`. `correctedAt` marks the last human correction. When present, `source.evidence` belongs to
  the original claim, not the correction.
- Memory is independent of chat and workspace retention ([0121](0121-retention.md)). Removing a project does not
  purge notes. Forget removes the active file, not delivered messages or external backups. No body history.
- The Project Agent editor sits beside Chat. Chat remains the default and keeps Current work
  ([0219](0219-project-status.md)). The service does not require a planner workspace or a running model.

## Consequences

Back up the memory folder separately from SQLite. Lists reread the files. Broken files stay in place for manual
repair. A single server serializes writes and checks a version of the exact bytes before correction or deletion.
Atomic publication needs a local filesystem with hard links and rename. There is no live sync, transaction with
SQLite or durable change delivery. After a restart, read the files again.
