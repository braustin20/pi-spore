import { ApiError, type Store } from "@pi-spore/module-api";
import Type, { type Static } from "typebox";
import type { DispatchPlan, DispatchSlot } from "./contract.js";

export const MIGRATIONS = [
  `CREATE TABLE supervision_dispatch_grants (
    reference TEXT PRIMARY KEY,
    active INTEGER NOT NULL,
    authorization TEXT NOT NULL
  )`,
  `CREATE TABLE supervision_dispatch_claims (
    reference TEXT PRIMARY KEY,
    grantHash TEXT NOT NULL,
    cardId TEXT NOT NULL UNIQUE,
    versionId TEXT NOT NULL,
    slot INTEGER NOT NULL,
    workspaceId TEXT NOT NULL UNIQUE,
    setup TEXT,
    chatId TEXT,
    deliveryId TEXT,
    UNIQUE (versionId, slot)
  )`,
  `CREATE TABLE supervision_dispatch_runs (
    runId TEXT PRIMARY KEY,
    grantHash TEXT NOT NULL
  )`,
  `
  CREATE TABLE supervision_dispatch_plans (
    versionId TEXT PRIMARY KEY,
    projectId TEXT NOT NULL,
    activeLimit INTEGER NOT NULL CHECK (activeLimit > 0),
    state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'paused', 'ended')),
    generation INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE supervision_dispatch_members (
    reference TEXT PRIMARY KEY REFERENCES supervision_dispatch_grants,
    versionId TEXT NOT NULL REFERENCES supervision_dispatch_plans,
    cardId TEXT NOT NULL,
    grantHash TEXT NOT NULL,
    position INTEGER NOT NULL,
    UNIQUE (versionId, cardId),
    UNIQUE (versionId, position)
  );
  ALTER TABLE supervision_dispatch_claims RENAME TO old_dispatch_claims;
  CREATE TABLE supervision_dispatch_claims (
    reference TEXT PRIMARY KEY,
    grantHash TEXT NOT NULL,
    cardId TEXT NOT NULL UNIQUE,
    versionId TEXT NOT NULL,
    workspaceId TEXT NOT NULL UNIQUE,
    setup TEXT,
    chatId TEXT,
    deliveryId TEXT
  );
  INSERT INTO supervision_dispatch_claims
    SELECT reference, grantHash, cardId, versionId, workspaceId, setup, chatId, deliveryId
    FROM old_dispatch_claims;
  DROP TABLE old_dispatch_claims;
  CREATE TABLE supervision_dispatch_slots (
    ticket INTEGER PRIMARY KEY AUTOINCREMENT,
    reference TEXT NOT NULL UNIQUE REFERENCES supervision_dispatch_claims,
    state TEXT NOT NULL CHECK (state IN ('active', 'queued', 'waiting'))
  );
  INSERT INTO supervision_dispatch_slots (reference, state)
    SELECT reference, 'active' FROM supervision_dispatch_claims;
  `,
  `CREATE TABLE supervision_dispatch_manual (
    reference TEXT PRIMARY KEY REFERENCES supervision_dispatch_claims,
    deliveries TEXT NOT NULL,
    intent TEXT
  )`,
  `CREATE TABLE supervision_dispatch_exceptions (
    reference TEXT PRIMARY KEY REFERENCES supervision_dispatch_members,
    issueId TEXT NOT NULL,
    affected TEXT NOT NULL
  )`,
  `ALTER TABLE supervision_dispatch_exceptions RENAME TO old_dispatch_exceptions;
   CREATE TABLE supervision_dispatch_exceptions (
     reference TEXT NOT NULL REFERENCES supervision_dispatch_members,
     issueId TEXT NOT NULL,
     affected TEXT NOT NULL,
     PRIMARY KEY (reference, issueId)
   );
   INSERT INTO supervision_dispatch_exceptions SELECT * FROM old_dispatch_exceptions;
   DROP TABLE old_dispatch_exceptions`,
  `ALTER TABLE supervision_dispatch_exceptions ADD COLUMN cause TEXT;
   ALTER TABLE supervision_dispatch_exceptions ADD COLUMN observed INTEGER NOT NULL DEFAULT 0`,
  `CREATE TABLE supervision_dispatch_requests (
    approvalId TEXT PRIMARY KEY,
    projectId TEXT NOT NULL,
    versionId TEXT NOT NULL,
    agentId TEXT NOT NULL,
    workspaceId TEXT NOT NULL,
    callKey TEXT NOT NULL,
    UNIQUE (agentId, callKey)
  )`,
  `ALTER TABLE supervision_dispatch_slots ADD COLUMN lease INTEGER NOT NULL DEFAULT 1`,
  `CREATE TABLE supervision_dispatch_feedback (
     reference TEXT PRIMARY KEY REFERENCES supervision_dispatch_claims,
     data TEXT NOT NULL
   );
   CREATE TABLE supervision_dispatch_reviews (
     callKey TEXT PRIMARY KEY,
     reference TEXT NOT NULL REFERENCES supervision_dispatch_claims,
     digest TEXT NOT NULL,
     verdict TEXT NOT NULL
   )`,
  // Previously no user approval could include publication. Keep claims bound, but deny sends.
  `UPDATE supervision_dispatch_grants SET active = 0
   WHERE json_type(authorization, '$.publication') IS NOT NULL`,
  `CREATE TABLE supervision_dispatch_publication_returns (
    reference TEXT PRIMARY KEY REFERENCES supervision_dispatch_claims,
    deliveryId TEXT NOT NULL
  )`,
  `ALTER TABLE supervision_dispatch_publication_returns ADD COLUMN issueId TEXT;
   ALTER TABLE supervision_dispatch_publication_returns ADD COLUMN sourceRunId TEXT;
   ALTER TABLE supervision_dispatch_publication_returns ADD COLUMN runId TEXT;`,
];

