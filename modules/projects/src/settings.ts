import type { Settings } from "@pi-spore/module-api";
import Type from "typebox";

export const DEFAULT_RETENTION_DAYS = 30;
export const DEFAULT_BRANCH_PREFIX = "spore";

/** Declares the settings this module owns. Other modules declare theirs in their own setup. */
export function declareSettings(settings: Settings) {
  // The router extension reads these sections of settings.json itself.
  settings.reserve("global", "router");
  settings.reserve("global", "tiers");
  // Leave obsolete settings on disk even when the history module is disabled.
  settings.reserve("global", "hermes");
  return {
    retentionDays: settings.declare({
      key: "retention.days",
      schema: Type.Integer({
        minimum: 0,
        title: "Retention period",
        description:
          "Days pi-spore keeps the data of finished work, such as archived workspaces and closed chats, before the cleanup deletes it. 0 turns this cleanup off. Model-call records follow their own settings. The cleanup runs after startup and once a day.",
      }),
      default: DEFAULT_RETENTION_DAYS,
      scope: "global",
    }),
    worktreeCopy: settings.declare({
      key: "worktree.copy",
      schema: Type.Array(Type.String({ minLength: 1 }), {
        title: "Files to copy",
        description:
          "Patterns for gitignored files that a new workspace copy gets from the main checkout, such as .env or Unity's Library. Paths are relative to the project root and must stay inside it. The copy step does not inspect file contents, but agents in the workspace can still read the copies, such as .env.",
      }),
      default: [] as string[],
      scope: "project",
    }),
    branchPrefix: settings.declare({
      key: "worktree.branch_prefix",
      schema: Type.String({
        pattern: "^[a-zA-Z0-9._-]+$",
        title: "Branch prefix",
        description:
          "Start of the name of each git branch pi-spore creates for a new workspace, as in spore/fix-login-1a2b. Letters, digits, dots, underscores, and hyphens only.",
      }),
      default: DEFAULT_BRANCH_PREFIX,
      scope: "project",
    }),
  };
}

export type ProjectSettings = ReturnType<typeof declareSettings>;
