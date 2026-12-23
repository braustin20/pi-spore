import { isDeepStrictEqual } from "node:util";
import { AgentsKey } from "@pi-spore/mod-agents/server";
import { ArtifactsKey } from "@pi-spore/mod-artifacts/server";
import { ApprovalsKey } from "@pi-spore/mod-attention/server";
import { PullRequestsKey } from "@pi-spore/mod-github-pr/server";
import { CardsKey } from "@pi-spore/mod-kanban/server";
import { ProjectsKey } from "@pi-spore/mod-projects/server";
import { SupervisionKey } from "@pi-spore/mod-supervision/server";
import { WorkspacesKey } from "@pi-spore/mod-workspaces/server";
import { ApiError, type ServerModule } from "@pi-spore/module-api";
import { NON_CODE_APPROVAL, NonCodeSubject } from "@pi-spore/shared";
import {
  type CreatedCheckout,
  type PrerequisitePath,
  type ResultBinding,
  type ResultReceipt,
  type SupervisionEvidence,
  SupervisionEvidenceKey,
} from "./contract.js";
import { resolvePath } from "./paths.js";

export * from "./contract.js";

const MIGRATIONS = [
  `CREATE TABLE supervision_evidence_results (
    approvalId TEXT PRIMARY KEY,
    callKey TEXT NOT NULL UNIQUE,
    projectId TEXT NOT NULL,
    cardId TEXT NOT NULL,
    versionId TEXT NOT NULL,
    workspaceId TEXT NOT NULL,
    version INTEGER NOT NULL,
    path TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    decision TEXT,
    UNIQUE (projectId, cardId, version)
  )`,
];

interface Result extends ResultBinding, ResultReceipt {
  path: string;
  fingerprint: string;
  decision: "accepted" | "returned" | null;
}

const matches = (row: Result, binding: ResultBinding) =>
  row.projectId === binding.projectId &&
  row.cardId === binding.cardId &&
  row.versionId === binding.versionId &&
  row.workspaceId === binding.workspaceId;
const receipt = ({ approvalId, version }: ResultReceipt) => ({ approvalId, version });
const stale = () =>
  new ApiError(409, "result_changed", "This result changed. Review the new version.");

