import { realpath, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { ApiError } from "@pi-spore/module-api";
import type { ProviderApply, ProviderApplyFile } from "@pi-spore/shared";
import { readBytes, sha256Of, writeAtomic } from "./pi-config.js";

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

  // Every file is checked before any is written, so a refusal leaves all of them alone.
  const before: { file: ProviderApplyFile; bytes: Buffer | null }[] = [];
  for (const file of apply.files) {
    const after = await backupOf(file, file.afterName);
    const now = await readBytes(file.path);
    if (sha256Of(now) !== sha256Of(after)) {
      throw new ApiError(
        409,
        "provider_file_changed",
        `${file.path} changed since apply ${apply.id} wrote it, so pi-spore restored nothing: undo that edit or make a new apply`,
      );
    }
    before.push({ file, bytes: file.existed ? await backupOf(file, file.beforeName) : null });
  }

  const done: string[] = [];
  // The route's file first, so `spore/auto` stops routing before the provider registration goes away.
  for (const { file, bytes } of before.toReversed()) {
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
  return `Rolled back provider ${apply.provider}: ${done.join("; ")} (apply ${apply.id}).`;
}
