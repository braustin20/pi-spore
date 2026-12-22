import { defineInterface } from "@pi-spore/module-api";
import type { CreateWorkspaceResponse } from "@pi-spore/shared";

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

export interface PrerequisitePath extends Omit<ResultBinding, "workspaceId"> {
  /** Exact agreed members, including those from outside versions. */
  bindings: readonly ResultBinding[];
  /** Uncarded workspace blockers explicitly bound to their published PRs. */
  publishedWorkspaces?: readonly string[];
  /** Reject unused bindings when the caller supplies only this member's path. */
  exact?: boolean;
}

export type CreatedCheckout = Pick<CreateWorkspaceResponse, "workspace" | "warnings">;

type PathResult = { status: "empty" } | { status: "held" | "unsupported"; reason: string };

export interface SupervisionEvidence {
  preflight(path: PrerequisitePath, linkedRoot?: string): Promise<PathResult | { status: "ready" }>;
  verifyCreated(
    path: PrerequisitePath,
    created: CreatedCheckout,
  ): Promise<
    | PathResult
    | {
        status: "verified";
        /** Re-read accepted artifacts after other asynchronous work. */
        assertCurrent(): Promise<void>;
        /** Recheck local links, decisions and file change stamps inside the delivery transaction. */
        assertBindings(): void;
      }
  >;
  /** Only for trusted server-resolved bindings. Reuse the key for retries, never for a new result. */
  submit(binding: ResultBinding, path: string, key: string): Promise<ResultReceipt>;
  submission(binding: ResultBinding): ResultReceipt | undefined;
  verifyAcceptance(
    binding: ResultBinding,
  ): Promise<({ ok: true } & ResultReceipt) | { ok: false; reason: string }>;
}

export const SupervisionEvidenceKey = defineInterface<SupervisionEvidence>(
  "supervision-evidence",
  "results",
);
