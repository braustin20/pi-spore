import type { ServerModule, StartupReads } from "@pi-spore/module-api";

export function providerApplyBlocker({ store, hasTable }: StartupReads): string | undefined {
  // Probes were stored only after completion. Routes kept their approval open through the file write.
  if (
    hasTable("providers_applies") &&
    store.get(`SELECT 1 FROM providers_applies
      WHERE state NOT IN ('applied', 'restored', 'failed', 'rolled_back')`)
  )
    return "apply";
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
