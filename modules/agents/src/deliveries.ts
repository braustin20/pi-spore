import type { JobRunner, Logger, StartupReads, StepOutcome, Store } from "@pi-spore/module-api";
import type { Workspace } from "@pi-spore/shared";
import type { DeliveryNotice, DeliveryQuery, PeerDeliveryHooks } from "./contract.js";

export const DELIVERIES_MIGRATION = `CREATE TABLE agents_deliveries (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  message TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER
)`;

export const DELIVERIES_JOB_MIGRATION = "ALTER TABLE agents_deliveries ADD COLUMN job_id TEXT";

/** How a message with options goes in: stored as JSON, cleared once Pi accepts the message. */
export const DELIVERIES_OPTIONS_MIGRATION = "ALTER TABLE agents_deliveries ADD COLUMN options TEXT";

export const DELIVERY_JOB = "agents.delivery";

export function pendingDeliveryHeaders({ store, hasTable }: StartupReads): string[] {
  if (!hasTable("agents_deliveries")) return [];
  // Include automatic replies but not user prompts or private context.
  const hasOptions = store.get(
    "SELECT 1 FROM pragma_table_info('agents_deliveries') WHERE name = 'options'",
  );
  return store
    .all<{ header: string }>(
      `SELECT substr(message, 1, 128) AS header FROM agents_deliveries
       WHERE state = 'pending' ${hasOptions ? "AND (options IS NULL OR json_extract(options, '$.continuation') = 1)" : ""}`,
    )
    .map((row) => row.header);
}

interface Row {
  id: string;
  agent_id: string;
  message: string;
  options: string | null;
  error: string | null;
}

/** What a delivery keeps of the prompt that made it. Without options a delivery is a follow-up with no images. */
export interface DeliveryOptions {
  /** How the message goes in while the chat works. */
  whileBusy: "steer" | "followUp";
  context?: DeliveryQuery | DeliveryNotice;
  continuation?: boolean;
  chatBound?: boolean;
  peer?: "peer" | "peer-notice";
  images: { type: "image"; data: string; mimeType: string }[];
}

export interface DeliveriesOptions {
  store: Store;
  jobs: JobRunner;
  log: Logger;
  now: () => number;
  newId: () => string;
  workspaceOf(agentId: string): Workspace;
  /** Whether the agent's chat can run. An older worker chat keeps its rows until it is made active again. */
  canRun(agentId: string): boolean;
  /** Sends the message to the agent, starting it first if needed. Resolves when Pi accepts it. */
  send(
    agentId: string,
    message: string,
    options?: DeliveryOptions,
    beforeDispatch?: () => void,
  ): Promise<StepOutcome<never>["commit"]>;
  /** The error of an agent's pending delivery was set or cleared. Called inside the step's commit. */
  changed(agentId: string): void;
  /** A message for the agent was stored. Called inside `add`'s transaction. */
  queued(agentId: string): void;
}

/**
 * Durable deliveries to agents (architecture 6). A row stays `pending` until Pi accepts the message. Its job on the
 * runner, keyed by the agent so messages keep their order, waits while the workspace is not active or the chat cannot
 * run, and after a failed send. Callers wake the agent's jobs when it is idle again, when its workspace is resumed,
 * and when its chat is made active again. Delivery is at least once: a crash between Pi's accept and the `done`
 * write sends the message again.
 */
export class Deliveries {
  peerHooks?: PeerDeliveryHooks;

  constructor(private readonly options: DeliveriesOptions) {
    options.jobs.define<{ deliveryId: string }, never>(DELIVERY_JOB, [
      { name: "send", run: ({ subject }) => this.send(subject.deliveryId) },
    ]);
    this.startMissingJobs();
  }

