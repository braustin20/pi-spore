# Isolated native stages

Use this for a small, dependency-free Node project with public text sources. The worker explores and edits a
proposal. The server owns every action, file change and commit. The reviewer gets its own read-only session.
This is not a chat runtime, a router choice or permission to publish. See [ADR 0277](decisions/0277-isolated-native-coding.md).

## Select a pipeline

Install the dedicated binaries and separate file logins as described in [architecture §8](architecture.md#8-pipelines).
Never use a personal CLI home. A stage can incur charges. Check your account and available models first.
Create a regular, unlinked user file `<PI_SPORE_HOME>/pipelines/isolated.toml`. For example:

```toml
id = "isolated"

[[stage]]
name = "implement"
role = "worker"
runtime = "codex"
model = "codex/gpt-5.4"
effort = "high"
access = "isolated"

[[stage]]
name = "review"
role = "reviewer"
runtime = "antigravity"
model = "antigravity/gemini-helium"
effort = "low"
access = "isolated"

[[stage]]
name = "gates"
gates = ["check", "test"]
fail_first = "artifact"
```

Either runtime can take either role. Select each stage independently. Omit `access` for the old inline
reviewer or one-file worker; a native worker must specify exactly one of `access` and `file`. Do not use a
built-in name, a project pipeline, a model override or worker reuse. Project collisions block the id. Choose
`pipeline: "isolated"` explicitly. For corrections use the unchanged pipeline and `previousRunId`. Every
native attempt uses a fresh session. Legacy task plans cannot opt into broader access. Direct Task PR grants
still require the current scope, matching session evidence and a separate publication decision.

## Provision resources separately

Use `antigravity-review/isolated` for Antigravity and `codex-stage/isolated` for Codex under the server home.
In **each** selected runtime directory install `skills/project-wiki/SKILL.md` as a regular, unlinked copy of
`pi-skills/project-wiki/SKILL.md` from this distribution. It must match exactly. The prompt lists the skill;
`workspace` with `op=skill` reads it. No global customization, profile import or automatic skill installation.

For an optional, public Context7 reference, put this **under the selected stage** in the user pipeline:

```toml
context7 = { libraryId = "/demo/library", query = "usage" }
```

Replace the example with a real public ID and query. Provision the corresponding runtime's dedicated MCP
configuration. For Codex use `codex-stage/isolated/config.toml`:

```toml
[mcp_servers.context7]
url = "https://mcp.context7.com/mcp"
```

For Antigravity use `antigravity-review/isolated/mcp_config.json`:

```json
{"mcpServers":{"context7":{"serverUrl":"https://mcp.context7.com/mcp"}}}
```

These are restricted inputs, not profiles to mount. Only that one entry is accepted. The server validates the
runtime-specific declaration and mediates a stateless HTTPS MCP `query-docs` call before starting the CLI.
Only the fixed library and query leave for Context7, never agent-selected text or a checkout. `op=context7`
pages the result. No redirects, authentication, arbitrary endpoints, commands, other tools or session cookies.
A requested reference that fails or needs a different protocol stops the stage. Without a declaration in the
pipeline there is no Context7 tool access or request.

`unity_mcp = true` is rejected. The external relay's project path cannot establish permission and an exact
revision-bound editor target. Unity can also run newly written scripts on import, outside the sandbox.
Isolated workers therefore reject Unity projects. This mode never opens, closes or controls an editor and
never substitutes a different gate. Read-only snapshot review does not require an editor. It still needs an
eligible comparison and text inputs. Use Pi and the existing Unity approvals for editor workflows.

## Workspace and action requirements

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

Use mandatory project argv actions: `node`, optionally `--check` or `--test`, and simple relative names.
Only `check` and `test` can be requested during coding. All gate actions must fit the same execution policy.
No shell, npm install, external tools, built-in actions, local-only gates or host teardown. Use Node built-ins
and checked-in sources only. A missing dependency or incompatible command cannot fall back to host execution.
Each command gets a new read-only `/work` snapshot, Node and its individual libraries, private devices and
64 MiB temporary storage. No host network, process tree, inherited project environment, Git database, CLI
login, relay or writable checkout. One action gets five minutes, 64 tasks, 768 MiB memory, two CPUs' quota
and 1 MiB logged output. The action runner records the actual result. Final checks run before applying the
proposal. Gates run again from the committed snapshot; host check reuse is disabled for this pipeline.
These restrictions do not change how ordinary project actions or Pi stages run.

## Evidence and limits

- Keep private material out of tracked files, instructions, briefs, references, answers, reports and logs.
  Pattern checks are not a guarantee. Access is to committed UTF-8 blobs, not copied files or ignored caches.
  Use simple paths, regular non-executable sources and no hidden files except the excluded root `.gitignore`
  and `.pi-spore/config.toml`. Maximum 4096 files, 4 MiB per file and 32 MiB total. Instructions and
  `docs/index.md` and `docs/architecture.md`, when present, are pointers, not inline required-reading lists.
- `workspace` supports `list`, literal `search`, `read`, `git` (base, head, changed and proposed paths) and
  provisioned references. Follow `next` with `offset` for another 16,384 UTF-16 units. The worker can also
  `write` full text, `delete`, `run` and `ask` its orchestrator. Use existing source directories and up to 64
  changes, 256 KiB per write. No instruction, settings, hooks or sensitive paths. Use only the listed tools,
  sequentially. A refusal stops the attempt. One hour covers readiness, questions, commands and settlement;
  limits include 512 calls, 16 MiB returned text, eight questions and 32 commands including final checks.
  CLI frame and event limits can bind first.
- For a bug fix, run `test` with the reproducer before fixing it, inspect the failure, then fix and retest.
  Report each test by name and a `regression` boolean. Spore writes the last failed test run and successful
  final test run (action IDs, snapshot hashes, exit codes and log tails) to a workspace artifact. Reviewers
  must reject unrelated, missing or inadequate evidence. A linked pass may retain existing proofs.
- Review includes the complete committed comparison, inventory, digest, reported tests and regression logs.
  Missing, omitted or oversized comparisons cannot certify a revision. Keep the packet under 512 KiB. The
  reviewer cannot edit, run code or answer approvals. Neither CLI updates Git. Only a live, confirmed worker
  with a valid report and clean shutdown can cause the server to apply and commit the exact tested tree.
- After interruption inspect Actions, working and staged diffs, branch and history. A partial write, an index
  update or a commit may already exist. No automatic reset or replay. Cancel a blocked worker, reconcile
  manually and start a new pass. Only a reviewer can use **Fresh agent**. A server restart cannot recover a
  pending in-memory proposal or answer into a new CLI session.

## What was verified

Offline, in networkless namespaces with empty homes: `agy` 1.6.4 `acp --help` advertises stdio, sandbox,
per-session processes and customization controls. `agy mcp add --help` advertises stdio and HTTP. `codex-cli`
0.179.0 `app-server --help` and `mcp add --help` advertise stdio, schema generation and HTTP configuration.
The generated experimental app-server schemas and TypeScript describe `isolatedDynamicTools`, `dynamicTools`,
`item/tool/call` and the call result and item records. Inline Codex stages still use the non-experimental
report protocol. Isolated Codex stages opt into the experimental workspace function and use a structured
final answer. Antigravity uses a separate `allow_once` per correlated MCP operation.

Tests use simulated CLI streams and Context7 responses, real Git and the real offline action sandbox where
available. They are not evidence of live login, model availability, permission/event order, provider policy,
CLI profile discovery, live Context7 compatibility or Unity access. No live inference or editor trial is implied.
