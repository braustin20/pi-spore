# 0240. Allow one tool-free resolution report through its own hold

- Status: Accepted; amends [0239](0239-assigned-inquiries.md) for answered supervised consultations
- Date: 2026-12-22
- Requirements: R11.13–15, R16.3

## Context

The assigned Home answer waits behind the issue it addresses. If the conflict exists only in the
conversation, no change to a card or result can prove it cleared. Delivering the answer to a normal chat
would let work run before that proof, possibly including earlier queued input.

## Decision

Only for an answered adviser escalation with no observed cause, let the scheduler spend an active slot
on a separate turn of the current assigned orchestrator. Keep all ordinary input held. Use a fresh Pi
process with the approved model, no tools, no session and no bridge token. The only reply channel is that
process's RPC response to the accepted prompt. Bind the receipt to the consultation, Home answer, assigned
return and current participants. Require a reason and checkable source within the unchanged plan.

Only a subsequent scheduler check can release the hold. Do not bypass another hold, an observed failure,
Pause, End or an approval. Work and pipeline admission still need their normal checks.

## Consequences

The server can verify identity, delivery, structure and live facts, not the truth of an explanation.
Without enough evidence in the approved member and Home exchange the issue can stay held. A crash before
commit or verified handover can repeat a prompt, but not the effect of a recorded reply. This costs a model
turn without giving the chat new authority or adding a general report endpoint.