  /** Inserts the row and its job together, so the job runs only if the caller's transaction commits. */
  add(agentId: string, message: string, options?: DeliveryOptions): string {
    return this.options.store.transaction(() => {
      const context = options?.context;
      if (context && "id" in context) {
        const existing = this.options.store.get<{ id: string }>(
          `SELECT id FROM agents_deliveries WHERE agent_id = ? AND state = 'pending'
         AND json_extract(options, '$.context.id') = ? AND json_extract(options, '$.context.scope') = ?`,
          agentId,
          context.id,
          context.scope,
        );
        if (existing) {
          this.options.jobs.wake(DELIVERY_JOB, agentId);
          return existing.id;
        }
      }
      const id = this.options.newId();
      this.options.store.run(
        "INSERT INTO agents_deliveries (id, agent_id, message, options, state, created_at) VALUES (?, ?, ?, ?, 'pending', ?)",
        id,
        agentId,
        message,
        options ? JSON.stringify(options) : null,
        this.options.now(),
      );
      // A queued message is work for the agent, so it stops waiting for the user.
      this.options.queued(agentId);
      this.startJob(id, agentId);
      // An older row that waits after a failed send blocks this one, so a new message tries it again.
      this.options.jobs.wake(DELIVERY_JOB, agentId);
      return id;
    });
  }

  pendingAgent(id: string): string | undefined {
    return this.options.store.get<{ agent_id: string }>(
      "SELECT agent_id FROM agents_deliveries WHERE id = ? AND state = 'pending'",
      id,
    )?.agent_id;
  }

  deliveryState(id: string): "pending" | "failed" | "done" | "missing" {
    return (
      this.options.store.get<{ state: "pending" | "failed" | "done" }>(
        "SELECT CASE WHEN error IS NOT NULL THEN 'failed' ELSE state END AS state FROM agents_deliveries WHERE id = ?",
        id,
      )?.state ?? "missing"
    );
  }

  cancel(id: string): boolean {
    const { store, jobs, changed } = this.options;
    return store.transaction(() => {
      const row = store.get<{ agent_id: string; job_id: string; error: string | null }>(
        "DELETE FROM agents_deliveries WHERE id = ? AND state = 'pending' RETURNING agent_id, job_id, error",
        id,
      );
      if (!row) return false;
      jobs.cancel(row.job_id);
      if (row.error !== null) changed(row.agent_id);
      return true;
    });
  }

  hasPending(agentId: string): boolean {
    return this.pendingRows(agentId).length > 0;
  }

  /** The error of the agent's oldest pending delivery that has one: why a message did not get in. */
  failure(agentId: string): string | undefined {
    return this.options.store.get<{ error: string }>(
      "SELECT error FROM agents_deliveries WHERE agent_id = ? AND state = 'pending' AND error IS NOT NULL ORDER BY created_at, id LIMIT 1",
      agentId,
    )?.error;
  }

  /** Cancels the jobs of the agent's rows. Call it before the rows are deleted. */
  cancelJobs(agentId: string): void {
    const rows = this.options.store.all<{ job_id: string }>(
      "SELECT job_id FROM agents_deliveries WHERE agent_id = ? AND job_id IS NOT NULL",
      agentId,
    );
    for (const row of rows) this.options.jobs.cancel(row.job_id);
  }

  /** Deletes the agent's pending rows and cancels their jobs. */
  drop(agentId: string, noticesOnly = false): void {
    this.options.store.transaction(() => {
      const rows = this.pendingRows(agentId, noticesOnly ? "notices" : "transferable");
      for (const row of rows) {
        this.options.jobs.cancel(row.job_id);
        this.options.store.run("DELETE FROM agents_deliveries WHERE id = ?", row.id);
      }
      if (rows.some((row) => row.error !== null)) this.options.changed(agentId);
    });
  }

  /**
   * Gives the pending rows of one agent to another, oldest first. Each gets a new job keyed by the new agent, started
   * after the jobs the agent already has, so the rows keep their order.
   */
  move(fromAgentId: string, toAgentId: string): void {
    this.options.store.transaction(() => {
      const rows = this.pendingRows(fromAgentId, "transferable");
      for (const row of rows) {
        this.options.jobs.cancel(row.job_id);
        this.options.store.run(
          "UPDATE agents_deliveries SET agent_id = ? WHERE id = ?",
          toAgentId,
          row.id,
        );
        this.startJob(row.id, toAgentId);
      }
      this.options.jobs.wake(DELIVERY_JOB, toAgentId);
      // A moved error leaves one agent and may reach the other.
      if (rows.some((row) => row.error !== null)) {
        this.options.changed(fromAgentId);
        this.options.changed(toAgentId);
      }
    });
  }