export const supervisionEvidenceModule: ServerModule = {
  id: "supervision-evidence",
  core: false,
  requires: [
    "agents",
    "artifacts",
    "attention",
    "github-pr",
    "kanban",
    "projects",
    "supervision",
    "workspaces",
  ],
  setup(host) {
    const { store } = host;
    store.migrate("supervision-evidence", MIGRATIONS);
    const agents = host.use(AgentsKey);
    const artifacts = host.use(ArtifactsKey);
    const approvals = host.use(ApprovalsKey);
    const prs = host.use(PullRequestsKey);
    const cards = host.use(CardsKey);
    const projects = host.use(ProjectsKey);
    const supervision = host.use(SupervisionKey);
    const workspaces = host.use(WorkspacesKey);

    const latest = ({ projectId, cardId }: ResultBinding) =>
      store.get<Result>(
        `SELECT * FROM supervision_evidence_results WHERE projectId = ? AND cardId = ?
         ORDER BY version DESC LIMIT 1`,
        projectId,
        cardId,
      );

    // Projects.get can return a row removed during trait detection or the subsequent file read.
    let removals = 0;
    projects.addRemovalGuard(() => {
      removals++;
    });

    async function resolve(binding: ResultBinding, path: string) {
      const { projectId, versionId, cardId, workspaceId } = binding;
      for (;;) {
        const before = removals;
        const project = await projects.get(projectId);
        const file = await artifacts.readWorkspaceText(workspaceId, path);
        if (before !== removals) continue;

        const { draft, current } = supervision.review(project, { versionId });
        const member = draft.members.find((m) => m.cardId === cardId);
        if (member?.result.kind !== "non-code")
          throw new ApiError(
            422,
            "not_non_code",
            "This version has no non-code result for the card",
          );
        const live = current.find((m) => m.cardId === cardId);
        if (
          live?.facts?.workspaceId !== workspaceId ||
          live.changes.includes("scope") ||
          live.changes.includes("target") ||
          workspaces.get(workspaceId).projectId !== projectId
        )
          throw stale();
        return file;
      }
    }

    function currentResult(id: string) {
      const row = store.get<Result>(
        "SELECT * FROM supervision_evidence_results WHERE approvalId = ?",
        id,
      );
      if (!row || latest(row)?.approvalId !== id) throw stale();
      return row;
    }

    async function read(row: Result) {
      const file = await resolve(row, row.path).catch(() => {
        throw stale();
      });
      if (file.fingerprint !== row.fingerprint || latest(row)?.approvalId !== row.approvalId)
        throw stale();
      return file;
    }

    async function checkAcceptance(binding: ResultBinding) {
      const row = latest(binding);
      if (!row || !matches(row, binding))
        return { ok: false as const, reason: "No matching submission" };
      if (row.decision !== "accepted")
        return {
          ok: false as const,
          reason: row.decision ? "Result returned" : "Awaiting Home acceptance",
        };
      try {
        const { isCurrent } = await read(row);
        return { ok: true as const, ...receipt(row), isCurrent };
      } catch {
        return { ok: false as const, reason: "The accepted result changed or is unavailable" };
      }
    }

    approvals.register({
      kind: NON_CODE_APPROVAL,
      subject: NonCodeSubject,
      async approve(subject, approval) {
        if (!isDeepStrictEqual(subject, approval.subject))
          throw new ApiError(422, "result_edited", "The result cannot be changed on approval");
        const row = currentResult(approval.id);
        await read(row);
        return `Accepted non-code result version ${row.version}.`;
      },
      decided(_subject, approval, approved) {
        if (approved) currentResult(approval.id);
        store.run(
          "UPDATE supervision_evidence_results SET decision = ? WHERE approvalId = ?",
          approved ? "accepted" : "returned",
          approval.id,
        );
      },
    });

    async function checkPath(
      path: PrerequisitePath,
      created?: CreatedCheckout,
      linkedRoot?: string,
    ): ReturnType<SupervisionEvidence["verifyCreated"]> {
      const held = (reason: string) => ({ status: "held" as const, reason });
      try {
        const before = removals;
        const project = await projects.get(path.projectId);
        const resolve = () =>
          resolvePath({ cards, supervision, workspaces }, project, path, created, linkedRoot);
        const { merges, acceptances } = resolve();
        if (merges.size) {
          const provider = projects.vcsFor(project);
          if (!provider.verifyCheckout)
            return {
              status: "unsupported",
              reason: `${project.vcs} cannot verify checkout history`,
            };
          const records: string[] = [];
          for (const binding of merges.values()) {
            const proof = await prs.verifyMerge(binding);
            if (!proof.ok) return held(`Workspace ${binding.workspaceId}: ${proof.reason}`);
            records.push(proof.mergeOid);
          }
          if (created) {
            const proof = await provider.verifyCheckout(
              created.workspace,
              records,
              created.warnings,
            );
            if (!proof.ok) return held(proof.reason);
          }
        }
        const accepted = new Map<ResultBinding, { approvalId: string; isCurrent(): boolean }>();
        for (const binding of acceptances) {
          const proof = await checkAcceptance(binding);
          if (!proof.ok) return held(`Card ${binding.cardId}: ${proof.reason}`);
          accepted.set(binding, proof);
        }
        if (before !== removals) return checkPath(path, created, linkedRoot);
        if (!merges.size && !acceptances.length) return { status: "empty" };
        function assertBindings() {
          if (before !== removals) throw new Error("Project registration changed");
          resolve();
          for (const [binding, proof] of accepted) {
            const row = latest(binding);
            if (
              row?.approvalId !== proof.approvalId ||
              row.decision !== "accepted" ||
              !proof.isCurrent()
            )
              throw new Error(`Submission changed for card ${binding.cardId}`);
          }
        }
        async function assertCurrent() {
          for (const [binding, { approvalId }] of accepted) {
            const proof = await evidence.verifyAcceptance(binding);
            if (!proof.ok || proof.approvalId !== approvalId)
              throw new Error(`Submission changed for card ${binding.cardId}`);
          }
          assertBindings();
        }
        assertBindings();
        return { status: "verified", assertCurrent, assertBindings };
      } catch (error) {
        return held((error as Error).message);
      }
    }

    const evidence: SupervisionEvidence = {
      async preflight(path, linkedRoot) {
        const result = await checkPath(path, undefined, linkedRoot);
        return result.status === "verified" ? { status: "ready" } : result;
      },
      verifyCreated: checkPath,
      async submit(binding, path, key, prepare) {
        const replay = () => {
          const prior = store.get<Result>(
            "SELECT * FROM supervision_evidence_results WHERE callKey = ?",
            key,
          );
          if (!prior) return;
          if (!matches(prior, binding) || prior.path !== path)
            throw new ApiError(422, "idempotency_mismatch", "This submission key was already used");
          return receipt(prior);
        };
        const prior = replay();
        if (prior) return prior;
        const { projectId, cardId, versionId, workspaceId } = binding;
        const version = (latest(binding)?.version ?? 0) + 1;
        const recheck = await prepare?.();
        const { fingerprint, isCurrent } = await resolve(binding, path);
        return store.transaction(() => {
          const retry = replay();
          if (retry) return retry;
          recheck?.();
          if (!isCurrent() || (latest(binding)?.version ?? 0) >= version) throw stale();
          const worker = agents
            .inWorkspace(workspaceId)
            .find((a) => a.kind === "worker" && a.active);
          if (!worker)
            throw new ApiError(409, "no_worker", "The workspace needs an active worker chat");
          const approval = approvals.file(
            { agentId: worker.id, workspaceId },
            {
              kind: NON_CODE_APPROVAL,
              title: `Review non-code result: ${cards.get(cardId).title}`,
              reason: "Accepting counts this version toward dependent work.",
              subject: { fileName: path.slice(path.lastIndexOf("/") + 1), version },
            },
          );
          store.run(
            `INSERT INTO supervision_evidence_results
             (approvalId, callKey, projectId, cardId, versionId, workspaceId, version, path, fingerprint)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            approval.id,
            key,
            projectId,
            cardId,
            versionId,
            workspaceId,
            version,
            path,
            fingerprint,
          );
          return { approvalId: approval.id, version };
        });
      },
      submission(binding) {
        const row = latest(binding);
        if (row && matches(row, binding))
          return { ...receipt(row), returned: row.decision === "returned" };
      },
      async verifyAcceptance(binding) {
        const proof = await checkAcceptance(binding);
        return proof.ok ? { ok: true, ...receipt(proof) } : proof;
      },
    };
    host.provide(SupervisionEvidenceKey, evidence);

    host.routes.get("/results/:id", async (c) => {
      const { bytes } = await read(currentResult(c.req.param("id")));
      return c.body(new Uint8Array(bytes), 200, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
      });
    });
  },
};
