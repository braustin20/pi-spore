# 0272. Deliver complete Task PR evidence without a content scan

Status: Accepted.

## Context

A delegated decision requires the complete comparison. The Task PR scanner mistook TypeScript declarations and runtime token handling for credentials. Narrow syntax exceptions still blocked valid proposals, and redaction would leave gaps in the review.

## Decision

Do not scan Task PR evidence or the Project Agent's decision reason for credential patterns or local paths. Send the complete packet only to the authorized Project Agent. Keep evidence selection, access checks, inspection progress, approval limits, revocation and manual review unchanged. Existing manual approvals stay manual.

## Consequences

A credential or private path included in the selected material can reach the configured model provider. Keep private data out of commits, reports, briefs, proofs and public reasons before filing. This decision does not expand which files or sessions can be read, remove other secret protections or authorize publication.
