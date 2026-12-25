# 0251. Put Current work in phone chat actions

- Status: Accepted; amends [0219](0219-project-status.md) for phone placement only
- Date: 2026-12-25
- Requirements: R5.7, R11, R14.5

## Context

Even collapsed, the inline summary and Chat and Memory tabs leave little room for the transcript on a short
phone, especially with the keyboard open.

## Decision

In a Project Agent chat on a phone, put **Current work** with live priority counts and **Memory** in Chat
actions. Open the read-only work details and Refresh in a sheet. Keep the desktop summary inline and folded
by default. The status source, subscriptions, links and permissions do not change.

## Consequences

The chat keeps one header while typing and reading. Counts and Memory take one extra tap. The Home badge
stays visible and still counts the whole inbox, not the project's work.
