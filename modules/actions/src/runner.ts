import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ApiError, type Logger, type Store } from "@pi-spore/module-api";
import type {
  ActionRun,
  ActionRunStatus,
  ActionTrigger,
  ActionView,
  Workspace,
} from "@pi-spore/shared";
import type { ProvidedAction } from "./contract.js";
import { type Verification, verification } from "./verification.js";

type Prepared = Awaited<ReturnType<ProvidedAction["prepare"]>>;

/** Retention deletes old logs, so a vanished log file is a 404, not a server error. */
function logGone(error: unknown): never {
  if ((error as NodeJS.ErrnoException).code === "ENOENT")
    throw new ApiError(404, "log_not_found", "The log of this run is gone");
  throw error;
}

export const MIGRATIONS = [
  `CREATE TABLE actions_runs (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    action TEXT NOT NULL,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL,
    exit_code INTEGER,
    signal TEXT,
    error TEXT,
    log_path TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    ended_at INTEGER
  )`,
  "CREATE INDEX actions_runs_by_workspace ON actions_runs (workspace_id, created_at)",
  "ALTER TABLE actions_runs ADD COLUMN key TEXT",
  "CREATE UNIQUE INDEX actions_runs_by_key ON actions_runs (workspace_id, key) WHERE key IS NOT NULL",
  "ALTER TABLE actions_runs ADD COLUMN verification_run TEXT",
  "ALTER TABLE actions_runs ADD COLUMN verification_inputs TEXT",
  "ALTER TABLE actions_runs ADD COLUMN verification_head TEXT",
  "ALTER TABLE actions_runs ADD COLUMN verification_dirty INTEGER",
];

interface Row {
  id: string;
  workspace_id: string;
  action: string;
  trigger: ActionTrigger;
  verification_run: string | null;
  verification_inputs: string | null;
  verification_head: string | null;
  verification_dirty: number | null;
  status: ActionRunStatus;
  exit_code: number | null;
  signal: string | null;
  error: string | null;
  log_path: string;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
}

const toRun = (row: Row): ActionRun => ({
  id: row.id,
  workspaceId: row.workspace_id,
  action: row.action,
  trigger: row.trigger,
  status: row.status,
  ...(row.exit_code === null ? {} : { exitCode: row.exit_code }),
  ...(row.signal === null ? {} : { signal: row.signal }),
  ...(row.error === null ? {} : { error: row.error }),
  logPath: row.log_path,
  createdAt: row.created_at,
  ...(row.started_at === null ? {} : { startedAt: row.started_at }),
  ...(row.ended_at === null ? {} : { endedAt: row.ended_at }),
});

const ENDED = new Set<ActionRunStatus>(["succeeded", "failed", "cancelled", "interrupted"]);
export const hasEnded = (run: ActionRun) => ENDED.has(run.status);

/** How long a cancelled run gets after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 5_000;
const MAX_LOG_READ = 256 * 1024;

interface Live {
  workspace: Workspace;
  action: ActionView;
  env: Record<string, string>;
  capture?: () => Promise<Verification | undefined>;
  prepare?: ProvidedAction["prepare"];
  checkGate?: () => Promise<void>;
  requireCurrent?: () => void;
  /** Aborts when the run is cancelled, so a provided action stops waiting. */
  abort: AbortController;
  child?: ChildProcess;
  cancelled: boolean;
  /** Called on every change: new output or a new status. */
  listeners: Set<() => void>;
  done: Promise<ActionRun>;
  finish: (run: ActionRun) => void;
}

// Runs live in their own process groups, so a cancel reaches every child they start. These groups do not die with
// the server by themselves; this kills them when the server process exits.
const liveGroups = new Set<number>();
let exitHookInstalled = false;
function trackGroup(pid: number): void {
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", () => {
      for (const group of liveGroups) killGroup(group, "SIGTERM");
    });
  }
  liveGroups.add(pid);
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    // ESRCH: the group is already gone.
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

