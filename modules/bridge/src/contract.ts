import type { ProjectCall } from "@pi-spore/mod-attention/server";
import type { PrDecline } from "@pi-spore/mod-pipelines/server";
import { type BridgeCaller, defineInterface } from "@pi-spore/module-api";
import type {
  Approval,
  OpenWorkspacePrRequest,
  PlanCoverage,
  PrState,
  PublicationFeedbackReview,
  PublicationInspection,
  PullRequest,
  ResultReceipt,
  SupervisionApprovalReceipt,
} from "@pi-spore/shared";

export interface CachedPr {
  number: number;
  state: PrState;
  stale: boolean;
  checkedAt: number;
}

export type CachedPrReader = (workspaceId: string) => CachedPr | undefined;

export interface DeclinedPr extends PrDecline {
  headId: string | null;
}

/** What other modules set on the bridge. */
export interface Bridge {
  setCachedPrReader(read: CachedPrReader): void;
  setPrDeclineReader(read: (workspaceId: string) => DeclinedPr | undefined): void;
  /** Only the requesting ordinary chat, with no new approval pending. Not consent to edit. */
  declinedPr(caller: BridgeCaller): Promise<DeclinedPr | undefined>;
  setCoverageReader(read: (caller: BridgeCaller) => Promise<PlanCoverage>): void;
  setFeedbackReviewer(
    review: (
      caller: BridgeCaller,
      request: PublicationFeedbackReview,
      key: string,
    ) => Promise<void>,
  ): void;
  setSupervisionRequester(
    request: (
      caller: BridgeCaller,
      versionId: string,
      key: string,
    ) => Promise<SupervisionApprovalReceipt>,
  ): void;
  setResultSubmitter(
    submit: (caller: BridgeCaller, path: string, key: string) => Promise<ResultReceipt>,
  ): void;
  isSupervised(caller: BridgeCaller): Promise<boolean>;
  /**
   * Sets how `POST /api/bridge/workspace/pr` files a `workspace-pr` approval. The github-pr module sets it, so the
   * bridge does not depend on it. At most one requester; without one the route answers 422 `not_supported`.
   */
  setPrRequester(
    request: (caller: BridgeCaller, request: OpenWorkspacePrRequest) => Promise<Approval>,
    delegated: {
      bound(workspaceId: string): boolean;
      publish(
        caller: BridgeCaller,
        inspection: PublicationInspection,
        operation: "create" | "update",
        call: ProjectCall,
      ): Promise<Pick<PullRequest, "url" | "number" | "headId">>;
    },
  ): void;
}

export const BridgeKey = defineInterface<Bridge>("bridge", "bridge");
