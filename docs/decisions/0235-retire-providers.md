# 0235. Retire the dedicated Providers workflow

- Status: Accepted
- Date: 2026-12-22
- Requirements: R17.3–5, R19.5, R19.12
- Supersedes the remaining decisions in [0204](0204-provider-manifest.md),
  [0205](0205-provider-apply-and-rollback.md) and
  [0212](0212-provider-flow-adds-a-model-to-an-existing-provider.md).
  Clarifies [0222](0222-trusted-model-servers.md).

## Context

The user accepted trusted model discovery. Keeping the manifest path alongside it would retain another
way to send credentials to an endpoint, two Home approvals and code that edits both Pi and routing files.
Removing installed providers or their keys would break existing choices. Backups can contain other secrets.

## Decision

Remove the manifest contract, probe, proposal tool, approvals, config writes, rollback and Settings panel.
Keep the module id and migrations. As with [Hermes](0234-retire-hermes.md), check unresolved work before
setup and job recovery, even if disabled. Refuse startup rather than decide, replay or discard it.

Leave Pi registrations, credentials and key-file references, routing, roles, manifests, backups and history
in place. Do not migrate them to trusted servers. Trust still requires an unused name and the user's
acceptance of all present and future ids. Discovery does not prove capabilities or add models to a manual
provider. Peer signals grant no new authority.

## Consequences

There is no longer per-model readiness proof or automated rollback. The user manages ordinary Pi providers
separately. A blocked upgrade needs a version with the old handlers. [Manual recovery](../messaging.md#provider-recovery)
stays private; do not expose backups or restore them over later edits.
