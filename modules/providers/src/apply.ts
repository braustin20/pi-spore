import { chmod, mkdir, mkdtemp, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ApiError, type Exec, type ExecResult } from "@pi-spore/module-api";
import type { Approval, ProviderApplyState, ProviderApplySubject } from "@pi-spore/shared";
import {
  APPLY_BACKUP,
  type ConfigFile,
  errnoOf,
  insertModel,
  insertProvider,
  modelOf,
  readConfigFile,
  sha256Of,
  writeAtomic,
} from "./pi-config.js";

/** How to start Pi: `{ command: "pi", args: [] }` for real, a fake in tests. pi-spore's flags go after `args`. */
export interface PiCommand {
  command: string;
  args: readonly string[];
}

export interface ApplyOptions {
  exec: Exec;
  pi: PiCommand;
  piTimeoutMs: number;
  agentDir: string;
  /** `<pi-spore home>/providers/applies`. */
  appliesDir: string;
  newId: () => string;
  /** Stores the apply row once the file is written, with state `checking`. */
  stored(row: { id: string; backupDir: string; existed: boolean }): void;
  /** Sets the final state and message of a stored apply. */
  settled(id: string, state: Exclude<ProviderApplyState, "checking">, message: string): void;
}

const PROBE_FILE = "probe.txt";
const PROBE_TEXT = "pi-spore provider check\n";
const PROMPT = `Use the read tool to read ${PROBE_FILE}, then say in one short sentence what it holds.`;

/** A failed check: its name and pi-spore's own words. Never Pi's stdout or stderr, which can quote config. */
interface Failure {
  check: string;
  detail: string;
}

type JsonEvent = Record<string, unknown>;

/** Pi's JSONL: records split on LF only (Pi's docs/json.md). A line that is not JSON is skipped. */
function eventsOf(stdout: string): JsonEvent[] {
  const events: JsonEvent[] = [];
  for (const line of stdout.split("\n")) {
    try {
      const value: unknown = JSON.parse(line.replace(/\r$/, ""));
      if (typeof value === "object" && value !== null) events.push(value as JsonEvent);
    } catch {
      // Not a record.
    }
  }
  return events;
}

const recordOf = (value: unknown): JsonEvent =>
  typeof value === "object" && value !== null ? (value as JsonEvent) : {};

/** Why exec rejected, in pi-spore's words: it rejects only when Pi did not start or ran past the timeout. */
const notRun = (what: string, timeoutMs: number, error: unknown): string =>
  String(error).includes("timed out")
    ? `${what} did not finish in ${timeoutMs} ms`
    : `${what} could not start`;

/**
 * Whether Pi's own model list already holds `provider/model`. Pi starts from its built-in catalog, and a
 * `models.json` entry with the same model id replaces that catalog entry, so a model Pi has is not an addition.
 * Pi not answering is `undefined`, which the caller refuses rather than reads as absent.
 */
export async function listedByPi(
  options: Pick<ApplyOptions, "exec" | "pi" | "piTimeoutMs" | "agentDir">,
  provider: string,
  model: string,
): Promise<boolean | undefined> {
  let listed: ExecResult;
  try {
    listed = await options.exec(
      options.pi.command,
      [...options.pi.args, "--offline", "--list-models", model],
      {
        cwd: options.agentDir,
        env: { PI_CODING_AGENT_DIR: options.agentDir },
        timeoutMs: options.piTimeoutMs,
      },
    );
  } catch {
    return undefined;
  }
  if (listed.code !== 0) return undefined;
  const rows = listed.stdout.split("\n").map((line) => line.trim().split(/\s+/));
  return rows.some(([name, id]) => name === provider && id === model);
}

/**
 * Checks the new entry through Pi itself (ADR 0205, decision 6): Pi lists the model, and a short JSON-mode run with
 * it streams text and makes one `read` call of a file in a temp folder. Returns the first failure, or undefined.
 */
