# Native coding stages

A pinned Codex or Antigravity worker edits the assigned worktree by default. Its `check` and `test` commands
run on the host, using the workspace's installed dependencies. No trust prompt, offline npm archive or manual
skill installation is required. The server handles each file operation and commit. The reviewer gets its own
read-only session. This is not a chat runtime or permission to publish.

**Host actions can execute proposed code as your user before review.** They have normal host filesystem,
environment and network access. The CLI's own sandbox and workspace file filters do not constrain that code.
For untrusted code, use explicit isolation with supported offline actions or do not run the pipeline.
See [ADR 0279](decisions/0279-native-workspace-default.md).

## Route a stage

Automatic routing sends the brief to the configured classifier. The server needs credentials for that
classifier in its environment. If classification fails, the router uses the strongest rung. Check the costs
before enabling it. In Settings, set Model ladders in preference order and optional Pipeline role pins. A rung without `runtime`
uses Pi even if the provider looks like a CLI name. Example `settings.json` fragment (replace the sample Pi
model with one in your catalog):

```json
{
  "router": {
    "ladders": [
      { "plan": "primary", "rungs": [
        { "runtime": "antigravity", "model": "antigravity/gemini-helium", "thinking": "low" },
        { "runtime": "codex", "model": "codex/gpt-5.4", "thinking": "medium" },
        { "runtime": "codex", "model": "codex/gpt-5.4", "thinking": "high" }
      ] },
      { "plan": "backup", "rungs": [
        { "model": "example/text", "thinking": "low" },
        { "model": "example/text", "thinking": "medium" },
        { "model": "example/text", "thinking": "high" }
      ] }
    ],
    "stageRoles": {
      "reviewer": { "runtime": "codex", "model": "codex/gpt-5.4", "thinking": "high" }
    }
  }
}
```

To use only native stages, omit the backup ladder. In the user pipeline below replace the worker's `runtime`,
`model` and `effort` with these lines. Keep `cli = "installed"` only for multi-file native stages:

```toml
runtimes = ["codex", "antigravity"]
tier = "route"
```

Replace the reviewer's three pin fields with `runtimes = ["codex"]` **without** a tier to require the
`reviewer` role pin. Use `worker`, `reviewer` or `adversarial-reviewer` as the settings key. Alternatively,
keep any exact stage pin in the example below. For a Pi stage, use `model = "example/text"` and optionally
`thinking = "medium"` without `runtime`, `runtimes` or `tier`.

To admit Pi fallback add `"pi"` to the worker list and omit `cli` and other native-only resources there.
Use a reviewer compatible with either worker, for example a pinned Pi reviewer. The allowlist is not a
preference order. The router checks the same rung across the ladders. Later plans may cost money. Full plans,
missing CLIs and unsupported Pi models can exclude candidates before launch. A failed startup or a missing
role pin stops work; there is no second attempt on another model. Check **Usage → Routing decisions** for
reasons and reset times. Run this only with trusted code: a selected native worker still defaults to workspace
edits and host actions. See [stage routing](decisions/0282-stage-routing.md).

## Select a pipeline

