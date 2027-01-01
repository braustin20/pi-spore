# pi-spore docs

The map of pi-spore's docs. Start here to find a doc. When you add, rename, or remove a doc, an ADR, or a top-level
section, update this map in the same change.

## Overview

- [vision.md](vision.md): the requirements, numbered R1 to R19, and what is out of scope for v1.
- [design.md](design.md): the visual design, [default Ink theme](design.md#default-theme-ink), type, shape, layout, components, and accessibility.
- [native-coding.md](native-coding.md): native CLI setup, workspace edits and host checks, Context7, Unity
  source editing and full worker MCP access, isolated stages, offline npm inputs, checks and review evidence.
- [open-questions.md](open-questions.md): unsettled points, each with where it is used.
- [messaging.md](messaging.md): shared loopback and CLI, remote setup, private transfer, HTTP examples,
  firewall, contract, automatic Project Agent answers, trusted server refresh receipts, Home actions, rollback,
  [local Hermes history](messaging.md#local-hermes-history) and [private provider recovery](messaging.md#provider-recovery).

## Architecture

[architecture.md](architecture.md) describes how pi-spore meets the vision. Its top-level sections:

- [1. Overview](architecture.md#1-overview): a diagram of the browser, the CLI, the server, and the agents.
- [2. Agent runtime](architecture.md#2-agent-runtime): sessions, the Pi RPC adapter, local workbench MCP,
  spore-bridge, chats, helpers, and the agent rules.
- [3. Repo layout](architecture.md#3-repo-layout): the packages and modules of the repo.
- [4. Module contract](architecture.md#4-module-contract): the ServerModule and WebModule types and the host
  interface.
- [5. Domain model](architecture.md#5-domain-model): the entities (project, workspace, agent, run, and more) and
  their key fields.
- [6. Persistence and durability](architecture.md#6-persistence-and-durability): the SQLite store, migrations, and
  durable jobs.
- [7. VCS providers](architecture.md#7-vcs-providers): the `VcsProvider` interface, Git, plain folders, and
  worktrees.
- [8. Pipelines](architecture.md#8-pipelines): declared stages, opt-in Antigravity and Codex workers and reviewers,
  gates, linked passes and review evidence.
- [9. Runs and lanes](architecture.md#9-runs-and-lanes): coordinator runs, lanes in waves, the integration branch,
  and merges.
- [10. Model routing](architecture.md#10-model-routing): stage runtime selection, the `spore/auto` router,
  ladders, the local queue and calibration.
- [11a. Usage module](architecture.md#11a-usage-module): Claude and Codex windows and Google AI Ultra allowance.
- [11b. Home and questions (attention module)](architecture.md#11b-home-and-questions-attention-module): Home
  counts, active work, recent completions, questions, workspace inquiries, Project Agent threads, approvals and notifications.
- [11c. Terminals](architecture.md#11c-terminals): PTY terminals in workspace folders.
- [11d. Changes](architecture.md#11d-changes): the Changes tab and how it reads a workspace's changes.
- [11e. Pull requests](architecture.md#11e-pull-requests): the `github-pr` module, the PR tab, the PR watch, and
  merges.
- [11f. Artifacts](architecture.md#11f-artifacts): files per workspace and per project, outside Git.
- [11g. Agent graph](architecture.md#11g-agent-graph): the live graph of every working agent.
- [11h. Local Hermes history and providers](architecture.md#11h-local-hermes-history-and-providers): archive
  access and startup checks for both retired workflows.
- [11i. Assistant messaging](architecture.md#11i-assistant-messaging): desktop setup, credentials, project grants,
  durable threads, isolated answers, model discovery, Home actions and separate loopback and Tailscale listeners.
- [11. Unity module](architecture.md#11-unity-module): Unity detection, the Library copy, the editor lease, and
  test gates.
- [12. Kanban](architecture.md#12-kanban): the board, cards, and how cards move with workspaces and runs.
- [13. Settings](architecture.md#13-settings): settings sources, keys, and the Settings page.
- [14. Data layout](architecture.md#14-data-layout): the files under `~/.pi-spore/`, Project Agent memory and retention.
- [15. API, events, CLI](architecture.md#15-api-events-cli): REST routes, WebSocket topics, and CLI commands.
- [16. Open questions](architecture.md#16-open-questions): a pointer to open-questions.md.

## Decisions

[0000-template.md](decisions/0000-template.md) is the template for a new ADR.

- [0001](decisions/0001-full-workbench.md): Full workbench with a browser UI that replaces Orca. Accepted.
- [0002](decisions/0002-agent-runtime-pi-rpc.md): Agents run as `pi --mode rpc` processes, not Pi Durable.
  Superseded by 0270.
- [0003](decisions/0003-modules.md): Features are in-repo modules with a typed contract. Accepted.
- [0004](decisions/0004-state-in-sqlite.md): Workbench state in SQLite with durable jobs. Accepted.
- [0005](decisions/0005-vcs-providers.md): VCS behind a provider interface. Accepted.
- [0006](decisions/0006-declared-pipelines.md): Declared review pipelines in TOML, user and project. Accepted;
  amended by 0274 and 0277 for native pipeline collisions.
- [0007](decisions/0007-coordinator-runs.md): Coordinator runs over lanes in waves. Accepted.
- [0008](decisions/0008-questions-up-the-chain.md): Questions go up the chain as durable deliveries. Accepted;
  amended by 0230 for ordinary orchestrator questions, 0249 for ordinary inquiries, 0250, 0253 and 0254.
- [0009](decisions/0009-model-routing.md): A router virtual model sends bounded tasks to local models. Accepted;
  superseded in part by 0141 and amended by 0256 and 0257.
- [0010](decisions/0010-local-model-queue.md): Local models run one job at a time; others wait. Accepted.
- [0011](decisions/0011-unity-support.md): Unity support as a module: copy, editor lease, batch-mode gates. Amended by 0281.
  Accepted.
- [0012](decisions/0012-kanban.md): Kanban board in the workbench database replaces todos. Accepted.
- [0013](decisions/0013-roles-from-pi-subagents.md): Role defaults come from the pi-subagents setup. Accepted.
- [0014](decisions/0014-lane-model-approval.md): Lane models auto-approve unless the coordinator upgrades.
  Accepted.
- [0015](decisions/0015-review-rounds.md): Fixed review limits plus an early-stop Jev check. Superseded by 0265.
- [0016](decisions/0016-fail-first-proof.md): Fail-first proof is a recorded artifact the reviewer checks.
  Accepted; changed by 0199 and 0206.
- [0017](decisions/0017-integration-branch.md): One integration branch per run. Accepted.
- [0018](decisions/0018-worktree-copy-list.md): Gitignored files reach new worktrees through a declared copy list.
  Accepted.
- [0019](decisions/0019-v1-scope.md): v1 scope. Accepted.
- [0020](decisions/0020-name-and-layout.md): Name and data layout. Accepted; display name superseded by 0269.
- [0021](decisions/0021-tooling.md): Tooling: Node 26 via .nvmrc and npm scripts, no mise. Accepted.
- [0022](decisions/0022-usage-tracking.md): Track subscription usage and use it in routing. Accepted; Codex
  polling in 0153.
- [0023](decisions/0023-model-tiers.md): Models are ranked by an editable tier list. Accepted; superseded in part
  by 0141, 0152 and 0257.
- [0024](decisions/0024-routing-thresholds.md): Starting router thresholds and spill to Codex. Accepted;
  superseded in part by 0141.
- [0025](decisions/0025-agents-without-pi-lens.md): pi-spore agents run without pi-lens and get a `check` tool.
  Accepted.
- [0026](decisions/0026-agent-process-limits.md): Agent process limits. Accepted.
- [0027](decisions/0027-actions.md): Actions: argv commands, setup and teardown hooks, a queue for exclusive runs.
  Accepted.
- [0028](decisions/0028-unity-editor-detection.md): Finding open Unity editors: status, processes, and lock files.
  Accepted.
- [0029](decisions/0029-web-ui-stack.md): Web UI: one shared `@pi-spore/ui` package with Tailwind, Radix, and
  shadcn-style components. Accepted.
- [0030](decisions/0030-chats-per-workspace.md): One writing agent per workspace, fresh chats, and read-only side
  chats. Accepted.
- [0031](decisions/0031-agent-rules-from-spore-bridge.md): spore-bridge replaces the global AGENTS.md in agents
  with pi-spore's rules. Accepted; amended by 0250 for Project Agents.
- [0032](decisions/0032-agent-tokens-and-bridge-routes.md): Agent tokens, bridge routes, and receipts through
  idempotency keys. Accepted.
- [0033](decisions/0033-side-chat-tools-and-closed-questions.md): Side chat tools, and questions of older worker
  chats. Accepted.
- [0034](decisions/0034-pi-subagents-child-runs.md): pi-subagents helpers are child runs of their worker.
  Accepted.
- [0040](decisions/0040-card-moves-on-workspace-state.md): Cards move on workspace state changes; any archive means
  Done. Accepted.
- [0050](decisions/0050-terminals.md): Terminals: in-memory PTYs, one socket per terminal, the user's token only.
  Accepted.
- [0060](decisions/0060-images-in-the-chat.md): Images in the chat: sent with prompts, shown by reference, linked
  files from the workspace. Accepted.
- [0061](decisions/0061-remote-images-load-on-click.md): Remote images in the chat load only on a click. Accepted.
- [0070](decisions/0070-artifacts-per-workspace-and-project.md): Artifacts per workspace and per project, outside
  Git. Accepted; amended by 0249.
- [0090](decisions/0090-changes-and-pull-requests.md): Changes and pull requests: two modules on provider
  capabilities. Accepted.
- [0100](decisions/0100-agent-cards-and-approvals.md): Agents make and start cards; starts by an agent need an
  approval on Home. Accepted; amended by 0250.
- [0110](decisions/0110-closing-chats.md): Closing a chat. Accepted.
- [0120](decisions/0120-orchestrator-chat-and-card-models.md): The workspace chat is an orchestrator; cards choose
  its model; workers are subagents on `spore/auto`. Accepted; superseded in part by 0141, 0162, and 0175; investigation
  guidance superseded by [0216](decisions/0216-direct-investigation-by-default.md); routine plan-review offer amended by
  [0227](decisions/0227-confirm-the-named-action.md); extended by 0189; amended by 0244 and 0265.
- [0121](decisions/0121-retention.md): Delete the data of finished work after a retention time. Accepted.
- [0130](decisions/0130-merge-on-the-users-word.md): An agent merges a PR only on the user's word. Accepted.
- [0140](decisions/0140-pipeline-stage-agents.md): Pipeline stages run on stage agents; Jev answers inside the
  report tool. Accepted; superseded in part by 0152, 0169, 0257 and 0265; changed in part by 0198 and 0244.
  Amended by 0282 for server-side stage classification.
- [0141](decisions/0141-router-ladders.md): The router picks a rung on a ladder of cloud plans. Accepted;
  changed by 0213, 0255, 0256, 0257, 0266 and 0282; eager catalog failure superseded by 0217.
- [0142](decisions/0142-merge-button.md): pi-spore merges a PR only when the user clicks Merge and confirms.
  Accepted; superseded in part by 0164; amended by 0250 and 0263.
- [0143](decisions/0143-phone-over-tailscale-serve.md): A phone reaches pi-spore through `tailscale serve`, checked
  by Tailscale login. Accepted; changed in part by 0202.
- [0144](decisions/0144-routing-calibration.md): Calibrate the router's local choice from recorded outcomes.
  Accepted; changed by 0173, 0213, 0255 and 0256.
- [0150](decisions/0150-run-worktree-and-green-merges.md): The coordinator works in the run's worktree; a merge
  commits only after its gates pass. Accepted; coordinator card tools in 0154; amended by 0265.
- [0151](decisions/0151-run-cancel-handover-and-pr-approval.md): A run can be cancelled, follows the active chat,
  and opens its PR on the user's approval. Accepted; changed by 0157, 0165, 0183 and 0253.
- [0152](decisions/0152-equal-tier-reviews.md): A cloud reviewer may sit on the worker's own tier. Superseded by 0257.
- [0153](decisions/0153-poll-codex-usage.md): Codex usage is polled with the Codex CLI login. Accepted.
- [0154](decisions/0154-coordinator-adds-cards.md): A run's coordinator adds follow-up cards, but never changes or
  starts them. Accepted.
- [0155](decisions/0155-modules-add-home-items.md): Modules add items to Home through sources. Accepted.
- [0156](decisions/0156-unity-test-gates.md): Unity test gates run in batch mode behind the editor lease, and close
  falls back to `--force`. Accepted.
- [0157](decisions/0157-finished-run-follows-the-active-chat.md): A finished run follows the active chat too.
  Accepted; changed by 0165 and 0253.
- [0158](decisions/0158-revise-lane-is-a-fix-pass.md): revise_lane is a short fix pass. Accepted; amended by 0257, 0265 and 0271.
- [0159](decisions/0159-phone-layout.md): A phone layout below 768 px. Accepted; changed in part by 0196.
- [0160](decisions/0160-guard-the-server-from-agents.md): Agents cannot stop the pi-spore server, and get a dev
  server instead. Accepted.
- [0161](decisions/0161-dev-server-for-the-user.md): The dev server keeps its home and has a sample project.
  Accepted.
- [0162](decisions/0162-orchestrator-starts-pipeline-runs.md): The orchestrator sends each slice through the
  workspace's pipeline. Accepted; amended by 0244 for declined PRs, 0250, 0254, 0257, 0265 and 0271.
- [0163](decisions/0163-card-work-ends-with-a-pr-by-approval.md): Card work ends with a PR, opened on the user's
  approval. Accepted; amended by 0244 for resubmission, 0250, 0263 and 0265.
- [0164](decisions/0164-merge-when-checks-pass.md): "Open and merge when checks pass" on the workspace PR approval.
  Accepted; amended by 0250 and 0263.
- [0165](decisions/0165-finished-run-pushes-each-merge.md): A merge into a finished run is pushed to its open PR.
  Accepted; amended by 0263.
- [0166](decisions/0166-settings-overrides-at-creation.md): A workspace or run gets its settings override when it
  is made. Accepted.
- [0167](decisions/0167-browser-permission-is-the-notification-switch.md): The browser permission is the only
  desktop notification switch. Accepted.
- [0168](decisions/0168-subagent-nesting-limit.md): The nesting limit is the pi-subagents depth, set by pi-spore.
  Accepted.
- [0169](decisions/0169-remind-a-stage-agent-once-then-block.md): Remind a stage agent once when it ends a turn
  without a report, then block. Accepted; changed in part by 0198.
- [0170](decisions/0170-settings-edited-from-settings-page.md): Settings are edited from the Settings page.
  Accepted.
- [0171](decisions/0171-built-in-themes-from-open-palettes.md): Built-in themes may use open palettes from other
  projects. Accepted.
- [0172](decisions/0172-playwright-for-screenshots-only.md): Playwright is a dev tool for screenshots only.
  Accepted; superseded in part by 0224.
- [0173](decisions/0173-explore-visual-tasks.md): Explore also sends visual pipeline worker tasks local.
  Superseded by 0255.
- [0174](decisions/0174-project-planner-chat.md): Each project has a planner chat that reads and adds cards.
  Accepted; superseded in part by 0175, 0218, 0219 and 0250; amended by 0221, 0223, 0230 and 0249.
- [0175](decisions/0175-planner-model-and-early-picks.md): The planner falls back to the orchestrator model, and a
  pick before the first message is kept. Accepted.
- [0176](decisions/0176-live-agent-graph.md): The workspaces landing page is a live graph of all agents. Accepted;
  extended by 0188 and amended by 0259 for the landing view.
- [0177](decisions/0177-unity-worktree-library-drops-bee.md): A Unity worktree gets a copied Library without
  `Library/Bee`. Accepted.
- [0178](decisions/0178-parallel-reviews-and-early-gates.md): Read-only stages of a pipeline run together in a
  parallel group. Accepted; amended by 0242, 0244, 0257, 0265 and 0275.
- [0179](decisions/0179-stage-agents-ask-the-asking-chat.md): A stage agent asks the chat that started its
  pipeline, and the stage waits for the answer. Accepted; amended by 0253.
- [0180](decisions/0180-lanes-name-their-card.md): A lane names its card, and pi-spore moves the card with the run.
  Accepted.
- [0181](decisions/0181-role-models-in-pi-settings.md): pi-spore sets each role's default model in Pi's settings
  file. Accepted; amended by 0215.
- [0182](decisions/0182-revise-lane-moves-a-lane-to-a-new-model.md): revise_lane can move a lane to a new model.
  Accepted.
- [0183](decisions/0183-decline-a-lane.md): The coordinator or the user declines a lane that will not merge.
  Accepted.
- [0184](decisions/0184-systemd-user-service.md): pi-spore runs as a systemd user service. Accepted; amended by
  0191.
- [0185](decisions/0185-the-phone-document-never-scrolls.md): The phone document never scrolls. Accepted.
- [0186](decisions/0186-changed-file-content.md): One side of a changed file, and images in the Changes tab.
  Accepted.
- [0187](decisions/0187-pause-and-resume-a-pipeline-run.md): Pause and resume a pipeline run. Accepted.
- [0188](decisions/0188-agent-graph-step-outcome.md): An agent graph step says how it ended, or why it waits.
  Accepted.
- [0189](decisions/0189-workspace-chat-starts-with-subagent-active.md): A workspace chat starts with `subagent`
  active. Accepted.
- [0190](decisions/0190-phone-top-rows-hide-only-with-the-keyboard.md): Phone top rows hide only while the keyboard
  is open. Accepted.
- [0191](decisions/0191-service-starts-with-the-graphical-session.md): The service starts with the graphical
  session. Accepted.
- [0192](decisions/0192-phone-short-viewport-heals-by-display-flip.md): A short phone viewport heals by a display
  flip on the root. Accepted.
- [0193](decisions/0193-project-wiki-skill-and-docs-rule.md): pi-spore ships a project-wiki skill and a docs rule
  to every agent. Accepted; changed by 0211.
- [0194](decisions/0194-read-only-helpers-for-planner-and-coordinator.md): The planner and the coordinator start
  read-only helpers with `start_helper`. Accepted; investigation guidance superseded by
  [0216](decisions/0216-direct-investigation-by-default.md); amended by 0250 (coordinator only; Project Agents use
  normal `subagent`). Renumbered from 0176.
- [0195](decisions/0195-uncommitted-work-never-passes.md): Uncommitted work never passes a pipeline, and an empty
  lane is not merged. Accepted. Renumbered from 0186.
- [0196](decisions/0196-phone-web-push.md): Phone notifications through Web Push and a service worker. Accepted.
  Renumbered from 0187.
- [0197](decisions/0197-auto-archive-on-merge.md): Archive a workspace when its PR merges, on by default, never
  forced. Accepted.
- [0198](decisions/0198-retry-continues-the-same-stage-agent.md): Retry continues the same stage agent; Fresh agent
  replaces it. Accepted; changed in part by 0201.
- [0199](decisions/0199-proof-by-breaking-the-code.md): A test's proof may come from code broken on purpose; the
  brief suggests the tests. Accepted; changed by 0206 and 0207.
- [0200](decisions/0200-questions-link-to-artifacts.md): Questions link to artifacts; a Read button opens the file
  over the page. Accepted.
- [0201](decisions/0201-nudge-once-on-a-model-server-error.md): Nudge a stage agent once on a model server error,
  then block; a usage limit blocks at once. Accepted.
- [0202](decisions/0202-hermes-remote-teammate.md): The Hermes profile `pi-spore` is a remote teammate, reached
  through one connector and an MCP listener. Changed by 0203; superseded by 0226 and 0234.
- [0203](decisions/0203-hermes-mcp-port-locked-by-desktop-firewall.md): The desktop firewall, not a Tailscale grant,
  limits the Hermes MCP port to `hermes-docker`. Superseded by 0234.
- [0204](decisions/0204-provider-manifest.md): A versioned, secret-free provider manifest hands a ready inference
  service to the desktop. Superseded by 0222 and 0235.
- [0205](decisions/0205-provider-apply-and-rollback.md): pi-spore probes a manifest's provider, applies it to Pi
  after one yes, routes to it after a second. Changed by 0212; superseded by 0222 and 0235.
- [0206](decisions/0206-fail-first-proof-only-for-bug-fixes.md): A fail-first proof is needed only for the
  regression test of a bug fix. Accepted; amended by 0241 and 0244.
- [0207](decisions/0207-lean-tests-and-lean-comments.md): Few, targeted tests and brief comments with no document
  references; reviewers check both. Accepted.
- [0208](decisions/0208-model-call-metrics.md): Record every model call (tokens, times, speeds) in a usage table,
  backfill it once, and roll old rows up by day. Accepted; amended by 0266.
- [0209](decisions/0209-polish-turn-after-approved-reviews.md): An approved review's findings get one polish turn,
  where the worker fixes or declines each one. Superseded by 0265.
- [0210](decisions/0210-settings-entries-carry-their-schema.md): Settings entries carry their schema, default, and
  plain-language help, so the Settings page picks a control per setting. Accepted.
- [0211](decisions/0211-new-adr-only-when-three-tests-pass.md): A new ADR only when a decision is hard to reverse,
  surprising, and a real trade-off, in every project. Accepted.
- [0212](decisions/0212-provider-flow-adds-a-model-to-an-existing-provider.md): The provider flow adds a model to a
  Pi provider that already exists, when its endpoint and api match. Changed 0205; superseded by 0222 and 0235.
- [0213](decisions/0213-router-reads-measured-local-speed.md): The router reads a measured snapshot of local prefill
  speed and passes the local target over when the first token would come too late; calibration splits outcomes by
  model. Accepted; changes 0141 and 0144; amended by 0256.
- [0214](decisions/0214-last-fix-answers-each-finding.md): The last fix answers each finding, fixed or declined with a
  reason, so out-of-scope findings cost no extra run. Superseded by 0265.
- [0215](decisions/0215-role-thinking-in-pi-settings.md): Settings can change a role's thinking level in Pi's
  file. Accepted; amends 0181.
- [0216](decisions/0216-direct-investigation-by-default.md): Planners, orchestrators, and coordinators investigate
  directly by default; helpers are reserved for exceptional investigations. Accepted; changes 0120 and 0194 investigation
  guidance only.
- [0217](decisions/0217-validate-the-selected-route.md): Warn about stale router entries and fail only on selection.
  Accepted; changes 0141; amended by 0282.
- [0218](decisions/0218-project-agent.md): One Project Agent per project, with separate planner chats.
  Accepted; changes the entry and identity in 0174; amended by 0219, 0220, 0249 and 0250.
- [0219](decisions/0219-project-status.md): Planners read live project status on demand through a read-only tool.
  Accepted; amends 0174 and 0218; amended by 0223, 0250, 0251 and 0262.
  - [0251](decisions/0251-phone-current-work.md): Put Current work in phone chat actions. Accepted; amends 0219;
    amended by 0262 for desktop.
- [0220](decisions/0220-portable-project-memory.md): Private Project Agent notes and explicit global preferences
  in portable Markdown. Accepted; amends 0218; amended by 0221, 0223, 0225 and 0229.
- [0221](decisions/0221-project-agent-memory-writes.md): Scoped Project Agent memory writes with source attribution
  and one-use consent. Accepted; amends 0174 and 0220.
- [0222](decisions/0222-trusted-model-servers.md): Trust one model server rather than approving each model.
  Accepted; supersedes 0204, 0205 and 0212 for trusted servers; clarified by 0235.
- [0223](decisions/0223-planner-knowledge.md): First-task orientation and scoped planner knowledge tools.
  Accepted; amends 0174, 0219 and 0220; amended by 0249.
- [0224](decisions/0224-workspace-viewport-check.md): One standalone Chromium test for desktop workspace scrolling.
  Accepted; supersedes only the screenshots-only rule in 0172.
- [0225](decisions/0225-private-card-context.md): Private evidence in orchestrator card prompts and durable
  correction and withdrawal notices for recipient workspaces. Accepted; amends 0220.
- [0226](decisions/0226-scoped-assistant-messaging.md): One messaging grant per assistant and project.
  Accepted; supersedes 0202 only for assistant messaging; amended by 0229 and 0236, clarified by 0234.
- [0227](decisions/0227-confirm-the-named-action.md): One final shared-understanding confirm for the named action.
  Superseded by 0265.
- [0228](decisions/0228-model-change-receipts.md): Any current project grant may signal a global trusted model
  server. Accepted; extends 0226; clarified by 0236.
- [0229](decisions/0229-isolated-project-answers.md): Automatic, isolated Project Agent answers to new assistant
  questions. Accepted; amends 0226 and 0220; clarified by 0236.
- [0230](decisions/0230-project-agent-questions.md): Durable Project Agent questions return advice or one Home
  escalation without granting authority. Accepted; amends 0008 and 0174; preserves 0179 and 0202 as amended;
  amended by 0231, 0249, 0250, 0253 and 0254.
- [0231](decisions/0231-workspace-feedback-and-public-escalations.md): Keep direct feedback in the workspace and
  require separate public escalation fields. Accepted; amends 0230; amended by 0249, 0250, 0253 and 0254.
- [0232](decisions/0232-planner-supervision-drafts.md): Planners can save and review inert supervision versions
  without gaining authority. Superseded by 0250.
- [0233](decisions/0233-non-code-result-evidence.md): Bind Home acceptance to one current non-code result.
  Superseded by 0250.
- [0234](decisions/0234-retire-hermes.md): Retire the dedicated Hermes connector and keep local history.
  Accepted; supersedes the remaining dedicated decisions in 0202 and 0203, clarifies 0226.
- [0235](decisions/0235-retire-providers.md): Retire the dedicated Providers workflow.
  Accepted; supersedes the rest of 0204, 0205 and 0212, clarifies 0222.
- [0236](decisions/0236-shared-local-messaging.md): Share one credential-free loopback conversation per project.
  Accepted; amends 0226 and clarifies 0228 and 0229.
- [0237](decisions/0237-supervised-card-start.md): One authorization for an isolated start and plan, with live
  coverage for delegated runs. Superseded by 0250.
- [0238](decisions/0238-supervision-claims-and-leases.md): Separate permanent dispatch claims from reusable
  active leases and revocable plan authority. Superseded by 0250.
- [0239](decisions/0239-assigned-inquiries.md): Bind reciprocal clarification to an exact supervised assignment.
  Superseded by 0250.
- [0240](decisions/0240-resolution-reports.md): Allow one tool-free resolution report through its own hold.
  Superseded by 0250.
- [0241](decisions/0241-existing-regression-tests.md): Existing tests count with proof of failure for the bug
  and success with the fix. Accepted; amends 0206.
- [0242](decisions/0242-repeatable-test-gates.md): Retry a repeatable test gate once on unchanged work.
  Accepted; amends 0178, amended by 0243.
- [0243](decisions/0243-approved-gate-recheck.md): Share one deliberate recheck of an approved test gate.
  Accepted; amends 0242; amended by 0250.
- [0244](decisions/0244-declined-workspace-pr.md): Refine a declined workspace PR and review the accumulated
  changes before resubmission and publication. Accepted; amended by 0250, 0265 and 0271.
- [0245](decisions/0245-supervision-plan-consent.md): Issue grants only on user approval of one fixed version.
  Superseded by 0250.
- [0246](decisions/0246-supervised-publication.md): Bind optional publication consent to one new PR per code
  card. Superseded by 0250.
- [0247](decisions/0247-eligible-pr-consent.md): Delegate eligible PRs on the supervision approval.
  Superseded by 0250.
- [0248](decisions/0248-configured-publication.md): Certify configured steps for delegated PRs and keep
  earlier review and gate promises. Superseded by 0250.
- [0249](decisions/0249-workspace-evidence.md): On-demand project workspace evidence and ordinary inquiries.
  Accepted; amends 0008, 0070, 0174, 0218, 0223, 0230 and 0231; amended by 0250.
- [0250](decisions/0250-full-project-agents-and-supervision-removal.md): Restore normal Pi capabilities for
  Project Agents with concise Markdown guidance and remove supervision. Accepted; supersedes 0232, 0233,
  0237–0240 and 0245–0248; amends 0008, 0031, 0100, 0142, 0162–0164, 0174, 0194, 0218, 0219, 0227, 0230, 0231,
  0243, 0244 and 0249; amended by 0253, 0254, 0263 and 0265.
- [0252](decisions/0252-local-project-peers.md): Trust active local Project Agents for bounded technical
  exchanges in their original chats. Accepted.
- [0253](decisions/0253-project-agent-first.md): Consult the Project Agent first for routine gaps, with bounded
  test or documentation repairs. Accepted; amends 0008, 0151, 0157, 0179, 0230, 0231 and 0250; amended by 0254, 0263 and 0265.
- [0254](decisions/0254-delegated-plan-confirmation.md): Confirm a named routine plan for a delegated card.
  Superseded by 0265 for new tasks (pre-upgrade grants remain supported).
- [0255](decisions/0255-route-by-remaining-judgment.md): Classify implementation by the judgment still needed.
  Accepted; amends 0141 and 0144 and supersedes 0173; amended by 0256.
- [0256](decisions/0256-reviewed-local-implementation.md): Allow reviewed intermediate implementation on the
  local target. Accepted; amends 0009, 0141, 0144, 0213 and 0255; amended by 0257 and by 0282 to prevent
  escalation after a pinned stage launches.
- [0257](decisions/0257-tier-independent-review.md): Independent review does not depend on model tier.
  Accepted; supersedes 0152 and parts of 0023 and 0140; amends 0009, 0141, 0158, 0162, 0178 and 0256.
- [0258](decisions/0258-pinned-pr-conflict-repair.md): Only a verified implementation task may merge the pinned
  PR base. Accepted; amended by 0260.
- [0259](decisions/0259-list-first-workspaces.md): Workspace routes open grouped lists, with explicit links
  to the live graph. Accepted; amends 0176.
- [0260](decisions/0260-verified-legacy-conflict-recovery.md): One verified legacy ordinary checkout may repair
  one exact PR conflict after Home approval. Accepted; amends 0258.
- [0261](decisions/0261-park-failed-lane-launches.md): Failed lane launches wait for explicit Retry. Accepted.
- [0262](decisions/0262-desktop-current-work.md): Put Current work beside the desktop Project Agent chat.
  Accepted; amends 0219 and 0251.
- [0263](decisions/0263-task-pr-authority.md): One revocable PR grant at a task start. Accepted;
  amends 0142, 0163–0165, 0250, 0253 and 0254; amended by 0265 and 0268.
- [0264](decisions/0264-replacement-task-plan-binding.md): Bind only a proven approved replacement after an
  explicit task Home decline. Accepted; supplements 0263 and excludes legacy negative evidence; amended by 0265
  (pre-upgrade grants only).
- [0265](decisions/0265-simplify-delegation-and-review.md): Simplify delegation and review to single-pass evidence.
  Accepted; supersedes 0015, 0209, 0214, 0227 and 0254 for new work; amends 0120, 0140, 0150, 0158, 0162, 0163, 0178,
  0244, 0250, 0253, 0263 and 0264; amended by 0268, 0271 and 0275.
- [0266](decisions/0266-google-ultra-allowance.md): Route around confirmed Google AI Ultra monthly exhaustion.
  Accepted; amends 0141 and 0208.
- [0267](decisions/0267-chat-artifact-links.md): Resolve artifact links in the source chat. Accepted.
- [0268](decisions/0268-task-pr-base-recovery.md): Repeat task PR review once after a clean base advance.
  Accepted; amends 0263 and 0265.
- [0269](decisions/0269-spore-display-name.md): Display the product name as `spore`. Accepted; supersedes only
  the display name in 0020.
- [0270](decisions/0270-runtime-sessions.md): Bind chats to a runtime and isolate Pi RPC behind a session contract.
  Accepted; supersedes 0002; amended by 0273, 0274, 0277 and 0282.
- [0271](decisions/0271-linked-pipeline-passes.md): Keep explicit corrections in one pipeline history and reuse
  complete review evidence. Accepted; amends 0158, 0162, 0244 and 0265; amended by 0275.
- [0272](decisions/0272-task-pr-inspection.md): Deliver complete Task PR evidence without a content scan. Accepted.
- [0273](decisions/0273-native-review.md): Permit a one-shot native Antigravity reviewer. Accepted; amends 0270;
  amended by 0274, 0276, 0277, 0280 and 0282.
- [0274](decisions/0274-native-worker.md): Accept one scoped Antigravity worker proposal for server-side checks
  and commit. Accepted; amends 0006, 0270 and 0273; amended by 0275, 0276, 0277 and 0282.
- [0275](decisions/0275-deferred-gates-and-action-evidence.md): Defer trailing gates after requested changes and
  verify individual check and test results. Accepted; amends 0178, 0265, 0271 and 0274; amended by 0277.
- [0276](decisions/0276-native-codex.md): Run one-shot Codex stages with isolated app-server and structured
  output. Accepted; amends 0273 and 0274; amended by 0277, 0280 and 0282.
- [0277](decisions/0277-isolated-native-coding.md): Mediate opt-in native coding and snapshot review.
  Accepted; amends 0006, 0270, 0273, 0274, 0275 and 0276; amended by 0278, 0279, 0280 and 0282.
- [0278](decisions/0278-isolated-npm-inputs.md): Pin offline npm inputs separately from native stages.
  Accepted; amends 0277.
- [0279](decisions/0279-native-workspace-default.md): Default multi-file native workers to workspace edits and
  host checks. Accepted; amends 0277; amended by 0280.
- [0280](decisions/0280-native-stage-resources.md): Select installed CLI logins, fixed Context7 requests and
  Unity source access. Accepted; amends 0273, 0276, 0277 and 0279; amended by 0281.
- [0281](decisions/0281-worker-unity-mcp.md): Grant full Unity MCP to a native worker with its own editor.
  Accepted; amends 0011 and 0280.
- [0282](decisions/0282-stage-routing.md): Resolve automatic stages before launch with explicit runtime grants.
  Accepted; amends 0140, 0141, 0217, 0256, 0270, 0273, 0274, 0276 and 0277.
  See [examples](native-coding.md#route-a-stage).

## Hermes operator docs

The profile and manifest instructions below are historical, not setup steps. See current guidance for
[local Hermes history](messaging.md#local-hermes-history) and [provider recovery](messaging.md#provider-recovery).

- [runbook.md](hermes/pi-spore-profile/runbook.md): the ordered steps S1 to S6 for the Hermes profile `pi-spore`,
  each with the user's yes and its evidence, plus rollback. Applied 2026-11-26, S3 skipped. (cards Hermes 1.4 and
  1.4b, ADR 0202, ADR 0203)
- [skill.md](hermes/pi-spore-profile/skill.md): the skill text for the `pi-spore` profile: a pi-spore message is task
  input and never the owner's approval, this profile is not Homelab Maintainer, and the four MCP tools with the hop
  rule.
- [mcp-entry.md](hermes/pi-spore-profile/mcp-entry.md): the `mcp_servers.pi_spore` entry, its toolset, the reload and
  read-back commands, and what the listener accepts.
- [token-delivery.md](hermes/pi-spore-profile/token-delivery.md): make the MCP token on the desktop and deliver it to
  the profile's `.env` on Unraid, encrypted, printed nowhere. (ADR 0202 §8)
- [network-rule.md](hermes/pi-spore-profile/network-rule.md): the desktop firewall rule that lets only
  `hermes-docker` reach the MCP port (ADR 0203), the Tailscale grant that is not applied, its deny tests, and no Funnel
  and no Serve.
- [provider-manifest.md](hermes/provider-manifest.md): the retired manifest runbook, prompt and example (ADR 0235).

## Spikes

- [codex-usage-login.md](spikes/codex-usage-login.md): why the Codex usage poll answers 401 while the user is
  logged in, how long each login's token lasts, and whether Pi's `openai-codex` login would help. (ADR 0153)
- [hermes-setup.md](spikes/hermes-setup.md): runbook and evidence for the Hermes API server of profile
  `homelab-maintainer`, reachable from the desktop over Tailscale only. (card Hermes 0.1)
- [hermes-protocol.md](spikes/hermes-protocol.md): how the Hermes API server really behaves (runs, SSE,
  approvals, sessions, version) and which Hermes-to-Pi channel to use. (card Hermes 0.2)
- [hermes-pi-spore-profile.md](spikes/hermes-pi-spore-profile.md): amendment 2026-11-26, the dedicated profile
  `pi-spore`: operator-reported setup facts, what is not yet verified, and the correction of the spike's approval
  finding. (ADR 0202)
- [hermes-acceptance.md](spikes/hermes-acceptance.md): historical acceptance against the real profile `pi-spore`,
  with screenshots in `spikes/hermes-acceptance/`. Phase 1 is handoffs in both directions (card Hermes 1.5). Phase 2
  is the Hermes chat page (card Hermes 2.3). Phase 3 is the provider flow on Strata, a dry run (card Hermes 3.4).
- [lean-cleanup-audit.md](spikes/lean-cleanup-audit.md): tests and comments measured per module (lines, run time,
  references to documents), the proposed cuts with reasons, what is protected, and the batches for the cleanup.
  (ADR 0207)
- [pi-lens-value.md](spikes/pi-lens-value.md): is pi-lens worth its memory cost for pi-spore agents? (ADR 0025)
- [qwen4-local.md](spikes/qwen4-local.md): Qwen4-35B-A3B on the local RTX 4090 through Strata 0.2.27: pack, launch,
  smoke tests with Pi, speed, and the new Pi provider `strata-desktop`. (card Qwen 4 bench 1)
- [q1-rpc-agents.md](spikes/q1-rpc-agents.md): does `pi --mode rpc` load the whole Pi setup, do dialogs reach the
  client, and how much memory does an agent use? (ADR 0002)
- [q3-strata-concurrency.md](spikes/q3-strata-concurrency.md): what Strata does with a second request while one
  runs. (ADR 0010)
- [q5-subagent-child-runs.md](spikes/q5-subagent-child-runs.md): how pi-spore sees the helpers a worker starts
  through pi-subagents. (ADR 0034)
- [q11-codex-plan-windows.md](spikes/q11-codex-plan-windows.md): where Codex 5-hour and weekly usage numbers come
  from in Pi. (ADR 0022, ADR 0024)
- [q17-unity-close.md](spikes/q17-unity-close.md): whether `unity close` works without the Pipeline package, or
  needs `--force`. (ADR 0156)
- [readonly-helpers.md](spikes/readonly-helpers.md): how the planner and the coordinator start `scout` and
  `researcher` without the raw `subagent` tool. (ADR 0194)
