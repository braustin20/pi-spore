# Lean cleanup audit: tests and comments

- Date: 2026-12-11, on `main` at `458893e`.
- Card: Lean cleanup 1 (`01M94DCK4GYEBFHQK745NSMW19`). It follows ADR 0207. This doc only measures and proposes.
  Card 2 makes the cuts the user approves.
- Every cut has an id, such as `BR-3`. The user may drop or keep any id or any batch.

## User decision, 2026-12-11

- Section 5: every test cut is approved.
- D1: D1-a, one table of key phrases, is approved.
- Section 6: 6.1 to 6.3 are approved, including CM-1 to CM-13.
- Speed: S1, the split of the three slowest test files, is approved. S2 and S3 are not.
- Card 2 runs the batches of section 8, each through the `light` pipeline. T4, T5, C1, and C6 cover more than
  three small units each. Before a test is deleted, `git log -S` shows that no fix commit added it. Agent-facing
  rule and prompt strings, and everything under `docs/`, keep their references.

## 1. Method

- **Lines** are non-blank lines of `.ts`, `.tsx`, `.mjs`, `.js` files tracked by Git, without `dist/`. CSS, TOML, and
  Markdown are not counted. `spikes/q1-rpc/` and `vitest.config.ts` are left out: spike code is not part of this card.
- **Test lines** are files named `*.test.ts` or `*.test.tsx`, files under `test-fixtures/`, and the test helpers
  `testing.ts`, `test-helpers.ts`, `test-fakes.ts`, and `fake-*.ts`. Every other file is production.
- **Comment lines** are lines that start with `//`, `/*`, or `*`, lines inside a block comment, and lines with a
  trailing ` // ` comment.
- **Reference comment lines** are comment lines that name an ADR (`ADR 0143`), a requirement (`R4.2`, `R15`), a card
  (`card Hermes 3.3`, `card 4`, a card id), a spike or open question (`spike Q5`, `Q51`), a doc path, or a PR or issue.
- **Test names with references** are `it`, `test`, and `describe` titles that hold one of those references.
- **Time** comes from one run of `npx vitest run --reporter=json` on this machine (32 cores). The test time of a unit
  is the sum of its tests' durations. The share is that sum over the sum of all tests.
- Candidate tests were found from every test title (with its length and time), then read in the source. Each delete
  was checked with `git log -S'<title>'`: a test that a fix commit added stays (see 4).

## 2. Measurements

Totals: 60,257 production lines and 60,542 test lines (1.00 to 1). 2,739 tests in 177 files, all passing. 5,487
production comment lines and 1,790 test comment lines. 951 reference comment lines (818 production, 133 test) and 99
test names with references.

| Unit | Prod lines | Test lines | Test/prod | Tests | Test time (s) | Share | Comment lines prod / test | Ref comment lines prod / test | Test names with refs |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `modules/agents` | 6540 | 7104 | 1.09 | 290 | 14.8 | 7.9% | 813 / 270 | 132 / 9 | 13 |
| `modules/bridge` | 640 | 9939 | 15.53 | 371 | 71.8 | 38.3% | 65 / 267 | 17 / 39 | 37 |
| `modules/hermes` | 4746 | 5188 | 1.09 | 205 | 12.4 | 6.6% | 397 / 203 | 53 / 10 | 0 |
| `modules/usage` | 3981 | 4442 | 1.12 | 104 | 3.8 | 2.0% | 233 / 159 | 21 / 1 | 7 |
| `modules/pipelines` | 4461 | 1287 | 0.29 | 69 | 0.6 | 0.3% | 457 / 20 | 77 / 2 | 3 |
| `modules/providers` | 2095 | 3198 | 1.53 | 120 | 12.0 | 6.4% | 284 / 192 | 34 / 13 | 0 |
| `packages/shared` | 4244 | 546 | 0.13 | 68 | 0.1 | 0.1% | 741 / 2 | 128 / 0 | 3 |
| `modules/workspaces` | 2261 | 2448 | 1.08 | 109 | 4.8 | 2.5% | 173 / 52 | 15 / 7 | 1 |
| `pi-extensions/spore-bridge` | 2657 | 1968 | 0.74 | 184 | 0.4 | 0.2% | 180 / 41 | 37 / 14 | 3 |
| `modules/attention` | 2120 | 2484 | 1.17 | 100 | 4.0 | 2.2% | 185 / 99 | 34 / 8 | 2 |
| `pi-extensions/router` | 2236 | 2126 | 0.95 | 161 | 0.3 | 0.2% | 230 / 24 | 54 / 1 | 9 |
| `packages/cli` | 1921 | 2377 | 1.24 | 121 | 0.2 | 0.1% | 64 / 22 | 4 / 3 | 0 |
| `modules/kanban` | 2374 | 1781 | 0.75 | 61 | 3.4 | 1.8% | 125 / 30 | 28 / 1 | 3 |
| `modules/github-pr` | 1947 | 2158 | 1.11 | 77 | 21.5 | 11.5% | 114 / 73 | 20 / 4 | 3 |
| `packages/server-core` | 1662 | 2105 | 1.27 | 110 | 0.5 | 0.3% | 99 / 35 | 8 / 1 | 4 |
| `modules/projects` | 2212 | 1500 | 0.68 | 81 | 1.0 | 0.5% | 152 / 28 | 20 / 4 | 0 |
| `modules/agent-graph` | 1445 | 1817 | 1.26 | 78 | 6.7 | 3.6% | 140 / 71 | 18 / 3 | 4 |
| `modules/changes` | 1703 | 1263 | 0.74 | 56 | 4.3 | 2.3% | 70 / 24 | 11 / 0 | 0 |
| `packages/ui` | 1932 | 974 | 0.50 | 88 | 0.8 | 0.5% | 138 / 20 | 3 / 2 | 2 |
| `modules/runs` | 2219 | 509 | 0.23 | 17 | 0.5 | 0.2% | 199 / 9 | 42 / 0 | 0 |
| `modules/unity` | 1071 | 1168 | 1.09 | 52 | 9.8 | 5.3% | 105 / 55 | 17 / 7 | 2 |
| `modules/actions` | 1091 | 928 | 0.85 | 37 | 2.3 | 1.2% | 74 / 26 | 5 / 0 | 0 |
| `modules/terminals` | 1018 | 627 | 0.62 | 24 | 6.1 | 3.3% | 83 / 28 | 4 / 0 | 2 |
| `modules/artifacts` | 811 | 751 | 0.93 | 34 | 1.3 | 0.7% | 40 / 6 | 9 / 0 | 0 |
| `packages/web` | 684 | 873 | 1.28 | 59 | 0.2 | 0.1% | 60 / 21 | 8 / 3 | 1 |
| `modules/vcs-git` | 682 | 570 | 0.84 | 25 | 2.4 | 1.3% | 45 / 10 | 3 / 1 | 0 |
| `packages/module-api` | 670 | 238 | 0.36 | 32 | 0.0 | 0.0% | 169 / 0 | 9 / 0 | 0 |
| `scripts` | 314 | 60 | 0.19 | 3 | 0.0 | 0.0% | 30 / 0 | 3 / 0 | 0 |
| `packages/server` | 162 | 73 | 0.45 | 1 | 1.3 | 0.7% | 3 / 3 | 1 / 0 | 0 |
| `modules/vcs-folder` | 66 | 40 | 0.61 | 2 | 0.0 | 0.0% | 2 / 0 | 0 / 0 | 0 |

