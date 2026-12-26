import type { DeclinedPr } from "@pi-spore/mod-bridge/server";
import { defineInterface } from "@pi-spore/module-api";
import type { PullRequest, TaskPrDecision } from "@pi-spore/shared";

export interface TaskPrClaim {
  approvalId: string;
  version: string;
  requesterId: string;
  plannerId: string;
  grantId: string;
  workspaceId: string;
  runId?: string;
  repository: string;
  pushDestination: string;
  line: string;
  headId: string;
  base: string;
  baseOid: string;
  title: string;
  body: string;
  digest: string;
  decision: TaskPrDecision["level"];
}

export interface PullRequests {
  /** The workspace's decline still applies while a replacement proposal awaits approval. */
  declined(workspaceId: string): DeclinedPr | undefined;
  /**
   * Pushes the workspace's line and opens a PR from it to `base`, as `POST /api/github-pr/workspaces/:id/publish`
   * does, with the same errors (409 workspace_not_active, 422 not_supported, 409 pr_exists, 422 gh_failed). It never
   * merges and never turns on auto-merge.
   */
  open(
    workspaceId: string,
    request: { title: string; body: string; base: string; draft?: boolean },
  ): Promise<PullRequest>;
}

export const PullRequestsKey = defineInterface<PullRequests>("github-pr", "pull-requests");
