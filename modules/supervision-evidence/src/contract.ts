import { defineInterface } from "@pi-spore/module-api";

export interface ResultBinding {
  projectId: string;
  versionId: string;
  cardId: string;
  workspaceId: string;
}

export interface ResultReceipt {
  approvalId: string;
  version: number;
}

export interface SupervisionEvidence {
  /** Only for trusted server-resolved bindings. Reuse the key for retries, never for a new result. */
  submit(binding: ResultBinding, path: string, key: string): Promise<ResultReceipt>;
  verifyAcceptance(
    binding: ResultBinding,
  ): Promise<({ ok: true } & ResultReceipt) | { ok: false; reason: string }>;
}

export const SupervisionEvidenceKey = defineInterface<SupervisionEvidence>(
  "supervision-evidence",
  "results",
);
