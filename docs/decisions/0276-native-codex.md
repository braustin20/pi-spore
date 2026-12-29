# 0276. Run isolated one-shot Codex stages with structured output

- Status: Accepted; amends [0273](0273-native-review.md) and [0274](0274-native-worker.md)
- Requirements: R1.4, R1.6, R4.4, R6, R17.3, R18.6

## Context

OpenAI through Pi does not run the Codex agent. A writable Codex session would expose the checkout and
local tools. An approval policy alone does not hide files. Exposing workbench tools to an app-server
thread would also require another permission and credential path or experimental client tools.

## Decision

Allow a user pipeline to select `codex` separately for a scoped worker or an independent reviewer. Pin
an exact CLI protocol target, a visible OpenAI model and a supported reasoning effort. Start a new
`codex app-server` over private stdio in a disposable Linux namespace. Give the trusted CLI read-only
access to its own dedicated file login, not the user's profile. No checkout, bridge credentials or host
tools. Disable shell, plugins, apps and other built-ins. Reject requests for privileges or other tools.

Send the same bounded inputs as for Antigravity. Use the non-experimental structured final answer field.
Correlate thread, turn, item and confirmed settings. Only after one valid output, matching successful
completion and clean EOF shutdown may the adapter invoke the existing scoped report tool in-process.
Keep the existing server-owned validation, edits, checks, commits, independent review and publication
rules. Never resume or replay. Bind session evidence to the attempt. Keep native identity distinct from
Pi providers without another usage poll or allowance.

## Consequences

This gives up broad tool access, interactive recovery, automatic login persistence and version flexibility.
Network access is shared. Trust the installed CLI to handle its own login and enforce its tool controls;
this is not protection against a malicious CLI or local user. Trusted host checks can execute proposed
code before review. An interrupted write requires manual inspection, not automatic rollback. Use Pi for
work outside the one-file worker or inline review limits.