  private pendingRows(agentId: string, kind?: "notices" | "transferable") {
    const filter =
      kind === "notices"
        ? "AND json_extract(options, '$.context.id') IS NOT NULL"
        : kind === "transferable"
          ? "AND json_extract(options, '$.chatBound') IS NOT 1"
          : "";
    return this.options.store.all<{ id: string; job_id: string; error: string | null }>(
      `SELECT id, job_id, error FROM agents_deliveries WHERE agent_id = ? AND state = 'pending' AND job_id IS NOT NULL
       ${filter} ORDER BY created_at, id`,
      agentId,
    );
  }

  private startJob(deliveryId: string, agentId: string): void {
    const jobId = this.options.jobs.start(DELIVERY_JOB, { deliveryId }, { key: agentId });
    this.options.store.run(
      "UPDATE agents_deliveries SET job_id = ? WHERE id = ?",
      jobId,
      deliveryId,
    );
  }

  /** Pending rows from before deliveries ran on the runner. Oldest first, so the jobs keep the rows' order. */
  private startMissingJobs(): void {
    this.options.store.transaction(() => {
      const rows = this.options.store.all<{ id: string; agent_id: string }>(
        "SELECT id, agent_id FROM agents_deliveries WHERE state = 'pending' AND job_id IS NULL ORDER BY created_at, id",
      );
      for (const row of rows) this.startJob(row.id, row.agent_id);
    });
  }

  private async send(deliveryId: string): Promise<StepOutcome<never>> {
    const { store, log } = this.options;
    const row = store.get<Row>(
      "SELECT id, agent_id, message, options, error FROM agents_deliveries WHERE id = ? AND state = 'pending'",
      deliveryId,
    );
    // Retention deleted it.
    if (!row) return { next: null };
    const options = row.options ? (JSON.parse(row.options) as DeliveryOptions) : undefined;
    const hooks = this.peerHooks;
    if (options?.peer && !hooks) throw new Error("Missing peer delivery hooks");
    const check = options?.peer
      ? () => hooks?.check(row.id, row.agent_id, options.peer === "peer-notice")
      : undefined;
    let accepted: StepOutcome<never>["commit"];
    try {
      const workspace = this.options.workspaceOf(row.agent_id);
      if (workspace.state !== "active" || !this.options.canRun(row.agent_id)) return { wait: true };
      check?.();
      accepted = await this.options.send(row.agent_id, row.message, options, check);
    } catch (error) {
      if (options?.peer === "peer") {
        return {
          next: null,
          commit: () => {
            store.run("DELETE FROM agents_deliveries WHERE id = ?", row.id);
            hooks?.settled(row.id, false);
          },
        };
      }
      const message = options?.peer
        ? "Peer failure notice could not be delivered."
        : options?.context
          ? "Private context delivery failed. Check Memory and the agent, then retry."
          : error instanceof Error
            ? error.message
            : String(error);
      log.warn("A delivery to an agent failed; it stays pending", {
        agent: row.agent_id,
        delivery: row.id,
        error: message,
      });
      // The runner resets its own attempt count when a step waits, so the row keeps the count.
      return {
        wait: true,
        commit: () => {
          store.run(
            "UPDATE agents_deliveries SET attempts = attempts + 1, error = ? WHERE id = ?",
            message,
            row.id,
          );
          // A new error, or a different one, changes what the agent shows.
          if (row.error !== message) this.options.changed(row.agent_id);
        },
      };
    }
    return {
      next: null,
      commit: () => {
        store.run(
          "UPDATE agents_deliveries SET state = 'done', attempts = attempts + 1, error = NULL, options = NULL, delivered_at = ? WHERE id = ?",
          this.options.now(),
          row.id,
        );
        accepted?.();
        if (options?.peer === "peer") hooks?.settled(row.id, true);
        if (row.error !== null) this.options.changed(row.agent_id);
      },
    };
  }
}