`modules/bridge` has 15 test lines per production line because its three big files test the pipelines and runs
modules end to end through the agent routes. Counted together, pipelines, runs, and bridge have 7,320 production lines
and 11,735 test lines (1.6 to 1).

### References by kind

| Kind | Comment lines |
|---|---:|
| ADR number | 710 |
| Requirement (`R4.2`, `R15`) | 211 |
| Card (`card Hermes 1.5`, `card 4`, card id) | 90 |
| Spike or open question (`spike Q5`, `Q51`) | 28 |
| Doc or spike path, architecture section | 11 |
| PR or issue | 2 |

A line can hold more than one kind. Most references are a tail in parentheses on a comment that already says its
reason (`/** One agent with what Home shows about it (R15). */`). Then only the tail goes. Fewer are the whole point
of the comment (`// ADR 0177: no copy, so no trait afterCopy either: ...`); then the reference goes and the reason
stays.

The files with the most reference comment lines: `modules/pipelines/src/server.ts` 58, `modules/agents/src/manager.ts`
38, `modules/runs/src/server.ts` 31, `modules/agents/src/server.ts` 30, `modules/bridge/src/pipelines.test.ts` 22,
`modules/kanban/src/server.ts` 18, `modules/attention/src/server.ts` 17, `modules/agents/src/launch.ts` 16.

## 3. Run time

- One `vitest run` takes **36.2 s** wall time. The tests add up to 187 s, spread over 32 cores.
- **One file sets the wall time.** A Vitest file runs its tests one after another in one worker.
  `modules/bridge/src/pipelines.test.ts` alone takes 33.8 s, so the suite cannot end sooner. The next files are
  `modules/bridge/src/runs.test.ts` (29.1 s) and `modules/github-pr/src/github-pr.test.ts` (20.8 s). Every other file
  takes under 12 s.
- So deleting tests saves little wall time unless the tests are in those three files. Splitting the three files
  into files of under about 10 s each would take the run from about 36 s to about 12 s, with no test removed. That is
  batch `S1` in 8. It is not a cut, so it is offered on its own.
- A bridge test costs 100 to 750 ms. Each one starts a test server, a Git repo, and fake Pi processes.
- The github-pr watch tests sleep for real (`setTimeout(…, 50)`), and the terminals test of `SIGKILL` waits the real
  5 s grace period. Both are speed fixes that need small code changes, not cuts (`S2`, `S3` in 8).

### The 20 slowest tests

| ms | File | Test |
|---:|---|---|
| 5061 | `modules/terminals/src/terminals.test.ts` | closes a shell that ignores SIGHUP with SIGKILL |
| 2250 | `modules/bridge/src/bridge.test.ts` | questions of older worker chats: an answer still pending when its chat became inactive waits until the chat is active again |
| 2122 | `modules/bridge/src/bridge.test.ts` | deliveries survive a restart: a delivery that failed is sent when the server starts again |
| 1767 | `modules/github-pr/src/github-pr.test.ts` | watch stops after 3 tries in a row and waits for the user, who can resume |
| 1329 | `modules/agents/src/agents.test.ts` | fails a start that does not answer in time instead of hanging |
| 1284 | `packages/server/src/settings-help.test.ts` | gives every setting, field, tier, and thinking level a title and a description |
| 1215 | `modules/agents/src/agents.test.ts` | model list without a chat: names the cause when Pi does not answer, and stops the process |
| 1081 | `modules/github-pr/src/github-pr.test.ts` | watch starts a new run of tries after a head where every check passed |
| 1038 | `modules/providers/src/probe.test.ts` | fails the first check and stops when the server never answers |
| 942 | `modules/github-pr/src/github-pr.test.ts` | watch backs off while nothing changes, and sends a failed check with its log tail to the worker |
| 816 | `modules/github-pr/src/github-pr.test.ts` | watch sends new review comments from bots once, and not those of people |
| 759 | `modules/bridge/src/pipelines.test.ts` | a review stage asks the reviewer to check each proof, and names the brief, the diff, and the tests |
| 757 | `modules/agent-graph/src/agent-graph.test.ts` | marks a lane's group as merging with the merge step while its gate runs, and clears it when the merge ends |
| 731 | `modules/bridge/src/runs.test.ts` | revising a lane makes one last fix after a REVISE, with no second reviewer and no approval |
| 716 | `modules/bridge/src/runs.test.ts` | revising a lane fails the lane on a red gate and tells the coordinator |
| 650 | `modules/github-pr/src/github-pr.test.ts` | merge when checks pass sends conflicts once for each head, even while checks run, and gives up after 3 tries |
| 628 | `modules/bridge/src/runs.test.ts` | the run PR pushes a lane merged into a finished run to its open PR, and does not ask for open_run_pr |
| 624 | `modules/bridge/src/runs.test.ts` | the run PR keeps the lane merged and tells the coordinator when the push to the open PR fails |
| 619 | `modules/bridge/src/pipelines.test.ts` | a revise run gives a failed task of a reuse stage to a fresh worker with a handoff note |
| 618 | `modules/bridge/src/pipelines.test.ts` | a revise run makes one last fix after a REVISE, then runs the gates, with no second review or approval |

