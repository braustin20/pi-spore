# 0260. Put desktop Current work beside the Project Agent chat

- Status: Accepted; amends [0219](0219-project-status.md) and [0251](0251-phone-current-work.md) for desktop placement only
- Date: 2026-12-25
- Requirements: R5.7, R5.8, R11

## Context

Desktop workspaces show progress beside the conversation. Expanding project status above the transcript
instead moves the conversation and leaves less room for reading.

## Decision

Show the read-only Current work list in a collapsible Work column on desktop, open by default. Keep the
same priority counts, links and Refresh. This is not a workspace Details panel. Phone placement stays in
Chat actions.

## Consequences

The desktop chat starts narrower. Readers can fold the column without leaving chat. Status reads,
subscriptions, Memory and permissions do not change.
