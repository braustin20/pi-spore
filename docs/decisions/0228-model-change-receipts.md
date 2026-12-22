# 0228. Any current project grant may signal a global trusted model server

- Status: Accepted; [0236](0236-shared-local-messaging.md) clarifies discovery for shared local threads.
- Date: 2026-12-21
- Requirements: R17.4, R19.9–12
- Extends [0226](0226-scoped-assistant-messaging.md).

## Context

An assistant may know that a server changed its loaded models. Trust is global on the desktop
([0222](0222-trusted-model-servers.md)), but messaging grants belong to projects. Per-alias permissions
would add setup for each assistant. Per-message approval would interrupt the user on routine changes.

## Decision

Every active assistant project grant permits a `model_change` submission naming any trusted desktop alias.
The desktop alone resolves the name and forces discovery. No endpoint, settings, credentials or model choice
can accompany the signal. Unknown aliases cause no fetch. Text messages are never commands.

Keep one entry in the assistant's project thread. Return only a request id and coarse outcome via the
[scoped protocol](../messaging.md#http-contract). Do not start a model turn or notify the user. Check the
original grant before dispatch and publication. Resume queued work after restart, but report an interrupted
attempt as unavailable rather than risk repeating it.

## Consequences

A granted assistant, or someone holding its bearer, can test whether an alias is trusted and trigger traffic
to that server. Discovery may change selection availability across projects, including after a failure.
The receipt exposes neither model ids nor settings. Revocation blocks further requests and access to results;
it cannot recall a discovery already sent. No role, model selection or server trust changes.
