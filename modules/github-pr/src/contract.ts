import type { DeclinedPr } from "@pi-spore/mod-bridge/server";
import { type BridgeCaller, defineInterface } from "@pi-spore/module-api";
import type { PublicationInspection, PullRequest } from "@pi-spore/shared";

export type MergeProof =
  | { ok: true; number: number; url: string; line: string; base: string; mergeOid: string }
  | { ok: false; reason: string };

export type CheckPublication = (
  caller: BridgeCaller,
  target: { projectId: string; repository: string; base: string; line: string },
) => Promise<
  | {
      reference: string;
      generation: number;
      ticket: number;
      update?: { runId: string; digest: string; nonblocking?: string; routineBots?: string };
      recheck(): void;
      requireRun(runId: string): void;
    }
  | undefined
>;

export type PublicationAssessment = { checks?: string } & (
  | { state: "hold" | "pending"; reason: string }
  | { state: "triage"; digest: string; feedback: PublicationFeedback[] }
  | {
      state: "routine";
      digest: string;
      number: number;
      headId: string;
      failed: { name: string; required: boolean }[];
      bots: PublicationFeedback[];
    }
  | { state: "ready"; number: number; headId: string }
  | { state: "merged"; number: number; headId: string; mergeOid: string }
);

export interface PublicationFeedback {
  kind: "comment" | "review" | "inline";
  bot: boolean;
  body: string;
  url: string;
}

export interface PublicationTarget {
  workspaceId: string;
  agentId: string;
  reference: string;
  repository: string;
  base: string;
  line: string;
  nonblocking?: string;
  routineBots?: string;
}

export interface PullRequests {
  publicationRepository(projectId: string, bases: string[]): Promise<string | undefined>;
  /** Fresh evidence only, never authority. Only the assigned chat can attest to a nonblocking digest. */
  assessPublication(target: PublicationTarget): Promise<PublicationAssessment>;
  mergePublication(target: PublicationTarget, recheck: () => void): Promise<PublicationAssessment>;
  reconcileMerge(workspaceId: string): Promise<PublicationAssessment>;
  watchLimits: { maxTries: number; minInterval: number; maxInterval: number };
  publicationStatus(workspaceId: string):
    | {
        busy: boolean;
        published: boolean;
        runId: string;
        head: string | null;
        number: number | null;
        mergeSubmittedAt: number | null;
        mergeOid: string | null;
      }
    | undefined;
  setPublicationAuthority(
    check: CheckPublication,
    assigned: (workspaceId: string) => string | undefined,
  ): void;
  publicationHeld(workspaceId: string): boolean;
  publicationHold(
    workspaceId: string,
  ): { issueId: string; detail: string; unsentOpening: boolean } | undefined;
  recheckOpening(
    target: PublicationTarget,
    issueId: string,
    reviewOf?: string,
  ): Promise<{ recheck(): void } | { runId: string; release(): void } | undefined>;
  unreconciledPublications(): {
    workspaceId: string;
    at: number;
    detail: string;
  }[];
  ownsOpen(workspaceId: string): boolean;
  /** Undefined without delegation. Never fall back on denial. Recheck immediately before dispatch. */
  publicationAuthority: CheckPublication;
  preflightPublication(
    caller: BridgeCaller,
    inspection: PublicationInspection,
  ): Promise<{
    reference: string;
    generation: number;
    ticket: number;
    runId: string;
    proposal: Readonly<PublicationInspection>;
  }>;
  onChange(listener: (workspaceId: string) => void): void;
  storedState(workspaceId: string): PullRequest["state"] | undefined;
  /** The workspace's decline still applies while a replacement proposal awaits approval. */
  declined(workspaceId: string): DeclinedPr | undefined;
  waitingForUser(workspaceId: string): boolean;
  /** The workspace's last observed open PR, not proof of a merge. */
  storedOpen(workspaceId: string): PullRequest | undefined;
  /**
   * Pushes the workspace's line and opens a PR from it to `base`, as `POST /api/github-pr/workspaces/:id/publish`
   * does, with the same errors (409 workspace_not_active, 422 not_supported, 409 pr_exists, 422 gh_failed). It never
   * merges and never turns on auto-merge.
   */
  open(
    workspaceId: string,
    request: { title: string; body: string; base: string; draft?: boolean },
  ): Promise<PullRequest>;
  /** Recheck a published PR against GitHub. A caller's expected base is an additional constraint. */
  verifyMerge(binding: {
    projectId: string;
    workspaceId: string;
    base?: string;
  }): Promise<MergeProof>;
}

export const PullRequestsKey = defineInterface<PullRequests>("github-pr", "pull-requests");
