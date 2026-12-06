import type { Settings } from "@pi-spore/module-api";
import Type from "typebox";

/** Declares the settings this module owns (R17). A workspace's own `archiveOnMerge` beats this one. */
export function declareWorkspaceSettings(settings: Settings) {
  return {
    archiveOnMerge: settings.declare({
      key: "workspaces.archiveOnMerge",
      schema: Type.Boolean({
        title: "Archive on merge",
        description:
          "Archive a workspace automatically after its pull request is merged. Changes Git can see (uncommitted or untracked files) or a running chat stop it and leave a note instead. Archiving removes the workspace copy, including ignored files such as .env or build output. A workspace's own setting wins over this one.",
      }),
      default: true,
      scope: "global",
    }),
  };
}
