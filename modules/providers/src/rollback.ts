import { realpath, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { ApiError } from "@pi-spore/module-api";
import type { ProviderApply, ProviderApplyFile } from "@pi-spore/shared";
import { errnoOf, readBytes, sha256Of, writeAtomic } from "./pi-config.js";

/**
 * Rollback (ADR 0205, decision 8), one user action: every file an apply and its route wrote goes back to the bytes
 * from before it, byte for byte. `failed` is included on purpose: such an apply still has its backups, and its
 * message says pi-spore left a file as it was.
 */
export async function rollbackApply(apply: ProviderApply): Promise<string> {
  if (apply.state !== "applied" && apply.state !== "failed") {
    throw new ApiError(
      409,
      "apply_not_rollbackable",
      `Apply ${apply.id} is ${apply.state}, so there is nothing to roll back`,
    );
  }
  /** The bytes pi-spore kept for one file, or an error that names the backup it could not read. */
  const backupOf = async (file: ProviderApplyFile, name: string): Promise<Buffer> => {
    const path = join(file.backupDir, name);
    const bytes = await readBytes(path).catch(() => null);
    if (bytes === null) {
      throw new ApiError(
        409,
        "apply_backup_missing",
        `pi-spore has no ${name} bytes at ${path}, so it cannot restore ${file.path}`,
      );
    }
    return bytes;
  };

  // Every file is checked before any is written, so a refusal leaves all of them alone. A file that already holds
  // its bytes from before the apply was restored by an earlier pass of this rollback, so a rollback that stopped
  // halfway can still finish rather than blaming its own restore for the change.
  const restore: { file: ProviderApplyFile; bytes: Buffer | null }[] = [];
  const done: string[] = [];
  for (const file of apply.files) {
    const after = await backupOf(file, file.afterName);
    const was = file.existed ? await backupOf(file, file.beforeName) : null;
    const now = await readBytes(file.path);
    if (sha256Of(now) === sha256Of(was)) {
      done.push(`${file.path} is already back to its bytes before the apply`);
      continue;
    }
    if (sha256Of(now) !== sha256Of(after)) {
      throw new ApiError(
        409,
        "provider_file_changed",
        `${file.path} changed since apply ${apply.id} wrote it, so pi-spore restored nothing: undo that edit, roll back the newer apply first if the change was pi-spore's own, or make a new apply`,
      );
    }
    restore.push({ file, bytes: was });
  }

  try {
    // The route's file first, so `spore/auto` stops routing before the provider registration goes away.
    for (const { file, bytes } of restore.toReversed()) {
      if (bytes === null) {
        await unlink(file.path);
        done.push(`${file.path} is removed again, as it did not exist before`);
        continue;
      }
      // A dotfile manager can keep the file as a link. Write the file it points to, so the link stays.
      const path = await realpath(file.path);
      await writeAtomic(path, bytes, (await stat(path)).mode & 0o777);
      done.push(`${file.path} is back to its bytes before the apply`);
    }
  } catch (error) {
    // Some files are back and one is not: say which, and say how to finish. The retry skips what is already restored.
    throw new ApiError(
      500,
      "rollback_incomplete",
      `${done.length === 0 ? "Nothing was restored" : done.join("; ")}; pi-spore could not finish rolling back apply ${apply.id}${errnoOf(error)}: make that folder writable and roll it back again`,
    );
  }
  return `Rolled back ${apply.provider}/${apply.model}: ${done.join("; ")} (apply ${apply.id}).`;
}
