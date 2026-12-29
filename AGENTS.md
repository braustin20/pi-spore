# AGENTS.md

pi-spore is a local, single-user agent workbench: a Node server, a React web UI, and a CLI that run Pi coding
agents across Git projects, with first-class Unity support. Read these before changing anything:

- `docs/index.md`: the map of the docs. Start there to find the right doc.
- `docs/vision.md`: requirements, numbered (`R4.2`). Cite them in commits and PR descriptions, never in code
  comments.
- `docs/architecture.md`: layout, module contract, domain model, and how each part works.
- `docs/decisions/`: one file per decision. Do not reverse a decision in code. Propose a new ADR instead.
  Write a new ADR only when a decision is hard to reverse, would surprise a reader who was not there, and is a real
  trade-off. Record other decisions in the card, the brief, the PR description, or `docs/architecture.md` (ADR 0211).
- `docs/open-questions.md`: unsettled points. Do not guess an answer to one; ask.

## Principles

- KISS first. The simplest design that meets the requirement wins. DRY and SOLID serve that, not the other way
  around.
- Comments are brief and rare. Write one only for what the code cannot say: a why, a trap, a constraint that is not
  obvious. Try a clearer name or a simpler shape first. No comment that restates the code, narrates steps, or tells
  its history. Doc comments on exported API only when the name and types do not say enough.
- No references to documents or artifacts in code comments or test names: no ADR or requirement numbers, card ids,
  doc or artifact paths, PR or issue links. Say the reason in plain words; put the link in the commit message or the
  PR description.
- Fail loudly at boundaries. Validate every external input (HTTP, files, config, child process output) with
  TypeBox schemas and reject it with a clear error. Inside the boundary, trust the types.
- No silent fallbacks. If a setting, model, or tool is missing, raise an error that names it.
- Run external programs (`git`, `gh`, `unity`, `pi`) with `execFile` and argv arrays. Never through a shell, unless
  an action is declared with `shell = true`.
- Never read secrets or copied gitignored files into logs, transcripts, or artifacts.
- pi-spore never merges to a base branch on its own, never enables auto-merge, never changes a role's model without
  approval, and never closes a Unity editor without an explicit yes. An agent merges a PR only when the user asks
  for that merge, or when it asks and the user says yes (ADR 0130). pi-spore's own code merges a PR only when the
  user clicks Merge in the PR tab and confirms (ADR 0142), or when the user chose "Open and merge when checks pass"
  on that PR's approval and the PR is ready (ADR 0164), or for one unchanged reviewed task PR under an explicit
  start grant and a matching Project Agent decision (ADR 0263). No grant lets an agent push or merge.

## Delegation (ADR 0120, ADR 0162, ADR 0244, ADR 0250, ADR 0265, ADR 0271)

**Project Agents** follow `pi-extensions/spore-bridge/prompts/project-agent.md` or the override at
`<PI_SPORE_HOME>/project-agent.md`. Prefer Kanban cards, dedicated workspaces and pipelines for substantial
implementation. Investigate directly. Make, test and repair changes directly when appropriate or requested. For
delegated Task PRs, inspect the complete evidence packet—including any reviewer disagreement or local diagnostic
evidence—and exercise engineering judgment within the user's publication ceiling.

**Workspace orchestrators and coordinators** follow the delivery rules below:

- The user-approved card start and scope snapshot authorize implementation. Do not stop for mandatory pre-work plan
  or `taskRuns` confirmations on clear work (only pre-upgrade Task PR grants retain their original plan-confirmation
  terms). Ask the user only when a real product decision, architectural trade-off, visual/UX choice, external side
  effect, or safety boundary cannot be resolved from the task and codebase.
- Normally the pipeline writes feature code: one slice is one `start_pipeline` run (or one `start_lane` in a
  coordinator run), its worker on `spore/auto`. Briefs describe the outcome, constraints, invariants, and suggested
  tests; file lists are guidance, not exhaustive edit permissions. The orchestrator may write failing tests first,
  edit docs, and make small direct adjustments, while keeping independent review and mandatory gates on the final
  commit before opening or updating a PR.
- Every pipeline runs one single pass of independent review and gates—no automatic fix loops, Jev early-stop,
  automatic polish turns, mandatory worker finding-response checklists, or `cut_run` / `cut_lane`.
- A `revise` verdict defers trailing gates and returns Changes requested. A red parallel gate still fails the
  pass. To dispute the review, first use `run_deferred_gates` if requested and wait for mandatory checks.
  After two unsuccessful corrections, inspect the remaining findings and put a new `Correction strategy: ...`
  line in the next brief (except for immutable legacy plans). To correct, use `start_pipeline` with the latest
  `previousRunId` or `revise_lane`. Keep the original pipeline and scope; use `freshWorker` if needed. Leave
  unrelated work unlinked. Escalate, stop
  (`stop_pipeline` for pending workspace changes or `decline_lane`), or proceed under the existing rules with
  a short attributable explanation (for `revise`) or pre-existing/environmental evidence (for a completed nonzero
  local-only diagnostic). Mandatory checks (`check`, `test`, tracked `.pi-spore/config.toml` actions, project or
  built-in gates, coordinator `run.gates`, and protected GitHub checks) cannot be waived.
