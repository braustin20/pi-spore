# 0224. One standalone Chromium test for desktop workspace scrolling

- Status: Accepted; supersedes only the screenshots-only rule in [0172](0172-playwright-for-screenshots-only.md)
- Date: 2026-12-21
- Requirements: R1.1, R5.1, R5.2, R6.5

## Context

In a long desktop chat, a live action announcement could extend the document beyond the viewport. Scrolling
then moved the whole workspace. happy-dom cannot measure this, and the screenshot tool grows the viewport to
fit the content.

## Decision

Allow one standalone Playwright regression test, `scripts/check-workspace-viewport.mjs`. It runs the built web
app in a fixed Chromium viewport with synthetic HTTP and WebSocket responses. It checks that the panes scroll
independently, the document stays put and new output respects the reader’s position.

## Consequences

Run it by hand after a fresh web build with the matching Chromium already installed. The fixture must track
the workspace’s API. The screenshot tool remains look-only. Neither script runs in `npm test`, CI or the
pipeline gates, and neither downloads a browser.
