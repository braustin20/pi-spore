import { ChangeComparison, parseJsonBody } from "@pi-spore/shared";
import Type, { type Static } from "typebox";
import type { PrConflictTarget } from "./contract.js";

export const LegacyConflictBinding = Type.Object(
  {
    runId: Type.String({ minLength: 1 }),
    approvalId: Type.String({ minLength: 1 }),
    brief: Type.String(),
    projectId: Type.String({ minLength: 1 }),
    workspaceId: Type.String({ minLength: 1 }),
    fingerprint: Type.String({ minLength: 1 }),
    branch: Type.String({ minLength: 1 }),
    base: Type.String({ minLength: 1 }),
    prNumber: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    prUrl: Type.String({ minLength: 1 }),
    headOid: ChangeComparison.properties.from,
    baseOid: ChangeComparison.properties.from,
    workspaceCreatedAt: Type.Integer({ minimum: 1 }),
    identityMigrationAt: Type.Integer({ minimum: 2 }),
  },
  { additionalProperties: false },
);

export type LegacyConflictBinding = Static<typeof LegacyConflictBinding>;

export function decodeLegacyConflictBinding(value: string): LegacyConflictBinding {
  return parseJsonBody(LegacyConflictBinding, value, "legacy conflict binding");
}

export function legacyConflictTarget(binding: LegacyConflictBinding): PrConflictTarget {
  return {
    number: binding.prNumber,
    base: binding.base,
    baseOid: binding.baseOid,
    headOid: binding.headOid,
    url: binding.prUrl,
    line: binding.branch,
    ownerId: binding.workspaceId,
    workspaceId: binding.workspaceId,
    workerLine: binding.branch,
  };
}
