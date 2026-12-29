# 0278. Pin offline npm inputs separately from native stages

- Status: Accepted. Amends [0277](0277-isolated-native-coding.md).
- Requirements: R1.4, R6.2–R6.10, R12.2, R17.3

## Context

A read-only directory and Node alone cannot check a workspace with linked packages, native tools, generated
outputs, temporary Git repositories or loopback tests. Mounting an installed checkout also mounts unreviewed
ignored inputs. An install in an agent turn could run lifecycle scripts, use credentials or resolve new code.
Even the public sources can trigger conservative credential checks, for example when testing authentication.

## Decision

Keep isolated stage selection and the original direct Node action policy. Add a separate trusted operator
step per project for npm. Bind the committed lock, manifests and optional Node selector to a digest of a
fresh offline dependency archive and a separate digest of individually mounted tools and libraries. Include
npm, package links and explicitly verified native additions, never the install cache or existing dependency
directories. The server does not install packages. Neither a project nor a model can create this profile
through a pipeline. Require explicit approval of exact public source hashes for narrow name or credential
heuristic exceptions and PNG assets. Keep those files immutable. Never exempt copy or ignore rules or
allow a link in the project tree.

Only accept project argv for the two supported npm scripts, including restricted environment unsets. Run
each in a new bounded mount, process and network namespace. Allow a disposable writable tree, local
loopback and a small toolchain there, not in the provider process. Allow an explicit TypeScript build for
fresh test inputs. Leave nothing for the next action. Pin the profile in admission, review, command logs and
gate snapshots. Keep authoritative pre-commit checks, committed gates, approval and publication separate.

## Consequences

The operator must trust the provisioning machine, installation, reviewed manifests, package sources, native
addons and approved public bytes. Hashes prevent substitution; they do not establish trust. Updating these
inputs can invalidate a run. This costs storage, repeated builds and a larger isolation budget. It does not
make every npm package, external service or editor integration available. See [setup](../native-coding.md).
