# 0277. Mediate opt-in native coding and snapshot review

- Status: Accepted. Amends [0006](0006-declared-pipelines.md), [0270](0270-runtime-sessions.md),
  [0273](0273-native-review.md), [0274](0274-native-worker.md), [0275](0275-deferred-gates-and-action-evidence.md)
  and [0276](0276-native-codex.md). Amended by [0278](0278-isolated-npm-inputs.md) for offline npm inputs
  and [0279](0279-native-workspace-default.md) for default workspace access.
- Requirements: R1.4, R1.6, R4.4, R6.2–R6.10, R17.3

## Context

Replacing one file on the strength of inline context cannot support an investigation or a regression test.
Giving a model a shell in a checkout exposes private files and authority. Even a read-only checkout in the
provider process would mix project code with the provider login. Checking a multi-file proposal on the host
would give that code a second route out.

## Decision

Keep both old permissions and Pi defaults. Only a distinct, unshadowed user pipeline may explicitly select
`access = "isolated"` per pinned native stage. Bind the complete stage, including requested resources, to the
session evidence. Keep linked corrections on the same definition. Do not widen a legacy task plan.

Use the existing one-shot CLI namespaces and independently provisioned runtime resources. Expose one
attempt-scoped workspace operation at a time, via ACP's private MCP relay or Codex's experimental isolated
dynamic tools. Neither receives a worktree, a general tool registry or a credential for the workbench.
Read only sanitized committed text and, for workers, the in-memory proposal. Serve instructions by path.
Give each CLI its own verified, read-only project-wiki file. Use an exact ACP read pointer for Antigravity
and an explicit app-server skill input for Codex. Do not run a central skill or MCP service. Require a fixed
public query for external documentation. Neither isolated CLI can enforce that restriction for Context7,
so reject it. Refuse Unity MCP: the existing relay does not prove an approved, revision-bound editor target.
Refuse isolated coding on Unity projects, not read-only review of eligible revisions.

Pin review snapshot admission separately from the comparison digest. Recheck mutable inputs around operations
and revalidate the pin before accepting a verdict. A change in copy protection can revoke access even when
the commit is unchanged.

Use separate networkless Linux namespaces and resource limits for each project action on a disposable
snapshot. This includes the server's own pre-commit checks and the pipeline's gates. Do not reuse host
results or issue host verification stamps for these actions. Reject unsupported commands. Record actual
failing and passing test output for regression review. A provisional report is not permission to write.
After correlated completion and clean shutdown, verify again, check and test, construct the exact tree and
compare-and-swap only the assigned branch. Keep independent review of the complete comparison, proof
checks, mandatory gates and separate publication decisions.

## Consequences

This trades general toolchains, automatic MCP discovery, live Unity and arbitrary command execution for
bounded coding on small, public, dependency-free projects. Trust the installed CLI with its own login and
provider network, and the OS, local Git administration and server installation. Require an exclusive worktree.
This is not isolation against a malicious local user. There is still no transaction across files, Git and SQLite.
Never resume, replay or roll back an interrupted write. See [setup and limits](../native-coding.md).