All 20 are protected (4): timeouts, restarts, deliveries, merges, and the PR watch. None is a cut. Their cost is setup
and real waits, which `S1` to `S3` address.

## 4. Protected: never cut

These stay, even where a cut below touches the same file. A merge into a table keeps every protected case as a row.

- **Regression tests for a bug fix.** Before card 2 deletes a test, it runs `git log -S'<test title>'` on the test
  file. A test that a fix commit added stays (in this repo fix commits often start with Keep, Stop, Refuse, or Fix,
  so read the commit, not only the verb). Found this way and kept, for example: `takes bugFix false as a run that is
  not a bug fix…` (pipelines.test.ts), `names the setting when its value is not a boolean` and `…has no such entry`
  (details-archive-on-merge.test.tsx), `hides the tooltip while the menu is open` and its baseline `shows the tooltip
  on hover` (menu.test.tsx), `describes an agent named like an Object property…`, `keeps a quoted description that
  starts with a block indicator` (agents.test.ts), `skips a delta the snapshot already holds…` (chat-page.test.tsx),
  `is false for a prompt Pi accepted but has not started` (agents.test.ts), and the two `exec` tests
  (`resolves with a numeric exit code`, `rejects when the program does not exist`).
- **Security boundaries and invariants:**
  - loopback, Host, and Origin guards: `packages/server-core/src/app.test.ts`, `events.test.ts`;
    `modules/terminals/src/terminals.test.ts` (`opens only for the user's token, from loopback pages`);
    `modules/artifacts/src/artifacts.test.ts` (`not_local`, symlinks, bad paths);
  - user token against agent tokens: every test that says `agent token`, `only the user's token`, `403`, or
    `not_coordinator`, such as `takes only the user's token, so an agent cannot press Merge` (github-pr) and
    `lets no agent accept a request` (hermes inbound);
  - read-only side chats and planner chats: every `refuse(s) a read-only side chat` test in bridge, and the
    tool-set tests in `pi-extensions/spore-bridge/src/index.test.ts` that check which tools a chat kind gets;
  - lanes as no side channel: `refuses ask_hermes in a lane chat` and `refuses propose_provider in a lane chat`;
  - secrets never in logs or answers: every `keeps the key out…`, `never puts the key…`, `does not show the 401
    answer's body` test; `modules/hermes/src/key.test.ts`; `packages/shared/src/provider-manifest.test.ts`;
    `modules/providers/src/probe.test.ts` key tests (Bearer only to model paths, no redirect);
  - Hermes key and MCP token handling: `modules/hermes/src/key.test.ts`, `mcp/listener.test.ts`, `mcp/address.test.ts`;
  - approvals never answered for the user: every `files … approval … and starts/writes nothing` test, and the Unity
    tests that close an editor only after the user's yes;
  - merges only on the user's word: the `merge` and `merge when checks pass` blocks of `github-pr.test.ts`, including
    the nine `refuses …, says why, and shows the reason on the button` rows, and `merge-button.test.tsx`;
  - removal only inside the worktrees folder: both `remove-guard.test.ts` files and
    `packages/module-api/src/remove-inside.test.ts`, `read-inside.test.ts`;
  - the server-kill guard: `pi-extensions/spore-bridge/src/guard.test.ts`;
  - the service worker has no `fetch` listener, so it never caches the page that holds the token:
    `packages/web/src/sw.test.ts` (`listens only to push and notificationclick`);
  - `__proto__` and prototype keys: every test that names `__proto__` or an Object property name.
- **Durability:** every test of a restart, a retry, a replayed receipt or idempotency key, a job resume, a delivery,
  a crash, a race (`…when Pause lands while…`, `…while the poll reads the PR`), and `packages/server-core/src/jobs.test.ts`
  as a whole.
- **Data safety:** tests that a file is left byte for byte when a write is refused (`…and leaves the file as it
  was`, `…does not write`), rollbacks in `modules/providers`, and retention tests that keep data inside a limit when
  the module computes that limit itself (attention, workspaces).
- **The golden path of every module:** the first flow test of each test file, such as `files a question from the
  agent, shows it on Home, and delivers the answer as a new message` (bridge) and `pushes the branch, opens the PR,
  watches it, and moves the card to Review` (github-pr).
- **The reason inside a comment.** Only the document reference goes.
- **Docs under `docs/`** are not comments. Their references stay.
- **Agent-facing text in code** (the rules in `pi-extensions/spore-bridge/src/rules.ts`, prompts built in
  `modules/pipelines`) is product text, not a comment. Its references stay unless a decision changes the text.

## 5. Test cuts per module

Kinds: **delete**, **merge** (two or more tests become one test or one `it.each` table; every case stays), **trim**
(fewer rows in a table). "Lines" is the estimated net change of test lines. Line numbers are on `458893e`.

The suite is mostly behavior tests through public routes. Few tests check a library or a getter. The bloat is in
near-duplicate flows and in long setup, so most cuts are merges.

### modules/bridge

