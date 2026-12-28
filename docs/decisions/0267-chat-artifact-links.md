# 0267. Resolve artifact links in the source chat

- Status: Accepted
- Date: 2026-12-28
- Requirements: R14.1–4
- Builds on: [0070](0070-artifacts-per-workspace-and-project.md), [0200](0200-questions-link-to-artifacts.md),
  [0251](0251-phone-current-work.md) and [0262](0262-desktop-current-work.md)

## Context

A chat can outlive its workspace's working copy. The reader can inspect another workspace's stage inside a run.
Neither a checkout path nor the page being viewed reliably identifies the file the author meant.

## Decision

Chat Markdown accepts `[Plan](artifact:project/plans/plan.md)` and
`[Report](artifact:workspace/reports/report.html)`. Use a relative artifact path with `/` separators. Write spaces
as `%20`. Use literal path syntax, not escaped separators, queries, fragments or owner IDs. This is a chat
reference, not a URL to navigate to or an image source.

Bind the scope to the chat's workspace or that workspace's project. Never take an owner from the message or
substitute the surrounding workspace. Without that context the reference is inert. Show the filename and scope
rather than trusting the label. Open the current file over chat through the existing authenticated file route.
Only **Download original** saves the original bytes. No new agent tools, grants or transcript fields.

## Consequences

The syntax survives in plain transcripts and needs no attachment store. Moving a link to a different conversation
can change what it names. Replacing or deleting a file changes what readers see; the link is not evidence of a
specific revision. Questions keep their checked, owner-bound attachments. Sharing across workspaces still requires
a project file, for example by promotion.
