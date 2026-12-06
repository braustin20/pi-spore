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
          "Archive a workspace automatically after its pull request is merged. Uncommitted work or a running chat stops it and leaves a note instead. A workspace's own setting wins over this one.",
      }),
      default: true,
      scope: "global",
    }),
  };
}