| Id | File:line | Test | Kind | Reason | Lines |
|---|---|---|---|---|---:|
| BR-1 | `pipelines.test.ts:444`, `:463` | carries an optional slice name…, refuses a name of 0 or 81 characters; leaves the name out of a run started without one | merge | Keep one test that the name is carried. The 0 and 81 character refusals are the TypeBox schema, and an absent optional field is trivial. | −20 |
| BR-2 | `pipelines.test.ts:356`, `:375` | names both ways to prove … in a bug-fix run's task prompt; asks for no proof in the task prompt … not a bug fix | merge | Same flow, one flag changed. One `it.each` over bug fix and not. | −12 |
| BR-3 | `pipelines.test.ts` (`…in a bug-fix run's fix prompt`), `:995` | the same pair for the fix prompt | merge | As BR-2. | −14 |
| BR-4 | `pipelines.test.ts:852` and the next three reviewer-prompt tests (`asks the reviewer to check the brief's tests, and no longer says…`, `names the run's kind in the reviewer prompt…`, `gives the round 1 reviewer the worker's task report`) | review-prompt content | merge | Four runs check sentences of one prompt. One run with the round-1 prompt checks the same. Drop the `no longer says` check: it guards old wording, which is history. | −60, about −1.3 s on the critical file |
| BR-5 | `pipelines.test.ts` (`starts a reviewer on the worker's own cloud model`, `…on another model of the worker's cloud tier`, `accepts a reviewer that really ran on the worker's cloud tier`), `:1327` | reviewer tier rule | merge | One table of worker tier against reviewer model, with the expected start or refusal. | −30 |
| BR-6 | `pipelines.test.ts:2703`, `:2718`, `:2733` | keeps the default when its plan has room; …has no usage file; keeps a stage model on a full plan | merge | Same flow, one input changed. One table. | −25 |
| BR-7 | `pipelines.test.ts` (`fails a bug-fix run for a regression test's missing proof`, `…empty proof`) | missing and empty proof | merge | One table. Both rows stay. | −12 |
| BR-8 | `pipelines.test.ts:3056`, `:3073` | fails a bug-fix run that lists no regression test; …whose worker lists no tests at all | merge | One table. Both rows stay. | −12 |
| BR-9 | `pipelines.test.ts:3270`, `:3292` | ends the run failed with a message that has no color codes…; strips color codes from the action error… | merge | One gate failure can check both. | −14 |
| BR-10 | `bridge.test.ts:314` | lists a question without a recommended key when the agent gave none | delete | An absent optional field. The test at `:296` already lists the key when it is set. | −16 |
| BR-11 | `bridge.test.ts:410` | lists a question with no artifacts key when the agent linked none | delete | As BR-10, next to `:330`. | −21 |
| BR-12 | `bridge.test.ts:605`, `:642`, `:655` | rejects a single answer to a question with several steps; rejects steps together with the old question field; rejects a bad question with a clear 400 | merge | Three 400s of the same route. One table of bad bodies. | −20 |
| BR-13 | `runs.test.ts:2999`, `:3013`, `:3027`, `:3040` | the bug-fix flag of a lane: bug card, bugFix false on a bug card, bugFix true with no card, no label or no card | merge | Four flows with one input changed, 155 lines. One table of card label and `bugFix` against the lane's and the run's flag. Every row stays. | −90 |
| BR-14 | `runs.test.ts:1065`, `:1113` | runs no setup when the merge changes no dependency file; …when the project has no setup action | merge | One table. | −14 |

Bridge total: about −360 lines, 7 tests fewer, about −1.5 s on `pipelines.test.ts`.

### modules/agents

| Id | File:line | Test | Kind | Reason | Lines |
|---|---|---|---|---|---:|
| AG-1 | `agents.test.ts:1232`, `:1257`, `:1268` (`it.each`) | 409 for a pi-subagents settings file of a bad shape | merge, trim | Fold the two single tests into the table, then keep three rows (null file, `subagents` a string, `agentOverrides` a list). Each row still checks that the file is not written. | −40, 3 tests |
| AG-2 | `agents.test.ts:1178`, `:1190`, `:1288` | 404 for an unknown role; 400 for a body that is neither; 400 for a body with both | merge | One table of bad requests. | −15 |
| AG-3 | `agents.test.ts:3007` and `:3170` | `throws a 404 for an unknown agent`, twice (turnError and endedRun) | delete one | The same lookup. | −10, 1 test |
| AG-4 | `agents.test.ts:3176` | renames an agent | delete | A one-line interface call. `:1808` renames a chat through the route, and the bridge tests `titles the stage chats with the slice name` and `renames the reused worker…` use this call end to end. | −7, 1 test |
| AG-5 | `agents.test.ts:3183` | exposes the role defaults | delete | A getter. The role-model tests and every bridge test that starts a stage on its role's model read the same defaults. | −24, 1 test |
| AG-6 | `agents.test.ts:2224`, `:2234` | router status: drops the text when the run settles; …when the process exits | merge | One table. | −10 |
| AG-7 | `bash-summary.test.ts` | three tests of one small function | merge | One table. | −8 |
| AG-8 | `drafts.test.ts:25`, `:39` | gives an empty string when nothing is saved; ignores a stored value that is not a string | delete | Trivial defaults of a localStorage helper. | −10, 2 tests |
| AG-9 | `page-state.test.ts:152`, `:233` | says nothing while idle; is undefined before the first answer | delete | Trivial defaults. | −8, 2 tests |
| AG-10 | `working-indicator.test.tsx:43`, `:50` | minutes past a minute; seconds under a minute | merge | One table of elapsed times. | −5 |
| AG-11 | `settings.test.ts` | two refusals of bad `agents` values | merge | One table. | −8 |
| AG-12 | `launch.test.ts:188` | returns nothing when there is no settings file or no override | delete | Trivial absent case. `:161` covers the read. | −6, 1 test |

Agents total: about −150 lines, 11 tests fewer.

### modules/agent-graph

| Id | File:line | Test | Kind | Reason | Lines |
|---|---|---|---|---|---:|
| GR-1 | `agent-graph.test.ts:644` | answers 400 for a saved place body that is not JSON | delete | `parseJsonBody` behavior, tested once in server-core. | −18, 1 test |
| GR-2 | `agent-graph.test.ts:662` and the two `answers 400, naming the id…` tests | 400 for a bad saved place | merge | One table of bad bodies and ids. | −25 |
| GR-3 | `canvas.test.tsx:598` | the color legend names the wait | delete | UI copy of a legend line. | −8, 1 test |
| GR-4 | `canvas.test.tsx:606`, `:614`, `:625` | the legend is hidden by default; shows and hides with the button; remembers the choice | merge | One toggle flow covers all three. | −15 |
| GR-5 | `canvas.test.tsx:887`, `:898`, `:907` | pops a helper that ends / fails / leaves the list | merge | One table. | −15 |

