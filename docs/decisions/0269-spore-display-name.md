# 0269. Display the product name as spore

- Status: Accepted
- Date: 2026-12-28
- Requirements: R1.1, R1.4
- Supersedes: [0020](0020-name-and-layout.md) for the product display name only.

## Context

The product and CLI shared a name. Changing the command would break existing scripts and installations.

## Decision

Use lowercase `spore` in the app shell, browser title, installed app name and README. Pi is the agent runtime.

## Consequences

The CLI remains `pi-spore`. Setup instructions must use the command name. The data and config paths, default
branch and installed app identity stay the same. No migration is needed.
