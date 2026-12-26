import { defineInterface } from "./manifest.js";

export type GitPushGuard = (
  cwd: string,
  line: string,
  repository: () => Promise<string | undefined>,
) => Promise<() => void>;

export interface GitPublication {
  guardPush(guard: GitPushGuard): void;
  /** Keep automatic pushes blocked even if the PR module is disabled at restart. */
  holdUpdates(repository: string, line: string, held: boolean): void;
  inspect(
    cwd: string,
    base: string,
    line?: string,
    ancestor?: string,
  ): Promise<{
    repository: string;
    baseOid: string;
    postedHead?: string;
    pushNew(head: string): Promise<void>;
    fastForward(head: string): Promise<{ diff: string; push(): Promise<void> }>;
  }>;
}

export const GitPublicationKey = defineInterface<GitPublication>("vcs-git", "publication");