Agent-graph total: about −80 lines, 2 tests fewer.

### modules/attention

| Id | File:line | Test | Kind | Reason | Lines |
|---|---|---|---|---|---:|
| AT-1 | `push.test.ts:302`, `:313`, `:325` | refuses an endpoint that is not https / not a whole URL / a URL parser rejects | merge | One table of bad endpoints. | −20 |
| AT-2 | `phone-push.test.tsx:147`, `:153`, `:159` | renders nothing in Safari / on a desktop / without a service worker | merge | One table. | −10 |
| AT-3 | `phone-push.test.tsx:205`, `:226`, `:237` | shows an error text when … (three causes) | merge | One table. | −15 |
| AT-4 | `web.test.tsx:238` | looks the same for every choice when none is recommended | delete | Absent case of `:229`. | −6, 1 test |
| AT-5 | `inbox-store.test.ts:143` | returns nothing before the first inbox | delete | `:179` checks the same empty start. | −6, 1 test |

Attention total: about −55 lines, 2 tests fewer.

### modules/hermes

Most hermes tests are protected (keys, tokens, approvals, restarts).

| Id | File:line | Test | Kind | Reason | Lines |
|---|---|---|---|---|---:|
| HE-1 | `inbound.test.ts:764` | `refuses submit_request with %s`, eight rows of bad arguments | trim | Keep the model override, the provider override, and the negative hop count, which are rules. The space in an id and the four length limits are TypeBox limits. | −5, 5 tests |
| HE-2 | `status.test.ts:61`, `:69`, `:77`, `:187`, and `…/v1/models does not list the profile's model` | is incompatible on … (five causes) | merge | One table of causes and the message part it names. | −30 |
| HE-3 | `status.test.ts:106`, `:112`, `:118` | is unreachable on a closed port / a 5xx / no answer in time | merge | One table. | −10 |
| HE-4 | `status.test.ts:179` | is unauthorized on a 403 | merge | Into `:96` as a second status. | −6 |
| HE-5 | `chat-page.test.tsx:329` to `:361` | a stored tool result: five tests | merge | One table of result text against the short line and the opened text. | −20 |

Hermes total: about −70 lines, 5 tests fewer.

### modules/providers

Key handling, byte-exact writes, and rollbacks are protected.

| Id | File:line | Test | Kind | Reason | Lines |
|---|---|---|---|---|---:|
| PR-1 | `probe.test.ts:332`, `:349`, `:360`, `:649`, `:667`, `:677` | fails the stream check when … (six causes) | merge | One table of fake server answers and the failed check. | −35 |
| PR-2 | `probe.test.ts:381`, `:658`, `:686`, `:695`, `…arguments are not JSON` (responses), `:713`, `:723` | fails the tool check when … (seven causes) | merge | One table. `:713` stays a row that checks the tool name is not named. | −40 |

Providers total: about −75 lines.

### modules/kanban

| Id | File:line | Test | Kind | Reason | Lines |
|---|---|---|---|---|---:|
| KA-1 | `model-select.test.tsx:211`, `:226` | sends the picked model, and none for the default; sends no model for the default option | merge | One flow: pick a model and start, then pick Default and start. The first title claims the default case, which only the second test checks. | −8, 1 test |

### modules/github-pr

| Id | File:line | Test | Kind | Reason | Lines |
|---|---|---|---|---|---:|
| GH-1 | `github-pr.test.ts:1487`, `archives with the workspace's archiveOnMerge true…`, `:1508` | archive on merge: setting off; override true; override false | merge | One table of setting and override against archived or active. `:1475` stays as the golden path. | −20 |
| GH-2 | `retention.test.ts:155` | keeps the PR records of an archived workspace inside the limit | delete | The workspaces module picks which workspaces to delete; this module only runs a delete listener. `workspaces/retention.test.ts` tests the limit. | −9, 1 test |

### modules/pipelines

| Id | File:line | Test | Kind | Reason | Lines |
|---|---|---|---|---|---:|
| PI-1 | `files.test.ts:150`, `:156`, `:208` | uses a user or project file named light / revise / default in place of the built-in one | merge | One table. | −12 |
| PI-2 | `files.test.ts:175`, `:181` | refuses `with_previous` on the worker stage / right after it | merge | One table. | −6 |
| PI-3 | `files.test.ts:188`, `:199` | accepts a gate that joins a reviewer…; accepts `with_previous` on a reviewer after a reviewer | merge | One table. | −8 |
| PI-4 | `web.test.tsx:174`, `:181` | the header with and without a slice name | merge | One table. | −6 |
| PI-5 | `web.test.tsx:370`, `:375` | the stage chat note shows nothing when paused / with no open turn | merge | One table. | −5 |
| PI-6 | `timeline.test.tsx:451`, `:458`, `:469` | three paused-run looks | merge | One table. | −10 |

Pipelines total: about −45 lines.

### modules/projects

| Id | File:line | Test | Kind | Reason | Lines |
|---|---|---|---|---|---:|
| PJ-1 | `settings.test.ts:95`, `:99`, `:104`, `:109` | `retention.days` from default, a value, 0, and a file of other sections | merge | One table of file text against value and source. | −12 |
| PJ-2 | `settings.test.ts` (`refuses negative / fractional / a string / a bad retention section / a file that is not an object / broken JSON`) | six rows | trim | Keep a string, a non-object file, and broken JSON. Negative and fractional are the TypeBox schema. | −2, 2 tests |
| PJ-3 | `settings.test.ts` (`refuses a router value of the wrong type / an unknown router key / a bad tier / a router target that routes to itself`) | four rows | trim | The router's own `settings.test.ts` tests each rule. Keep one row that shows this route uses the router's parser. | −3, 3 tests |
| PJ-4 | `settings.test.ts` (`saves a string / an array / null as the tiers value for the router parser to refuse`) | three rows | trim | Keep one row. `:441` checks the refusal. | −2, 2 tests |

