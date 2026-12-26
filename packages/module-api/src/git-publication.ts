import { defineInterface } from "./manifest.js";

export type GitPushGuard = (
  cwd: string,
  line: string,
  repository: () => Promise<string | undefined>,
) => Promise<() => void>;

export interface GitPublication {
  guardPush(guard: GitPushGuard): void;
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
  }>;
}

export const GitPublicationKey = defineInterface<GitPublication>("vcs-git", "publication");
