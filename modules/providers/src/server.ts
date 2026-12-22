import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerModule, StartupReads } from "@pi-spore/module-api";

interface ApplyFile {
  path: string;
  existed: boolean;
  backupDir: string;
  beforeName: string;
  afterName: string;
}

function bytes(path: string) {
  try {
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function fileState(file: ApplyFile) {
  const current = bytes(file.path);
  if (!current) return file.existed ? undefined : "before";
  if (file.existed && bytes(join(file.backupDir, file.beforeName))?.equals(current))
    return "before";
  if (bytes(join(file.backupDir, file.afterName))?.equals(current)) return "after";
  return undefined;
}

export function providerApplyBlocker({ store, hasTable }: StartupReads): string | undefined {
  if (!hasTable("providers_applies")) return undefined;
  if (
    store.get(`SELECT 1 FROM providers_applies
      WHERE state NOT IN ('applied', 'restored', 'failed', 'rolled_back')`)
  )
    return "apply";

  // Rollback restored routing before Pi and marked the row only after both writes.
  for (const row of store.all<{ files: string }>(
    `SELECT files FROM providers_applies WHERE state IN ('applied', 'failed') AND json_array_length(files) > 1`,
  )) {
    const states = (JSON.parse(row.files) as ApplyFile[]).map(fileState);
    if (states.includes("before") && states.includes("after")) return "partial rollback";
  }
  return undefined;
}

const MIGRATIONS = [
  `CREATE TABLE providers_probes (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    manifest_path TEXT NOT NULL,
    manifest_id TEXT NOT NULL,
    model TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    checks TEXT NOT NULL
  )`,
  `CREATE TABLE providers_applies (
    id TEXT PRIMARY KEY,
    approval_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    probe_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    files TEXT NOT NULL,
    message TEXT NOT NULL
  )`,
  "ALTER TABLE providers_applies ADD COLUMN routed_at INTEGER",
  "ALTER TABLE providers_applies ADD COLUMN rolled_back_at INTEGER",
];

export const providersModule: ServerModule = {
  id: "providers",
  requires: [],
  core: false,
  setup(host) {
    host.store.migrate("providers", MIGRATIONS);
  },
};