Projects total: about −20 lines, 7 tests fewer.

### modules/runs

| Id | File:line | Test | Kind | Reason | Lines |
|---|---|---|---|---|---:|
| RU-1 | `decline.test.tsx:162`, `:176` | closes the confirmation when the lane stops being declinable / the run is cancelled | merge | One table. | −10 |
| RU-2 | `decline.test.tsx:217` | offers no Decline in a cancelled run | merge | A row of the `:201` table. | −6 |
| RU-3 | `merge-step.test.tsx:73`, `:78` | the merge chip with and without a step | merge | One table. | −5 |

### modules/usage

| Id | File:line | Test | Kind | Reason | Lines |
|---|---|---|---|---|---:|
| US-1 | `router-settings.test.ts:69`, `:79`, `:87` (`it.each`) | 422 for a bad settings file | merge, trim | Fold the two single tests into the table and keep three rows (not JSON, a null file, an array router). Each row still checks the file is not changed. | −30, 4 tests |
| US-2 | `retention.test.ts:111`, `:123` | keeps every routing line / outcome row inside the limit | delete | `:106` and `:118` already check that newer rows stay. | −13, 2 tests |
| US-3 | `calibration.test.ts:393` | rungs: joins an outcome to the newest decision of its agent… | merge | The same join as `:208`. Add the rung rows to that test. | −14, 1 test |

### modules/workspaces

| Id | File:line | Test | Kind | Reason | Lines |
|---|---|---|---|---|---:|
| WS-1 | `details-archive-on-merge.test.tsx:115`, `:122` | follows the setting; names the loaded setting when it is off | merge | One table of setting values. | −5 |
| WS-2 | `list.test.ts:179` | ignores a removed event for an unknown id | delete | A no-op on an unknown key. | −6, 1 test |
| WS-3 | `panel-layout.test.ts:58` | matches the old fixed widths, a step wider on large windows | delete | It guards old widths: history. `:5` to `:45` test the rules. | −9, 1 test |

### modules/actions, changes, unity

| Id | File:line | Test | Kind | Reason | Lines |
|---|---|---|---|---|---:|
| AC-1 | `actions/src/panel-switch.test.tsx:135` to `:165` | `is gone when…` four orders of two answers | merge | One table of answer orders. | −20 |
| AC-2 | `actions/src/retention.test.ts:113` | keeps the runs and logs … inside the limit | delete | As GH-2. | −7, 1 test |
| CH-1 | `changes/src/retention.test.ts:120` | keeps the review comments … inside the limit | delete | As GH-2. | −6, 1 test |
| UN-1 | `unity/src/retention.test.ts:112` | keeps the lease … inside the limit | delete | As GH-2. | −6, 1 test |

`modules/artifacts`, `terminals`, `vcs-git`, and `vcs-folder`: no test cuts. Their tests are paths, symlinks, the
loopback guard, the PTY, and Git, all protected.

### packages/cli

| Id | File:line | Test | Kind | Reason | Lines |
|---|---|---|---|---|---:|
| CL-1 | `cli.test.ts:1731`, `:1952` | prints the run with `--json`; prints the body with `--json` | delete | Each prints the server's answer as it came, a one-line branch. `:99` tests the same for health. `:2211` (inbox ids and links) stays: it builds the ids. | −12, 2 tests |
| CL-2 | `cli.test.ts:1395`, `:1958`, `:2111` | usage and exit 2 with no command, an unknown usage subcommand, a bad `--since` | merge | One table of bad argv against exit 2 and nothing sent. `:1401` and `:1865` stay. | −20 |

### packages/server-core

Most tests are protected (Host, token, jobs, receipts).

| Id | File:line | Test | Kind | Reason | Lines |
|---|---|---|---|---|---:|
| SC-1 | `settings.test.ts:59`, `:65`, `:72`, `:80`, `:305` | default, then global, project, local, and workspace override win in turn | merge | One table of layers present against the value and source. | −25 |
| SC-2 | `settings.test.ts:254`, `:260`, `:266` | rejects an unknown section / a wrong type / a section that must be a table | merge | One table. | −10 |
| SC-3 | `app.test.ts:392`, `:401`, `:410` | ApiError, ValidationError, and other errors to status | merge | One table. | −12 |

### packages/shared, ui, web

| Id | File:line | Test | Kind | Reason | Lines |
|---|---|---|---|---|---:|
| SH-1 | `shared/src/chat.test.ts:131`, `:140`, `:151` | the tool argument: one trimmed line, cut at any line break, cut at 80 characters | merge | One table. | −20 |
| SH-2 | `shared/src/slug.test.ts` | four tiny tests | merge | One table. | −8 |
| UI-1 | `ui/src/stored-flag.test.ts` | reads 1 and 0; fallback | delete file | A two-line localStorage helper. The panels that use it test the stored state. | −17, 2 tests |
| UI-2 | `ui/src/panel-width.test.ts:13` | rounds to whole pixels | delete | Trivial. | −4, 1 test |
| UI-3 | `ui/src/phone.test.ts` | seven tiny tests of two functions | merge | Two tables, one per function. | −15 |
| UI-4 | `ui/src/components/spore-logo.test.tsx` | three animation states | merge | One table. The reduced-motion row stays. | −6 |
| WE-2 | `web/src/sw.test.ts:187`, `:197` | opens a window when the page cannot be navigated / when none is open | merge | One table. | −8 |
| WE-3 | `web/src/viewport-inset.test.ts:123`, `:132` | re-runs update on resize / on scroll | merge | One table. | −6 |

### pi-extensions/router