/** Index after the last complete UTF-8 character in `bytes`, so a read never ends inside a character. */
function completeEnd(bytes: Buffer): number {
  let i = bytes.length - 1;
  let continuation = 0;
  while (i >= 0 && ((bytes[i] as number) & 0xc0) === 0x80 && continuation < 3) {
    i--;
    continuation++;
  }
  if (i < 0) return bytes.length;
  const lead = bytes[i] as number;
  const width = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return width > continuation + 1 ? i : bytes.length;
}

export interface RunnerOptions {
  store: Store;
  log: Logger;
  logsDir: string;
  now: () => number;
  newId: () => string;
  baseEnv: Readonly<Record<string, string | undefined>>;
}

/**
 * Runs actions as child processes with an argv array (a shell only for `shell = true`), with output to a log file
 * per run. Exclusive actions wait in line per folder.
 */
export class ActionRunner {
  private readonly live = new Map<string, Live>();
  /** Per folder: the exclusive run that holds it, and the exclusive runs waiting for it, in order. */
  private readonly folders = new Map<string, { holder?: string; waiting: string[] }>();

  constructor(private readonly options: RunnerOptions) {
    // Nothing survives a restart: the exit hook killed what was running.
    const now = options.now();
    options.store.run(
      `UPDATE actions_runs SET status = 'interrupted', ended_at = ?,
         error = 'The pi-spore server stopped during this run'
       WHERE status IN ('queued', 'running')`,
      now,
    );
  }

  get(id: string): ActionRun {
    const row = this.options.store.get<Row>("SELECT * FROM actions_runs WHERE id = ?", id);
    if (!row) throw new ApiError(404, "run_not_found", `No action run ${id}`);
    return toRun(row);
  }

  /** Newest first. `actions` keeps only runs of those actions; the limit applies after that. */
  list(workspaceId: string, options: { actions?: string[]; limit?: number } = {}): ActionRun[] {
    const names = options.actions ?? [];
    return this.options.store
      .all<Row>(
        `SELECT * FROM actions_runs WHERE workspace_id = ?
         ${names.length === 0 ? "" : `AND action IN (${names.map(() => "?").join(", ")})`}
         ORDER BY created_at DESC LIMIT ?`,
        workspaceId,
        ...names,
        options.limit ?? 50,
      )
      .map(toRun);
  }

  /** Runs that have not ended, for a workspace. */
  unfinished(workspaceId: string): ActionRun[] {
    return this.options.store
      .all<Row>(
        "SELECT * FROM actions_runs WHERE workspace_id = ? AND status IN ('queued', 'running')",
        workspaceId,
      )
      .map(toRun);
  }

  /** The run stored under `key` for the workspace, if any. */
  byKey(workspaceId: string, key: string): ActionRun | undefined {
    const row = this.options.store.get<Row>(
      "SELECT * FROM actions_runs WHERE workspace_id = ? AND key = ?",
      workspaceId,
      key,
    );
    return row && toRun(row);
  }

  async reusable(
    workspace: Workspace,
    name: string,
    definition: string,
    command: string,
    env: Record<string, string>,
    head: string,
    sources: string[],
  ) {
    const latest = () =>
      this.options.store.get<Row>(
        "SELECT * FROM actions_runs WHERE workspace_id = ? AND action = ? ORDER BY rowid DESC LIMIT 1",
        workspace.id,
        name,
      );
    const row = latest();
    if (
      !row?.verification_run ||
      !sources.includes(row.verification_run) ||
      !row.verification_inputs ||
      row.status !== "succeeded" ||
      row.exit_code !== 0 ||
      row.error !== null ||
      row.signal !== null ||
      row.verification_dirty === null ||
      row.started_at === null ||
      row.ended_at === null ||
      !(await stat(row.log_path).catch(() => undefined))?.isFile()
    )
      return;
    const current = await verification(workspace, definition, command, {
      ...this.options.baseEnv,
      ...env,
    });
    if (
      !current ||
      current.dirty ||
      current.head !== head ||
      current.inputs !== row.verification_inputs ||
      (row.verification_dirty ? current.parent : current.head) !== row.verification_head ||
      latest()?.id !== row.id
    )
      return;
    return toRun(row);
  }