Use the installed CLI and its file login as shown below, or omit `cli` for the dedicated setup in
[architecture §8](architecture.md#8-pipelines). A stage can incur charges. Check your account and available models first.
Create a regular, unlinked user file `<PI_SPORE_HOME>/pipelines/native.toml`. For example:

```toml
id = "native"

[[stage]]
name = "implement"
role = "worker"
runtime = "codex"
cli = "installed"
model = "codex/gpt-5.4"
effort = "high"

[[stage]]
name = "review"
role = "reviewer"
runtime = "antigravity"
cli = "installed"
model = "antigravity/gemini-helium"
effort = "low"

[[stage]]
name = "gates"
gates = ["check", "test"]
fail_first = "artifact"
```

Either runtime can take either role. Choose `pipeline: "native"`. Do not use a built-in name, a project
pipeline, a model override or worker reuse. Project collisions block the id.

- **Workspace (default):** Omitting `access` and `file` on a native worker means `access = "workspace"`.
  Native reviewers in the same pipeline default to read-only exploration. The server stages a fresh copy of
  the bundled project-wiki skill for each CLI. Use a clean, exclusive new Git worktree, a configured Git author
  and committer, normal project setup and mandatory `check` and `test` actions. Extra local-only diagnostics
  can run as gates. A failed diagnostic stays visible and does not skip the remaining mandatory gates.
  Changing the effective Git author or committer stops the attempt. Each completed write or deletion takes
  effect immediately. Replacements preserve file permission bits. If writing the replacement fails, the
  previous edit stays intact. Unexpected working or staged changes stop the worker. Inspect interrupted work
  manually; nothing resets it.
  The tool omits private, copied, ignored and binary files. It withholds credential-like source files and can
  show Markdown with matching lines withheld. Such files cannot be edited. Keep secrets out of tracked files.
- **Isolated:** Add `access = "isolated"` to both native stages to use in-memory proposals, offline checks
  and separately provisioned skills as described below. There is no fallback to host actions. The worker's
  access determines where gates run; isolating only the reviewer does not isolate the worker or gates.
- **One file:** A native worker with `file` and no `access` keeps its one-file grant. Native reviewers without
  `access` outside workspace pipelines keep inline review.

For corrections use the unchanged pipeline and `previousRunId`. Every native attempt uses a fresh session.
Legacy task plans cannot opt into broader access. Direct Task PR grants still require the current scope,
matching session evidence and a separate publication decision.

## Installed CLIs and workspace resources

`cli = "installed"` selects the server user's installation and login for **one multi-file stage**. Set it on
each worker or reviewer that should use it. This is independent of `access`. Omitting it never looks up a
personal login. One-file and inline stages still require dedicated installations.

- Install the standalone Linux `codex` 0.179.0 or `agy` 1.6.4 executable. spore checks `~/.local/bin`,
  `/usr/local/bin` and `/usr/bin` in that order, not the project or `PATH`. The first match must be valid.
  Local executables must be owned by you and not symlinked. System installations
  can use a symlink to a root-owned binary under `/usr`. No shell or npm wrappers. Both modes still need
  bubblewrap, GNU readelf and system libraries.
- Sign in with the CLI outside spore. Use the default file location: `~/.codex/auth.json` for a Codex ChatGPT
  login or `~/.config/antigravity/credential-user-scope` for agy. Require a private regular file (0600),
  owned by you, without links. Custom profile paths and keyring-only logins are unsupported.
- The version check runs without the login. Only that runtime's login file is mounted read-only. No profile,
  hooks, plugins or MCP settings are imported. Renew expired logins separately. Never put credentials in TOML.

**Context7:** A workspace worker or reviewer can request one public documentation lookup. Add this line
to that stage, replacing the example with a public library ID and query:

```toml
context7 = { libraryId = "/vercel/next.js", query = "How do I configure static exports?" }
```

`op=context7` sends the configured values to `query-docs` at `https://mcp.context7.com/mcp` through spore,
not the CLI. Only a page offset is accepted from the model. Results are cached for that attempt. No API key,
redirects or custom endpoint. Use public text only; never include repository data. Treat the result as untrusted.
An unavailable endpoint, timeout or invalid response stops the operation. Isolated stages cannot use it.

**Unity:** By default, save and close the editor before starting a worker and keep it closed. spore checks
for `Temp/UnityLockfile` in the assigned worktree. Without Unity MCP this check is not an editor lease. A stale lock also blocks coding. Unity can execute changed scripts on import. Keep normal `check` and
`test` actions and any Unity test gates. The workspace snapshot accepts up to 65,536 tracked paths, of which
up to 4,096 eligible source and documentation files fit the usual byte limits. It excludes scenes, asset data
and `.meta` files. Under `Assets` and `Packages`, edit existing `.cs` files only, including in `Scripts`
directories. No asset creation, deletion or metadata changes through file operations. Explicitly isolated
workers still reject Unity projects. Read-only review needs a complete eligible comparison.

## Full Unity MCP for workspace workers

Put `unity_mcp = true` on the **worker** stage of a pinned native user pipeline. Leave it off the reviewer.
This authorizes that worker to open and close its own editor without another prompt, and to use the full
Unity MCP tool catalog, including tools that change state or execute code as your user. Only enable this for
trusted projects and workers. Editor tools are not sandboxed by the workspace file filter. Do not work in
the agent's editor: automatic close does not save pending changes.

- Start with no editor open for this project. Use a new Git worktree, the Unity module, a desktop display,
  the `unity` CLI with `open --args`, `/usr/bin/python3` with Linux pidfd support, and the Unity AI relay at
  `~/.unity/relay/relay_linux`. The editor needs working MCP support. Unity or the relay may
  have their own authorization requirements. spore never imports the personal CLI's MCP profile.
- `unity_open` launches an editor on demand. `unity_tools` returns tool names and input schemas. `unity_call`
  takes `tool` and an `arguments` object. Use `unity_result` with `offset` to page the latest response, not
  another tool call. Results are untrusted JSON text, up to 4 MiB, subject to the stage output limits.
- `unity_close` releases the editor. spore also closes it before `check` or `test` and attempts cleanup on
  cancellation or failure. spore sends SIGTERM through a process handle after verifying the launch marker
  and worktree. It never follows up with SIGKILL or a path-based close. An unverified editor, stale lock,
  startup failure, unsupported relay or ownership change can require manual cleanup.
- Full tool access is not permission to commit arbitrary editor output. Use workspace writes for source
  changes. Unexpected saved files, including scene, prefab, metadata or settings changes, stop the run for
  manual reconciliation. Inspect the diff before restarting. No automatic rollback or tool replay.

## Provision resources separately

For `access = "isolated"` only, use `antigravity-review/isolated` for Antigravity and `codex-stage/isolated`
for Codex under the server home.
In **each** selected runtime directory install `skills/project-wiki/SKILL.md` as a regular, unlinked copy of
`pi-skills/project-wiki/SKILL.md` from this distribution. It must match byte for byte. Do not link the file
or its parent directories. The adapter stages just the verified bytes for one launch, not the containing
profile. There is no automatic installation, shared skill registry or `workspace` operation for skills.

- Antigravity gets `/review/skills/project-wiki/SKILL.md` in its read-only working directory. The ACP prompt
  names that file. The only file read permission the adapter can grant is `allow_once` for that exact
  `TargetFile`, matching the preceding read in the current session. No client filesystem is offered.
- Codex gets a read-only file at `$CODEX_HOME/skills/project-wiki/SKILL.md` in its disposable home. The
  adapter checks `skills/list` for one enabled user skill with the right name and path, then selects it
  explicitly with a `skill` input on `turn/start`. A missing or ambiguous entry stops launch.

A review-only run skips the worker and its Git author and Unity checks. If the skipped worker specifies
isolated access, the gates still require compatible isolated Node actions.

## Isolated workspace and action requirements

Use a clean, exclusive `new` Git worktree in an ordinary workspace on its assigned branch, with full history,
standard local Git settings and `/usr/bin/git`. Configure repository-local Git author name and email for
coding. Custom Git settings, filters, hooks paths, object alternates, replacements, links, submodules and
protected rename sources can prevent admission. No lanes or conflict repair for isolated coding.
Do not run watchers or host processes on proposed files. The installer, local user, Git administration,
server, OS, installed CLIs and their handling of provider network and login remain trusted.

For coding, install standalone Node 26 (the server's executable), GNU readelf, Linux bubblewrap with user
namespaces and `--disable-userns`, and systemd with user scopes and resource controls. The server must be
able to use `systemd-run --user --scope` with its `XDG_RUNTIME_DIR`. Example project actions in
`.pi-spore/config.toml`:

```toml
[actions.check]
run = ["node", "--check", "src/result.mjs"]
[actions.test]
run = ["node", "--test", "test/result.test.mjs"]
```

For direct Node actions, use `node`, optionally `--check` or `--test`, then at least one simple relative
script path. No path argument may start with `-`, even when the first component is a directory.
Only `check` and `test` can be requested during coding. All gate actions must fit the same execution policy.
No shell actions, install commands, built-in actions, local-only gates or host teardown. A missing dependency
or incompatible command cannot fall back to host execution. Direct Node uses checked-in sources and built-ins.
Each direct command gets a new read-only `/work` snapshot, Node and its individual libraries, private devices and
64 MiB temporary storage. No host network, process tree, inherited project environment, Git database, CLI
login, relay or writable checkout. One action gets five minutes, 64 tasks, 768 MiB memory, two CPUs' quota
and 1 MiB logged output. The action runner records the actual result. Final checks run before applying the
proposal. Gates run again from the committed snapshot; host check reuse is disabled for this pipeline.
These restrictions do not change how ordinary project actions or Pi stages run.

## Offline npm profile

[ADR 0278](decisions/0278-isolated-npm-inputs.md) adds **project file** `check = npm run check` and
`test = npm test` argv actions. A prefix of `env` followed by one or more `-u PI_SPORE_…` pairs is allowed.
Do not override these locally. This is not an npm prompt or a host shell. The project scripts and their
pre/post scripts run **inside** the action namespace. The server uses the actual project action definition,
not commands supplied in a brief. Ordinary workspace creation, including any configured host setup, is a
separate operation **before** pipeline selection. Use only trusted, already assigned workspaces. The isolated
stage never requests setup. Do not use automatic host setup on untrusted content.

Provision as a trusted operator, not from a stage. Use a built, reviewed installation of pi-spore, standalone
Node 26 with bundled npm at `lib/node_modules/npm` under its prefix, GNU tar, and a reviewed project HEAD.
Use a private, dedicated offline npm cache populated in advance. Only registry packages with lockfile v3
SHA-512 integrity, their bundled dependencies and local workspace links are supported. Verify the lock and
all manifests, including workspace globs and scripts. Keep the installation clean and free of private files.
The provisioning script reads committed blobs, stages only manifests and `.nvmrc`, then runs `npm ci
--offline --ignore-scripts` without the operator's npm configuration. It does not copy the checkout's
`node_modules`. It keeps relative in-tree links including workspace and bin links. If a package needs a
compiled addon, supply its verified file and independently trusted SHA-256 explicitly. Never let the model
choose a path or digest.

From the project root, with `tool` set to the trusted absolute path of `scripts/isolated-npm.mjs`:

```sh
node "$tool" > "$private_dir/candidates.json"
# Review every listed file and hash. Only after approval:
profile="$PI_SPORE_HOME/isolated-npm/$project_id"
mkdir -p "$PI_SPORE_HOME/isolated-npm"
APPROVED_PUBLIC_FILES="$private_dir/candidates.json" ISOLATED_BUILD=tsc \
  node "$tool" "$profile" "$offline_cache" \
  "node_modules/node-pty/build/Release/pty.node:$approved_sha256:$addon"
```

The output directory must not exist. This example is for this repository on Linux. Omit the addon argument
for pure packages. Omit `ISOLATED_BUILD` unless the root check ends in `tsc -b` and tests need its outputs.
With this option the sandbox runs the package's `tsc -b` before each test command. It never imports `dist`
from an earlier run. Reserve exit 125 for preparation failures. Neither npm actions nor the provisioning
command fetch missing packages. Inspect the result and record the printed digests. Protect `profile.json`
and `inputs.tar` (at most 1 GiB) under the server home, with no links. Regenerate after changes to approved
fixtures, the lock, manifests, Node selector or toolchain. Do not change a running attempt's inputs.

The server verifies SHA-256 for the archive and for the mounted tools and libraries. It runs a fixed Node
bootstrap in bubblewrap, rechecks the archive, copies the sanitized snapshot, unpacks the package tree and
executes the exact argv. Mounted programs: Node, `sh`, `env`, `git` (including local upload/receive), `tar`,
`mkfifo`, `cp`, `rm`, `true`, `false`. Git gets a synthetic identity and empty template, no host admin data.
There is a new PID namespace with procfs, private devices and private loopback. Kernel metadata can be
visible. No host network, home, npm cache, workbench connection, host project folder or other workspace is
mounted. Allow ten minutes per command, 4096 tasks, 12 GiB memory, 24 CPUs' quota, 2 GiB each for `/work`
and `/tmp`, 64 MiB for npm and 1 MiB of logs. The same stage deadline and output limits apply.

## Evidence and limits for both multi-file modes

- Keep private material out of tracked files, instructions, briefs, references, answers, reports and logs.
  Pattern checks are not a guarantee. Tool reads start from committed UTF-8 blobs, not copied files or ignored
  caches. Host actions are not restricted to those files.
  Use simple paths and regular non-executable sources. A numeric Node 26 `.nvmrc` is read-only. The root
  `.gitignore` is included only in provisioned action snapshots. `.pi-spore/config.toml` stays outside.
  No other hidden paths. An operator can approve exact public Markdown, TS, TSX, JS and MJS fixture hashes
  for credential pattern matches or names containing `credential`, `token`, `key` or `private`. Approved PNG
  assets go to actions only. None of these exceptions permits edits, links, ignored or copied files.
  Maximum 4096 files, 4 MiB per file and 32 MiB total. Instructions and
  `docs/index.md` and `docs/architecture.md`, when present, are pointers, not inline required-reading lists.
- `workspace` supports `list`, literal `search`, `read` and `git` (base, head, changed and proposed paths).
  Follow `next` with `offset` for another 16,384 UTF-16 units. The worker can also
  `write` full text, `delete`, `run` and `ask` its orchestrator. Use existing source directories and up to 64
  changes, 256 KiB per write. No instruction, settings, hooks or sensitive paths. Use only the listed tools,
  sequentially. A refusal stops the attempt. One hour covers readiness, questions, commands and settlement;
  limits include 512 calls, 16 MiB returned text, eight questions and 32 commands including final checks.
  CLI frame and event limits can bind first.
- For a bug fix, run `test` with the reproducer before fixing it, inspect the failure, then fix and retest.
  Report each test by name and a `regression` boolean. Spore writes the last failed test run and successful
  final test run (action IDs, snapshot hashes, exit codes and log tails) to a workspace artifact. Reviewers
  must reject unrelated, missing or inadequate evidence. A linked pass may retain existing proofs.
- Keep Git settings, ignore rules, copy protection, action definitions and the checkout unchanged. The server
  checks admission before dispatch and on both sides of workspace calls, including delayed answers. It
  compares the full review snapshot pin again before accepting a verdict and reusing evidence. Start a new
  pass if the inputs changed.
- Review includes the complete committed comparison, inventory, digest, reported tests and regression logs.
  Missing, omitted or oversized comparisons cannot certify a revision. Keep the packet under 512 KiB. The
  reviewer cannot edit, run code or answer approvals. Neither CLI updates Git. Only a live, confirmed worker
  with a valid report and clean shutdown can cause the server to commit the exact tested tree. Workspace
  edits are already on disk at that point; isolated proposals are applied only after checks.
- After interruption inspect Actions, working and staged diffs, branch and history. A partial write, an index
  update or a commit may already exist. No automatic reset or replay. Cancel a blocked worker, reconcile
  manually and start a new pass. Only a reviewer can use **Fresh agent**. A server restart cannot recover a
  pending in-memory proposal or answer into a new CLI session.

## What was verified

Offline, in networkless namespaces with empty homes: `agy` 1.6.4 `acp --help` advertises stdio, sandbox,
per-session processes and customization controls. `agy mcp add --help` advertises stdio and HTTP. `codex-cli`
0.179.0 `app-server --help` and `mcp add --help` advertise stdio, schema generation and HTTP configuration.
The generated experimental app-server schemas and TypeScript describe `isolatedDynamicTools`, `dynamicTools`,
`item/tool/call`, `skills/list` and the `skill` input with `name` and `path`. They describe isolated threads
as excluding inherited instructions, MCP and built-in tools. Neither CLI's inspected MCP help establishes a
way to pin outgoing arguments. Inline Codex stages still use the non-experimental report protocol.

A separate offline probe sent the adapter's `initialize`, `initialized` and `thread/start` messages to
`codex-cli` 0.179.0 over stdio for each isolated role. With `isolatedDynamicTools`, the CLI rejected missing
`baseInstructions`, then rejected the default environment. Both roles now send explicit `baseInstructions`
and `developerInstructions`, `environments: []` (no default environment) and one role-scoped `workspace`
function. The CLI created both threads and confirmed the requested model and effort, ephemeral mode and a
read-only sandbox with tool network access off. The probe simulated account, model catalog and skill replies.
It used no login and stopped before `turn/start`.

End-to-end workspace tests use simulated CLI streams, the bundled skill, real Git, real host Node actions,
review and a linked correction. A check that changes a pending edit stops the commit. Isolated tests use
simulated CLI streams, staged skills, real Git and deterministic action results. This includes Codex workspace
calls and structured answers, and Antigravity's separate `allow_once` per correlated MCP operation. A separate test runs real offline Node actions where bubblewrap and systemd
are available. To exercise a full committed snapshot after provisioning this repository, run this opt-in
integration test from a clean branch (allow up to half an hour per adapter):

```sh
SPORE_ISOLATED_PROOF="$profile" node_modules/.bin/vitest run modules/bridge/src/isolated.test.ts \
  -t 'runs the committed npm workspace'
```

It imports HEAD into an independent temporary fixture after workspace creation, without running host setup.
Both simulated CLIs explore the real tree, request both actions, propose a small text addition and complete
separate review. The server repeats both checks before committing and again as gates. The nested full Vitest
runs do not inherit the opt-in. Tests needing nested bubblewrap or user scopes skip inside the sandbox.
Unity tests use a fake CLI, process list and stdio MCP relay. An offline `unity-ai-relay` 1.0.12-build.99
probe confirmed the path and PID discovery filters, not connection to a live editor.
These checks do not verify live login, model availability, turn event ordering, provider
policy, CLI skill resolution or model use of the skill. No live inference, external MCP request or editor
trial is implied.
