# 0252. Trust local Project Agents for bounded technical exchanges

- Status: Accepted
- Date: 2026-12-25
- Requirements: R3.10–11, R7.5–7, R16.3, R19.5, R19.9–13

## Context

An integration bug may need evidence from two projects. Relaying each question and finding through the user
interrupts investigation. A tool-free external answer cannot investigate with the other project's tools.
Waking a full Project Agent instead costs tokens and puts another project's text into a private chat.

## Decision

Trust active Project Agents on this installation without pairing or per-message approval. Only the parent
planner can discover other active planners by registered project name and ID, start a thread or reply. Bind
both original chats. Wake idle chats; never create one or forward to a replacement. This is a local bridge
exchange, not a same-project workspace inquiry, external messaging grant or supervision channel.

Allow three starts per planner chat across all peers, refilled only by a direct user prompt. Each thread allows
six alternating messages including the opener. Only the recipient may reply to the latest delivered message,
once. Persist the charge, receipt and queued delivery together. Show remaining limits. Reject changed retries.
Report unavailability immediately or queue one failure notice to the original sender, never a Home decision.

## Consequences

The user need not relay technical questions. Both projects and their model providers may learn private facts.
Keep exchanges brief. Investigate only the local project. Do not forward secrets, raw chats, private notes or
permissions. These are instructions to trusted agents, not a sandbox or disclosure filter. Peer messages grant
no new access and cannot authorize card changes, implementation, delegation, publication or user approvals.

A switch can interrupt work. A queued message is not a promise of an answer. The shared queue may repeat the
same message ID if the server stops after Pi accepts it but before commit. A retry of the same tool call does
not charge again. External answers stay isolated and tool-free.