async function checkThroughPi(
  options: ApplyOptions,
  provider: string,
  model: string,
): Promise<Failure | undefined> {
  const { exec, pi, piTimeoutMs } = options;
  const cwd = await mkdtemp(join(tmpdir(), "pi-spore-provider-check-"));
  try {
    await writeFile(join(cwd, PROBE_FILE), PROBE_TEXT);
    const run = (args: string[]) =>
      exec(pi.command, [...pi.args, ...args], {
        cwd,
        env: { PI_CODING_AGENT_DIR: options.agentDir },
        timeoutMs: piTimeoutMs,
      });

    const listCheck = "list-models";
    let listed: Awaited<ReturnType<typeof run>>;
    try {
      listed = await run(["--offline", "--list-models", model]);
    } catch (error) {
      return { check: listCheck, detail: notRun("pi --list-models", piTimeoutMs, error) };
    }
    if (listed.code !== 0) {
      return { check: listCheck, detail: `pi --list-models exited with code ${listed.code}` };
    }
    const rows = listed.stdout.split("\n").map((line) => line.trim().split(/\s+/));
    if (!rows.some(([name, id]) => name === provider && id === model)) {
      return { check: listCheck, detail: `Pi does not list ${provider}/${model}` };
    }

    const runCheck = "json-run";
    let ran: Awaited<ReturnType<typeof run>>;
    try {
      ran = await run([
        "--offline",
        "--no-session",
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--mode",
        "json",
        "--tools",
        "read",
        "--model",
        `${provider}/${model}`,
        PROMPT,
      ]);
    } catch (error) {
      return { check: runCheck, detail: notRun("the Pi run", piTimeoutMs, error) };
    }
    if (ran.code !== 0) {
      return { check: runCheck, detail: `the Pi run exited with code ${ran.code}` };
    }
    const events = eventsOf(ran.stdout);
    const streamed = events.some((event) => {
      const update = recordOf(event.assistantMessageEvent);
      return (
        event.type === "message_update" &&
        update.type === "text_delta" &&
        typeof update.delta === "string" &&
        update.delta.trim() !== ""
      );
    });
    if (!streamed) return { check: runCheck, detail: "the Pi run streamed no text" };
    const reads = new Set(
      events.flatMap((event) => {
        const path = recordOf(event.args).path;
        return event.type === "tool_execution_start" &&
          event.toolName === "read" &&
          typeof event.toolCallId === "string" &&
          typeof path === "string" &&
          basename(path) === PROBE_FILE
          ? [event.toolCallId]
          : [];
      }),
    );
    if (reads.size === 0) {
      return { check: runCheck, detail: `the Pi run made no read call of ${PROBE_FILE}` };
    }
    // A model may retry a read that failed; one read that ended well is enough.
    const readOk = events.some(
      (event) =>
        event.type === "tool_execution_end" &&
        reads.has(event.toolCallId as string) &&
        event.isError === false,
    );
    if (!readOk) {
      return { check: runCheck, detail: `no read call of ${PROBE_FILE} succeeded` };
    }
    return undefined;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

/**
 * The `provider-apply` approve (ADR 0205, decisions 6 and 8): refuse a changed subject, a changed file, or a model Pi
 * has come to have itself, then back up the file, write the new text, check it through Pi, and restore the backup on
 * any failed check. It returns what happened, so the approval closes and the agent hears it; it throws only when
 * nothing was written.
 */
export async function applyProvider(
  options: ApplyOptions,
  subject: ProviderApplySubject,
  approval: Approval,
): Promise<string> {
  if (!isDeepStrictEqual(subject, approval.subject)) {
    throw new ApiError(
      422,
      "approval_subject_changed",
      "Approve or decline this provider change as filed; pi-spore built it, so it cannot be edited",
    );
  }
  const file = await readConfigFile(subject.path);
  if (sha256Of(file.bytes) !== subject.baseSha256) {
    throw new ApiError(
      409,
      "provider_config_changed",
      `${subject.path} changed since this change was built: decline it and propose again`,
    );
  }
  if (subject.existing) {
    // Pi starts from its own model list, so a model Pi gained after this change was filed would be replaced, not
    // added. Only Pi can answer that, and it has to be asked before anything is written.
    const listed = await listedByPi(options, subject.provider, subject.model);
    if (listed === undefined) {
      throw new ApiError(
        422,
        "provider_list_failed",
        `pi --list-models did not answer, so pi-spore cannot tell whether Pi already has ${subject.provider}/${subject.model}: fix Pi and approve again`,
      );
    }
    if (listed) {
      throw new ApiError(
        409,
        "provider_model_exists",
        `Pi has ${subject.provider}/${subject.model} in its own list, where this change would replace it: decline it and propose again`,
      );
    }
  }
  const after = subject.existing
    ? insertModel(file, subject.provider, modelOf(subject.entry))
    : insertProvider(file, subject.provider, subject.entry);
  const existed = file.bytes !== null;
  // A dotfile manager can keep models.json as a link. Write the file it points to, so the link stays.
  const target = existed ? await realpath(subject.path) : subject.path;

  const id = options.newId();
  const backupDir = join(options.appliesDir, id);
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  await chmod(backupDir, 0o700);
  if (file.bytes === null)
    await writeFile(join(backupDir, APPLY_BACKUP.absent), "", { mode: 0o600 });
  else await writeFile(join(backupDir, APPLY_BACKUP.before), file.bytes, { mode: 0o600 });

  // A new file holds key paths, so only the user reads it, like the backups.
  const mode = existed ? (await stat(target)).mode & 0o777 : 0o600;
  await writeAtomic(target, after, mode);
  const restore = async () => {
    if (file.bytes === null) await unlink(target);
    else await writeAtomic(target, file.bytes, mode);
  };
  try {
    await writeFile(join(backupDir, APPLY_BACKUP.after), after, { mode: 0o600 });
    options.stored({ id, backupDir, existed });
  } catch (error) {
    // Pi has not checked the new text, so it must not stay. The approval stays open.
    await restore();
    throw error;
  }

  let failure: Failure | undefined;
  try {
    failure = await checkThroughPi(options, subject.provider, subject.model);
  } catch {
    failure = { check: "setup", detail: "the Pi checks could not run" };
  }
  const what = subject.existing
    ? `model ${subject.model} to provider ${subject.provider} in Pi`
    : `provider ${subject.provider} to Pi`;
  if (failure === undefined) {
    const message = `Added ${what}: Pi lists ${subject.provider}/${subject.model}, and a Pi run streamed text and called read`;
    options.settled(id, "applied", message);
    return message;
  }

  const failed = `Did not add ${what}: the ${failure.check} check failed (${failure.detail}).`;
  const keep = (why: string) => {
    const message = `${failed} ${why}; its bytes before the apply are in ${backupDir} (apply ${id}).`;
    options.settled(id, "failed", message);
    return message;
  };
  // ADR 0205 decision 8: a restore never undoes an edit someone made after pi-spore wrote the file. A file pi-spore
  // cannot read back cannot be checked for one, so it stays as it is too.
  let now: ConfigFile;
  try {
    now = await readConfigFile(target);
  } catch (error) {
    return keep(
      `pi-spore could not read ${subject.path}${errnoOf(error)} to check it, so it did not restore it`,
    );
  }
  if (sha256Of(now.bytes) !== sha256Of(Buffer.from(after))) {
    return keep(`${subject.path} changed after pi-spore wrote it, so pi-spore did not restore it`);
  }
  try {
    await restore();
  } catch (error) {
    return keep(`pi-spore could not restore ${subject.path}${errnoOf(error)}`);
  }
  const message = `${failed} ${
    existed
      ? `${subject.path} is back to its bytes before the apply`
      : `${subject.path} is removed again, as it did not exist before`
  } (apply ${id}).`;
  options.settled(id, "restored", message);
  return message;
}
