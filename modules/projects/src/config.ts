import type { Settings, SettingsOverride } from "@pi-spore/module-api";
import type { ProjectConfigView, ProjectTrait, SettingEntry } from "@pi-spore/shared";
import type { ProjectSettings } from "./settings.js";

/**
 * Resolves the worktree settings of a project (R17.2): defaults, then values detected from traits, then the
 * files. Each value carries its source, its schema, and its default.
 */
export async function resolveConfig(
  settings: Settings,
  keys: ProjectSettings,
  projectPath: string,
  traits: readonly ProjectTrait[],
  traitCopy: (traitId: string) => readonly string[] | undefined,
  override?: SettingsOverride,
): Promise<ProjectConfigView & { settings: SettingEntry[]; entries: SettingEntry[] }> {
  const copy = [...new Set(traits.flatMap((trait) => traitCopy(trait.id) ?? []))];
  const resolved = await settings.resolve({
    projectPath,
    ...(copy.length > 0 ? { detected: { [keys.worktreeCopy.key]: copy } } : {}),
    ...(override ? { override } : {}),
  });
  const entries = resolved.entries();
  const own = new Set([keys.worktreeCopy.key, keys.branchPrefix.key]);
  return {
    worktreeCopy: resolved.get(keys.worktreeCopy),
    branchPrefix: resolved.get(keys.branchPrefix),
    settings: entries.filter((entry) => own.has(entry.key)),
    entries,
  };
}
