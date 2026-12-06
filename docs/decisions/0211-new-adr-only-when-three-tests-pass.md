# 0211. A new ADR only when a decision is hard to reverse, surprising, and a real trade-off

- Status: Accepted
- Date: 2026-12-06
- Requirements: R1.4, R3.5
- Changes: [0193](0193-project-wiki-skill-and-docs-rule.md) (what the docs paragraph every agent gets says)

## Context

pi-spore has about 210 ADRs, many of them small feature notes. Agents write a new ADR for almost every card, so the
ADRs that matter are hard to find among the rest. The same habit would spread to every project pi-spore runs. On
2026-12-06 the user picked a stricter bar for new ADRs and asked that it apply to every project running in pi-spore.

## Decision

- A new ADR is written only when a decision passes all three tests:
  1. **Hard to reverse:** undoing it would cost real work, data, or trust (a schema, a protocol, a security
     boundary, a public contract).
  2. **Surprising without context:** a reader who was not there would likely ask "why?" or change it back.
  3. **A real trade-off:** there were reasonable options, and this one gives something up.
- Other decisions are recorded where they are used: the card or the brief ("User decision, <date>: ..."), the PR
  description, or the architecture doc.
- A change to an existing ADR's decision always gets a new ADR. Existing ADRs stay, and the index lists them all.
- A project with no ADR folder gets no new ADRs; starting one is the user's choice. A project `AGENTS.md` that asks
  for more ADRs wins for that project.
- The rule reaches every project through the `DOCS_RULES` paragraph every role gets, and the project-wiki skill.
  The role rules point at it: the orchestrator, coordinator, and planner check the tests before a brief or card asks
  for an ADR; the stage worker writes one only when the brief asks or the change passes the tests; a reviewer marks
  an ADR that fails them `minor`.

## Consequences

- Fewer ADRs; more decisions live in the architecture doc, cards, and PR descriptions.
- A small decision has no ADR to look up later. Its why is in the PR description or the architecture doc.
- Every role's prompt grows by a few lines.