- One independent review of the entire accumulated diff and passing mandatory gates suffice for the same clean
  head, base and scope, regardless of pass count or PR text edits. Never repeat them just for PR preparation.
  Missing or partial evidence, scope or commit change, base move or dirty work requires fresh review and checks on the
  final commit before resubmission. Keep publication, model, and Unity approvals separate.
- `scout` and `researcher` remain read-only helpers for exceptionally large investigations; investigate directly by
  default. One pipeline run per workspace at a time; wait for its end message.

## Module rules

- Every feature beyond the core lives in `modules/<id>/`, an npm package `@pi-spore/mod-<id>` with `src/server.ts`
  (the ServerModule) and `src/web.tsx` (the WebModule). The web entry must not import Node modules.
- A module reaches another module only through `host.use(key)` with an interface key the other module exports, and
  only if that module is in its `requires`. No imports of another module's internals.
- A module owns its tables and migrations. It never queries another module's tables.
- Register new modules in `packages/server/src/modules.ts` and `packages/web/src/modules.ts`. Keep the lists plain.
- Shared types and API schemas go in `packages/shared`. The module contract goes in `packages/module-api`.
- Module tests use `createTestServer` from `@pi-spore/server-core/testing`: real modules, a temp home, an in-memory
  store, a deterministic clock and ids. Real `git` in temp folders is fine.
- Read request bodies with `parseJsonBody`, so broken JSON answers 400. Throw `ApiError` for expected failures.

## Tooling

- Node 26 (`.nvmrc`). Run `nvm use` first.
- Install: `npm ci`
- Check: `npm run check` (Biome, then `tsc -b`). Must pass before every commit.
- Test: `npm test` (Vitest). Must pass before every commit.
- Format and safe lint fixes: `npm run format`
- Build everything: `npm run build`. Start the server: `npm start` (port 7420, or `PI_SPORE_PORT`).
- CLI after a build: `node packages/cli/dist/main.js health`
- Add a dependency only when code uses it, at an exact version. Check the current version with `npm view` first.
  Do not rely on memory for library APIs; read the installed package's docs or types.

### Look at the UI (ADR 0172)

happy-dom does not lay out the page. To check layout or visual work by eye, take a screenshot in real Chromium:

1. Start the workspace's server: `run_action { name: "dev", background: true }`. Wait until its log prints
   `pi-spore dev server: <url>`.
2. Run `node scripts/screenshot.mjs /settings --width 1440 --out /tmp/settings.png`. Options: `--height <px>`,
   `--theme <id>` (ids in `packages/ui/src/themes.ts`). It prints the PNG path and whether the page scrolls sideways,
   with each element that does.
3. Read the PNG.
4. Stop the server with `stop_action`.

The script is not a test. It is not part of `npm test` or the pipeline gates.

### Check desktop workspace scrolling (ADR 0224)

The only Playwright test runs separately from `npm test`, CI and the gates. It needs the installed dependencies
and matching Chromium. It uses synthetic data and no server. Rebuild before each run:

```sh
PI_SPORE_HOME=/dev/null npm run build -w @pi-spore/web
node scripts/check-workspace-viewport.mjs
```

## Testing rules

- Tests are deterministic: no network, no real models, no real clock, no sleeps. Use fakes:
  - a fake agent process in place of `pi --mode rpc`;
  - a fake `unity` CLI and a fake `gh`;
  - an injected clock;
  - an in-memory or temp-file SQLite store.
  Real `git` in a temp directory is allowed.
- Few, targeted tests: the golden path, and each failure that would do real harm (data loss, security, money) or
  that a bug showed. Usually 1 to 4 per slice; more needs a reason.
- Do not test framework or library behavior, trivial getters and wiring, log text, UI copy that is not the feature,
  or every input combination. Prefer one test of a whole flow over many tiny ones. Reuse existing fixtures.
- Test code should rarely outgrow the code it tests. When it does, the report says why.
- Test behavior through public interfaces, not private helpers.
- For a bug fix, use an existing test that reproduces the observed bug. If none does, add one. Save proof for each
  regression test: failure for that bug before the fix or with the fix deliberately reverted, then the same test
  passing with the fix in place. Restore any reverted fix. Report each regression test, existing or new, with
  `regression: true` and the workspace artifact path as `proof`. Other tests need no proof (ADR 0241).

## Commit rules

- Branch: `main` is the default. Work on feature branches.
- Small commits, one logical change each. Message: imperative subject under 72 characters, then a body that says
  why and cites requirements or ADRs (`R10.6`, `ADR 0011`).
- `npm run check` and `npm test` pass before each commit.
- Never commit secrets, `.env` files, `config.local.toml`, build output, or generated files.
- Do not push or open PRs unless authorized. Normally a card's chat requests `open_pr` and waits for user
  approval on Home (ADR 0163).

## Writing style

- Plain, direct English in docs, comments, and UI text. Short sentences. No filler or mannered prose.
- Docs describe what is true now. Update them in the same change as the code.