| Id | File:line | Test | Kind | Reason | Lines |
|---|---|---|---|---|---:|
| RO-1 | `decide.test.ts:237` | `uses the default level of <model>`, a table of nine rows | delete | It copies the default ladder table into the test, so every ladder edit needs a test edit. `:229` covers taking the level from the entry. | −12, 9 tests |
| RO-2 | `settings.test.ts:55` | has no Terra anywhere in the defaults | delete | Guards a model that was removed: history. | −4, 1 test |
| RO-3 | `settings.test.ts:59`, `:69` | has the router keys … and the Strata thinking level; ranks Fable as tier top | delete | Constants checked against a copy of themselves. | −15, 2 tests |
| RO-4 | `records.test.ts:39` | answers 0 when the file is missing | delete | Trivial. | −4, 1 test |
| RO-5 | `usage.test.ts:148`, `:154`, `:162` | throws with no windows / names a bad `used_percent` / names an odd window length | merge | One table. | −12 |

### pi-extensions/spore-bridge

| Id | File:line | Test | Kind | Reason | Lines |
|---|---|---|---|---|---:|
| SB-1 | `index.test.ts:1082`, `:1098`, `:1108`, `:1117` | skips Jev for an APPROVE / an APPROVE with minor findings / a worker / a REVISE with no findings | merge | One table. | −30 |
| SB-2 | `index.test.ts:1140`, `:1153`, `:1162` | sends stop false with the error when the classifier fails / the answer is malformed / it is not in the catalog | merge | One table. | −15 |

### Decision D1: tests of rule and prompt text

About 25 tests check that a rule or prompt string holds given sentences. Each wording edit then needs a test edit,
and the tests read like the rules they check. They do not check which chat gets which rules or tools; other tests do
that, and those stay.

- `pi-extensions/spore-bridge/src/index.test.ts`: `:596`, `:606`, `:612`, `:627` (three rows), `:633`, `:640`,
  `:645`, `:746`, `:757`, `:761`, `:776`, `:793`, `:816`, `:842`, `:976`, `:1394`, `:1478`, `:1491`, `:2002`,
  `:2105`. About 250 lines.
- The prompt tests of BR-2, BR-3, and BR-4 in `modules/bridge/src/pipelines.test.ts` are the same kind, but they
  also check that the run kind switches the prompt, so they merge (above) rather than go.

Proposal **D1-a** (recommended): replace the spore-bridge copy tests with one table, one row per rule set, that
checks one key phrase each, and keep the tests where a rule must *not* appear (for example `names open_pr and
push_line in the orchestrator rules, not the coordinator rules`). About −200 lines. **D1-b**: delete them all. **D1-c**:
keep them all.

## 6. Comment cuts

### 6.1 References (the biggest group)

951 comment lines and 99 test names. The rule for card 2:

1. A tail reference in parentheses goes: `/** One agent with what Home shows about it (R15). */` becomes
   `/** One agent with what Home shows about it. */`.
2. A leading reference goes and the reason stays: `// ADR 0177: no copy, so no trait afterCopy either: …` becomes
   `// No copy, so no trait afterCopy either: …`.
3. A reference that is the whole comment goes with the comment. A comment that only says where an idea came from
   (`// The exact pair from the run status now (spike Q3).`) keeps its words and loses the reference.
4. A reference that holds the only reason (`// R2.7: setup after a new copy, teardown before a copy is removed.`)
   keeps the reason in plain words.
5. "Before ADR 0141" in data-compatibility comments becomes what changed: "Lines written before rungs and plans
   existed lack these two."
6. Test names: `describe("role models (ADR 0181)")` becomes `describe("role models")`; a test title loses its
   reference; a comment above a test follows rules 1 to 4.
7. Live-proof notes in test headers (`Passing tests here are not live proof: that is card Hermes 1.5.`) keep their
   point in plain words: "Passing tests here are not live proof against a real Hermes."
8. Agent-facing strings and docs are not touched (see 4).

Reference lines per unit (production + test comment lines, then test names):

| Unit | Comment lines | Test names |
|---|---:|---:|
| `modules/agents` | 141 | 13 |
| `packages/shared` | 128 | 3 |
| `modules/pipelines` | 79 | 3 |
| `modules/hermes` | 63 | 0 |
| `modules/bridge` | 56 | 37 |
| `pi-extensions/router` | 55 | 9 |
| `pi-extensions/spore-bridge` | 51 | 3 |
| `modules/providers` | 47 | 0 |
| `modules/attention` | 42 | 2 |
| `modules/runs` | 42 | 0 |
| `modules/kanban` | 29 | 3 |
| `modules/github-pr` | 24 | 3 |
| `modules/projects` | 24 | 0 |
| `modules/unity` | 24 | 2 |
| `modules/usage` | 22 | 7 |
| `modules/workspaces` | 22 | 1 |
| `modules/agent-graph` | 21 | 4 |
| `modules/changes` | 11 | 0 |
| `packages/web` | 11 | 1 |
| `modules/artifacts` | 9 | 0 |
| `packages/module-api` | 9 | 0 |
| `packages/server-core` | 9 | 4 |
| `packages/cli` | 7 | 0 |
| `packages/ui` | 5 | 2 |
| `modules/actions` | 5 | 0 |
| `modules/terminals` | 4 | 2 |
| `modules/vcs-git` | 4 | 0 |
| `scripts` | 3 | 0 |
| `packages/server` | 1 | 0 |

Card 2 finds the lines with this search, run from the repo root, and reads each hit:

```sh
git grep -n -E '(ADRs? ?[0-9]{2,4}|\bR[0-9]{1,2}(\.[0-9]+)*\b|\bcard [A-Za-z0-9]|\bspike\b|\bQ[0-9]{1,2}\b|docs/|PR #[0-9]+)' -- \
  'modules/*' 'packages/*' 'pi-extensions/*' 'scripts/*' ':!*.md' ':!*.toml'
```

It matches code too (for example a rule string or a type name); only comments and test names change.

### 6.2 Comments that restate the code

Restating and narrating comments are rare in this repo. A search for step narration (`// then`, `// now`, `// first`,
`// create`, …) found 16 lines, and every one gives a reason. Of 158 one-line doc comments of six words or fewer, about
one in six restates its name. These go:

| Id | File:line | Comment | Kind |
|---|---|---|---|
| CM-1 | `modules/actions/src/contract.ts:24` | `Appends to the run's log.` on `log()` | delete |
| CM-2 | `modules/actions/src/runner.ts:257` | `Waits until the run has ended.` on `wait()` | delete |
| CM-3 | `modules/agents/src/contract.ts:92` | `The agent's session file when known.` on `sessionFile?` | delete |
| CM-4 | `modules/agents/src/manager.ts:418` | `The chats of a workspace.` on `chats(workspaceId)` | delete |
| CM-5 | `modules/projects/src/contract.ts:42` | `The scopes this provider can show.` on `scopes` | delete |
| CM-6 | `modules/terminals/src/manager.ts:11` | `The program a terminal runs.` on `ShellCommand` | delete |
| CM-7 | `modules/usage/src/backfill.ts:30` | `Rows added.` on `rows` | delete |
| CM-8 | `packages/shared/src/agent-graph.ts:84` | `The current stage's name.` on `stage` | delete |
| CM-9 | `packages/shared/src/agent-graph.ts:104` | `The workspace's name.` on `name` | delete |
| CM-10 | `packages/shared/src/runs.ts:111` | `The name of the run workspace.` on `name` | delete |
| CM-11 | `modules/bridge/src/testing.ts:5` | `Shared helpers of the bridge module's tests.` on a file named `testing.ts` | delete |
| CM-12 | `modules/agents/src/contract.ts:60` | `Environment variables added to the agent's process.` on `env?` | delete |
| CM-13 | `modules/agents/src/contract.ts:78` | `The session file path, when the agent has one.` on `sessionFile?` | delete |

The rest of the short doc comments give a unit, a format, a default, or an example (`Days since the epoch.`,
`` `<pi-spore home>/providers/applies` ``, `Default: check and test.`). They stay.

### 6.3 History comments

33 comment lines use history words (`no longer`, `before ADR`, `old form`, `before this version`). Nearly all
describe data written by an older version, which the code still reads; that is a real constraint and stays. Only the
ADR reference in them goes (6.1 rule 5). One test comment tells history and goes with its reference:
`pi-extensions/spore-bridge/src/index.test.ts:632` (`…so "you cannot start agents" is no longer true`).

### 6.4 Long comments where a name would do

No clear case was found in the files with the most comments (`modules/agents/src/contract.ts`, 59% comment lines, is
exported API with real doc comments). No renames are proposed.

## 7. Expected savings

| Group | Test lines | Tests | Run time |
|---|---:|---:|---|
| Test cuts in 5 (without D1) | about −1,350 | about −70 | about −3 s summed, about −1.5 s wall (from `pipelines.test.ts`) |
| D1-a | about −200 | about −20 | under 0.1 s |
| Reference comments (6.1) | about −50 net (most lines only get shorter) | 0 | none |
| Restating comments (6.2) | −13 production lines | 0 | none |
| `S1` file split (optional) | 0 | 0 | wall time from 36 s to about 12 s |

Test lines go from 60,542 to about 59,000, and tests from 2,739 to about 2,650. The honest result: the suite has
little dead weight by test count. Its size comes from long end-to-end flows with heavy setup. The big win for speed is
`S1`, not deleting tests.

## 8. Batches for card 2

Test batches and comment batches are kept apart. Each batch is one pipeline run (`light` for mechanical edits).

| Batch | Units | Ids | Changed lines (about) |
|---|---|---|---:|
| T1 | `modules/bridge` | BR-1 to BR-14 | 600 |
| T2 | `modules/agents`, `modules/agent-graph`, `modules/attention` | AG-*, GR-*, AT-* | 450 |
| T3 | `modules/hermes`, `modules/providers`, `modules/kanban` | HE-*, PR-*, KA-1 | 400 |
| T4 | `modules/pipelines`, `modules/projects`, `modules/runs`, `modules/usage`, `modules/workspaces`, `modules/github-pr`, `modules/actions`, `modules/changes`, `modules/unity` | PI-*, PJ-*, RU-*, US-*, WS-*, GH-*, AC-*, CH-1, UN-1 | 350 |
| T5 | `packages/*`, `pi-extensions/*` | CL-*, SC-*, SH-*, UI-*, WE-2, WE-3, RO-*, SB-*, and D1 if approved | 450 (650 with D1-a) |
| C1 | `packages/*`, `scripts` | 6.1 for these units, CM-8 to CM-10 | 360 |
| C2 | `modules/agents` | 6.1, CM-3, CM-4, CM-12, CM-13 | 310 |
| C3 | `modules/pipelines`, `modules/runs`, `modules/bridge` | 6.1, CM-11 | 440 |
| C4 | `modules/hermes`, `modules/providers`, `modules/attention` | 6.1 | 310 |
| C5 | `pi-extensions/router`, `pi-extensions/spore-bridge` | 6.1, 6.3 | 240 |
| C6 | the other twelve modules | 6.1, CM-1, CM-2, CM-5 to CM-7 | 520 |

T4, T5, C1, and C6 span more than three units, because the edits per small unit are a few lines each. The size
stays inside one lane.

Speed batches, not cuts (the user approved S1 only):

- **S1**: split `modules/bridge/src/pipelines.test.ts` into three files and `modules/bridge/src/runs.test.ts` into
  three, along their `describe` blocks, with the shared setup in `modules/bridge/src/testing.ts`; split
  `modules/github-pr/src/github-pr.test.ts` into the open, watch, and merge parts. No test changes. Run it after T1.
- **S2**: let the terminals manager take its kill grace period as an option, so the `SIGKILL` test waits 50 ms, not
  5 s (`modules/terminals/src/manager.ts:55`).
- **S3**: replace the real 50 ms sleeps in `modules/github-pr/src/github-pr.test.ts` (`:184`, `:561`, `:585`, `:653`)
  with a wait on the condition or the injected clock.

## 9. Not done here

- No code changed. This card only adds this doc and its line in `docs/index.md`.
- The retention test files (eight files, 1,379 lines for 31 tests) repeat about 100 lines of setup each. A shared
  fixture would cut them, but it is new code, not a cut.
- The four one-test `panel-loaded.test.tsx` files (kanban, pipelines, runs, unity) repeat about 90 lines of render
  setup each. The same note applies.