export const Control = Type.Object(
  {
    versionId: Type.String({ pattern: "^\\S+$" }),
    generation: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    action: Type.Union([Type.Literal("pause"), Type.Literal("resume"), Type.Literal("end")]),
  },
  { additionalProperties: false },
);

export function planSlots(store: Store) {
  const plan = (versionId: string) =>
    store.get<DispatchPlan>(
      "SELECT * FROM supervision_dispatch_plans WHERE versionId = ?",
      versionId,
    );
  const slot = (reference: string) =>
    store.get<DispatchSlot>(
      "SELECT ticket, state FROM supervision_dispatch_slots WHERE reference = ?",
      reference,
    );

  // A queued return can keep its FIFO ticket across multiple active leases.
  const lease = (reference: string) =>
    store.get<DispatchSlot & { lease: number }>(
      "SELECT ticket, state, lease FROM supervision_dispatch_slots WHERE reference = ?",
      reference,
    );

  function control({ versionId, generation, action }: Static<typeof Control>) {
    return store.transaction(() => {
      const current = plan(versionId);
      if (!current)
        throw new ApiError(404, "plan_not_found", "No authorized plan for this version");
      if (
        current.generation !== generation ||
        current.state === "ended" ||
        (action === "pause" && current.state !== "active") ||
        (action === "resume" && current.state !== "paused")
      )
        throw new ApiError(409, "plan_changed", "Refresh the plan before changing its state");
      const state = action === "pause" ? "paused" : action === "resume" ? "active" : "ended";
      store.run(
        "UPDATE supervision_dispatch_plans SET state = ?, generation = generation + 1 WHERE versionId = ?",
        state,
        versionId,
      );
      return plan(versionId);
    });
  }

  function acquire({ versionId, activeLimit }: DispatchPlan, reference: string, ticket?: number) {
    const rows = store.all<DispatchSlot>(
      `SELECT ticket, state FROM supervision_dispatch_slots JOIN supervision_dispatch_claims USING (reference)
       WHERE versionId = ? ORDER BY ticket`,
      versionId,
    );
    if (rows.filter((r) => r.state === "active").length >= activeLimit)
      throw new Error("The plan has no free active slot");
    if (rows.find((r) => r.state === "queued")?.ticket !== ticket)
      throw new Error("An earlier return has priority");
    if (ticket === undefined)
      store.run(
        "INSERT INTO supervision_dispatch_slots (reference, state) VALUES (?, 'active')",
        reference,
      );
    else
      store.run(
        "UPDATE supervision_dispatch_slots SET state = 'active', lease = lease + 1 WHERE ticket = ?",
        ticket,
      );
  }

  function release(reference: string, ticket: number, keepTicket = false) {
    const action = keepTicket
      ? "UPDATE supervision_dispatch_slots SET state = 'waiting'"
      : "DELETE FROM supervision_dispatch_slots";
    return !!store.run(
      `${action} WHERE reference = ? AND ticket = ? AND state = 'active'
       AND EXISTS (SELECT 1 FROM supervision_dispatch_claims WHERE reference = ? AND deliveryId IS NOT NULL)`,
      reference,
      ticket,
      reference,
    ).changes;
  }

  function queueReturn(reference: string, eligible: boolean) {
    store.run(
      `INSERT INTO supervision_dispatch_slots (reference, state)
       SELECT reference, ? FROM supervision_dispatch_claims JOIN supervision_dispatch_plans USING (versionId)
       WHERE reference = ? AND deliveryId IS NOT NULL AND state != 'ended'
       ON CONFLICT(reference) DO UPDATE SET state = excluded.state WHERE state != 'active'`,
      eligible ? "queued" : "waiting",
      reference,
    );
  }

  function members(versionId: string) {
    return store.all<{ reference: string; cardId: string }>(
      "SELECT reference, cardId FROM supervision_dispatch_members WHERE versionId = ? ORDER BY position",
      versionId,
    );
  }

  function dropReturn(reference: string) {
    store.run(
      "DELETE FROM supervision_dispatch_slots WHERE reference = ? AND state != 'active'",
      reference,
    );
  }

  function exceptions(versionId: string, cardId: string) {
    return store.all<{
      reference: string;
      cardId: string;
      issueId: string;
      observed: number;
      cause: string | null;
    }>(
      `SELECT reference, cardId, issueId, observed, cause FROM supervision_dispatch_exceptions
       JOIN supervision_dispatch_members USING (reference) WHERE versionId = ?
       AND ? IN (SELECT value FROM json_each(affected)) ORDER BY cardId = ? DESC, position`,
      versionId,
      cardId,
      cardId,
    );
  }

  return {
    plan,
    control,
    slot,
    lease,
    acquire,
    release,
    queueReturn,
    members,
    dropReturn,
    exceptions,
  };
}
