# 0229. Answer new assistant questions outside human chats

- Status: Accepted; [0236](0236-shared-local-messaging.md) clarifies answers for shared local threads.
- Date: 2026-12-21
- Requirements: R2.8, R3.10, R14.5–7, R19.9–13
- Amends [0226](0226-scoped-assistant-messaging.md) (grant scope) and
  [0220](0220-portable-project-memory.md) (automatic access to project notes).

## Context

A desktop reply on every question makes the user relay routine facts. Sending the question to an active
planner would mix private chat history, tools and user decisions with untrusted input. A separate model
call still discloses information and costs money, even if it produces no reply.

## Decision

A current project grant allows a new question to start one tool-free Project Agent turn and receive its
answer without human review. Existing grants count. Do not backfill old questions. Notices, discovery
signals and replies never start turns. Run in grant order, with the planner role defaults, not a chat's
session, instructions, capabilities or overrides. Fail closed if the model cannot run in isolation.

The server supplies only bounded nearby exchanges on this grant, relevant project notes and eligible
project docs, and limited local work facts. Do not search global preferences. Ask for a brief factual
summary without private references. Decline unsafe requests quietly. Hold genuine decisions for the user.
Record an uncertain dispatch rather than automatically trying again. Check the project and original grant
before dispatch, before publication and on peer reads. Keep desktop replies and history.

## Consequences

The provider can see private project passages. A bearer holder can incur usage and learn project facts.
Removing access blocks further delivery and retrieval but cannot recall submitted data or previous replies.
Isolation limits the model's inputs and powers, not what it may say about those inputs. Instructions and
structured output are not a disclosure filter. A deployment that cannot accept this risk should not grant
access. See [messaging](../messaging.md) for setup and outcomes.