  /** Starts a run, or queues it behind an exclusive run in the same folder. Returns at once. */
  start(
    workspace: Workspace,
    action: ActionView,
    trigger: ActionTrigger,
    env: Record<string, string>,
    key?: string,
    prepare?: ProvidedAction["prepare"],
    checkGate?: () => Promise<void>,
    requireCurrent?: () => void,
    proof?: { runId: string; definition: string; command: string },
  ): { run: ActionRun; done: Promise<ActionRun> } {
    const id = this.options.newId();
    const logPath = join(this.options.logsDir, workspace.id, `${id}.log`);
    let finish!: (run: ActionRun) => void;
    const done = new Promise<ActionRun>((resolve) => {
      finish = resolve;
    });
    const overlap =
      proof && this.unfinished(workspace.id).some((run) => run.action === action.name);
    const live: Live = {
      workspace,
      action,
      env,
      ...(proof &&
        !overlap && {
          capture: () =>
            verification(workspace, proof.definition, proof.command, {
              ...this.options.baseEnv,
              ...env,
            }),
        }),
      ...(prepare ? { prepare } : {}),
      ...(checkGate ? { checkGate } : {}),
      ...(requireCurrent && { requireCurrent }),
      abort: new AbortController(),
      cancelled: false,
      listeners: new Set(),
      done,
      finish,
    };
    this.live.set(id, live);
    this.options.store.run(
      `INSERT INTO actions_runs (id, workspace_id, action, trigger, status, log_path, created_at, key, verification_run)
       VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
      id,
      workspace.id,
      action.name,
      trigger,
      logPath,
      this.options.now(),
      key ?? null,
      proof?.runId ?? null,
    );
    mkdirSync(dirname(logPath), { recursive: true });
    closeSync(openSync(logPath, "a"));

    if (action.exclusive) {
      const folder = this.folder(workspace.path);
      if (folder.holder) {
        folder.waiting.push(id);
        return { run: this.get(id), done };
      }
      folder.holder = id;
    }
    this.spawn(id, live);
    return { run: this.get(id), done };
  }

  wait(id: string): Promise<ActionRun> {
    const live = this.live.get(id);
    return live ? live.done : Promise.resolve(this.get(id));
  }

  /** Stops a run: a queued one never starts, a running one gets SIGTERM, then SIGKILL. */
  cancel(id: string): ActionRun {
    const run = this.get(id);
    const live = this.live.get(id);
    if (hasEnded(run) || !live) return run;
    live.cancelled = true;
    live.abort.abort();
    if (run.status === "queued") {
      const folder = this.folders.get(live.workspace.path);
      if (folder) folder.waiting = folder.waiting.filter((waiting) => waiting !== id);
      this.end(id, live, { status: "cancelled" });
      return this.get(id);
    }
    const pid = live.child?.pid;
    if (pid !== undefined) this.stop(id, pid);
    return this.get(id);
  }

  /** SIGTERM to the process group, SIGKILL if the run is still live after the grace time. */
  private stop(id: string, pid: number): void {
    killGroup(pid, "SIGTERM");
    setTimeout(() => {
      if (this.live.has(id)) killGroup(pid, "SIGKILL");
    }, KILL_GRACE_MS).unref();
  }

  /**
   * Reads the log from byte `from`, or the tail when `from` is undefined. With `waitMs`, waits up to that long for
   * output past `from` or for the run to end, so a client can follow a run without polling.
   */
  async readLog(
    id: string,
    from: number | undefined,
    waitMs = 0,
  ): Promise<{ run: ActionRun; text: string; start: number; end: number; size: number }> {
    let run = this.get(id);
    const live = this.live.get(id);
    if (waitMs > 0 && live && from !== undefined) {
      const size = (await stat(run.logPath).catch(logGone)).size;
      if (size <= from) await this.change(live, waitMs);
      run = this.get(id);
    }
    const size = (await stat(run.logPath).catch(logGone)).size;
    const start = Math.min(size, from ?? Math.max(0, size - MAX_LOG_READ));
    const length = Math.min(MAX_LOG_READ, size - start);
    const bytes = Buffer.alloc(length);
    const file = await open(run.logPath, "r").catch(logGone);
    try {
      await file.read(bytes, 0, length, start);
    } finally {
      await file.close();
    }
    let skip = 0;
    // A tail may begin inside a character; skip to the next whole one.
    if (from === undefined)
      while (skip < length && ((bytes[skip] as number) & 0xc0) === 0x80) skip++;
    const end = completeEnd(bytes);
    return {
      run,
      text: bytes.subarray(skip, end).toString("utf8"),
      start: start + skip,
      end: start + end,
      size,
    };
  }

  private change(live: Live, waitMs: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        live.listeners.delete(done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      live.listeners.add(done);
    });
  }

  private notify(live: Live): void {
    for (const listener of [...live.listeners]) listener();
  }

  private folder(path: string): { holder?: string; waiting: string[] } {
    let folder = this.folders.get(path);
    if (!folder) {
      folder = { waiting: [] };
      this.folders.set(path, folder);
    }
    return folder;
  }

  private spawn(id: string, live: Live): void {
    let fd: number | undefined;
    try {
      fd = openSync(this.get(id).logPath, "a");
      this.startProcess(id, live, fd);
    } catch (error) {
      if (fd !== undefined) closeSync(fd);
      this.end(id, live, { status: "failed", error: (error as Error).message });
    }
  }

  private startProcess(id: string, live: Live, fd: number): void {
    const { action, workspace } = live;
    let isolation: Prepared["isolated"];
    let remaining = 1024 * 1024;
    const write = (data: string | Buffer) => {
      if (isolation) {
        remaining -= Buffer.byteLength(data);
        if (remaining < 0) return;
      }
      if (typeof data === "string") writeSync(fd, data);
      else writeSync(fd, data);
      this.notify(live);
    };
    this.options.store.run(
      "UPDATE actions_runs SET status = 'running', started_at = ? WHERE id = ?",
      this.options.now(),
      id,
    );

    let before: Verification | undefined;
    let settled = false;
    const settle = (fields: Parameters<ActionRunner["end"]>[2]) => {
      if (settled) return;
      settled = true;
      isolation?.cleanup();
      if (live.child?.pid !== undefined) liveGroups.delete(live.child.pid);
      closeSync(fd);
      this.end(id, live, fields);
    };

    const launch = (
      [command, ...args]: string[],
      shown: string,
      { timeoutMs, after }: Omit<Prepared, "argv"> = {},
    ) => {
      write(`$ ${shown}\n`);
      const child = spawn(command as string, args, {
        cwd: isolation ? "/" : workspace.path,
        env: isolation
          ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }
          : { ...this.options.baseEnv, ...live.env },
        // Its own process group, so cancel reaches the programs it starts.
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      live.child = child;
      if (child.pid !== undefined) trackGroup(child.pid);
      child.stdout?.on("data", write);
      child.stderr?.on("data", write);
      let timedOut = false;
      const deadline =
        timeoutMs === undefined || child.pid === undefined
          ? undefined
          : setTimeout(() => {
              timedOut = true;
              write(`\npi-spore: no exit after ${timeoutMs} ms, stopping it\n`);
              this.stop(id, child.pid as number);
            }, timeoutMs);
      child.on("error", (error) => {
        clearTimeout(deadline);
        write(`\npi-spore: cannot run ${command}: ${error.message}\n`);
        settle({ status: "failed", error: `Cannot run ${command}: ${error.message}` });
      });
      // "close" comes after the output streams end, so the log is complete.
      child.on("close", (code, signal) => {
        // A spawn error already settled the run and closed the log.
        clearTimeout(deadline);
        if (settled) return;
        if (child.pid !== undefined) liveGroups.delete(child.pid);
        delete live.child;
        void (async () => {
          let failure: string | undefined;
          if (after) {
            try {
              await after(code, live.cancelled || timedOut);
            } catch (error) {
              failure = (error as Error).message;
              write(`\npi-spore: ${failure}\n`);
            }
          }
          if (
            before &&
            code === 0 &&
            !live.cancelled &&
            !timedOut &&
            isDeepStrictEqual(before, await live.capture?.())
          ) {
            this.options.store.run(
              "UPDATE actions_runs SET verification_inputs = ?, verification_head = ?, verification_dirty = ? WHERE id = ?",
              before.inputs,
              before.head,
              Number(before.dirty),
              id,
            );
          }
          if (isolation && remaining < 0) failure = "Isolated action output exceeds 1 MiB";
          if (live.cancelled) {
            write("\npi-spore: cancelled\n");
            settle({ status: "cancelled", ...(signal ? { signal } : {}) });
          } else if (timedOut) {
            settle({
              status: "failed",
              ...(signal ? { signal } : {}),
              error: `Timed out: no exit after ${timeoutMs} ms`,
            });
          } else if (code === 0 && failure === undefined)
            settle({ status: "succeeded", exitCode: 0 });
          else
            settle({
              status: "failed",
              ...(code === null ? {} : { exitCode: code }),
              ...(signal ? { signal } : {}),
              ...(failure === undefined ? {} : { error: failure }),
            });
        })().catch((error: Error) => settle({ status: "failed", error: error.message }));
      });
    };

    if (live.prepare) {
      live
        .prepare({ workspace, runId: id, log: write, signal: live.abort.signal })
        .then(
          async (prepared) => {
            isolation = prepared.isolated;
            if (isolation && !live.cancelled) await live.checkGate?.();
            if (live.cancelled) return settle({ status: "cancelled" });
            live.requireCurrent?.();
            launch(
              prepared.argv,
              isolation ? `isolated ${action.name}` : prepared.argv.join(" "),
              prepared,
            );
          },
          (error: Error) => {
            if (live.cancelled) {
              write("\npi-spore: cancelled\n");
              return settle({ status: "cancelled" });
            }
            write(`\npi-spore: ${error.message}\n`);
            settle({ status: "failed", error: error.message });
          },
        )
        .catch((error: Error) => settle({ status: "failed", error: error.message }));
    } else if (live.capture) {
      void live
        .capture()
        .then(async (input) => {
          before = input;
          if (live.checkGate) await live.checkGate();
          if (live.cancelled) return settle({ status: "cancelled" });
          live.requireCurrent?.();
          const argv = action.run as string[];
          launch(argv, argv.join(" "));
        })
        .catch((error: Error) => settle({ status: "failed", error: error.message }));
    } else {
      launch(
        typeof action.run === "string" ? ["/bin/sh", "-c", action.run] : action.run,
        typeof action.run === "string" ? action.run : action.run.join(" "),
      );
    }
  }

  private async dequeue(id: string, live: Live) {
    try {
      if (live.checkGate) await live.checkGate();
      live.requireCurrent?.();
    } catch (error) {
      // No process ran. The stage must recheck before it can recover this key.
      if (!live.cancelled)
        this.end(id, live, { status: "interrupted", error: (error as Error).message });
      return;
    }
    if (!live.cancelled) this.spawn(id, live);
  }

  private end(
    id: string,
    live: Live,
    fields: { status: ActionRunStatus; exitCode?: number; signal?: string; error?: string },
  ): void {
    this.options.store.run(
      "UPDATE actions_runs SET status = ?, exit_code = ?, signal = ?, error = ?, ended_at = ? WHERE id = ?",
      fields.status,
      fields.exitCode ?? null,
      fields.signal ?? null,
      fields.error ?? null,
      this.options.now(),
      id,
    );
    this.live.delete(id);
    const run = this.get(id);
    live.finish(run);
    this.notify(live);

    const folder = this.folders.get(live.workspace.path);
    if (folder?.holder === id) {
      delete folder.holder;
      const next = folder.waiting.shift();
      const nextLive = next === undefined ? undefined : this.live.get(next);
      if (next !== undefined && nextLive) {
        folder.holder = next;
        void this.dequeue(next, nextLive);
      }
    }
    if (folder && !folder.holder && folder.waiting.length === 0)
      this.folders.delete(live.workspace.path);
  }
}
