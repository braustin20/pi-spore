import { chmod, mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ApiError } from "@pi-spore/module-api";
import { DEFAULT_SETTINGS, type RouterSettings, resolveSettings } from "@pi-spore/router";
import type {
  Approval,
  ProviderApplyFile,
  ProviderApplyState,
  ProviderApplySubject,
  ProviderRouteSubject,
} from "@pi-spore/shared";
import {
  type ConfigFile,
  errnoOf,
  insertValue,
  ROUTE_BACKUP,
  readConfigFile,
  redactedDiff,
  sha256Of,
  writeAtomic,
} from "./pi-config.js";

/**
 * Yes 2 (ADR 0205, decision 7): route `spore/auto` to an applied provider. The target goes in
 * `router.localTargets` in `<pi-spore home>/settings.json`, which only the user's second yes writes. Yes 1 changes no
 * routing.
 */

/** The router's `LocalTarget`. Its library entry exports the settings, not the name, so it comes from them. */
type LocalTarget = RouterSettings["localTargets"][number];

/**
 * The target for an applied provider, from the `provider-apply` subject the user said yes to: the window and the
 * sessions the probe tested, and half the window for the brief and the conversation. The manifest artifact is not
 * read for a route, because it is a project file that any agent can rewrite between the two yeses.
 */
export function targetOf(apply: ProviderApplySubject): LocalTarget {
  return {
    model: `${apply.provider}/${apply.model}`,
    // The entry that went into models.json carries the model's own reasoning, which is the level the router uses.
    thinking: apply.entry.models.some((model) => model.reasoning) ? "high" : "off",
    contextWindow: apply.tested.contextWindow,
    budget: 0.5,
    concurrency: apply.tested.concurrency,
    healthUrl: apply.healthUrl,
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface ParsedSettings {
  /** The targets the file names itself, or undefined when it names none, which is where the defaults apply. */
  targets: unknown[] | undefined;
  /** The tiers the file names itself, so an existing one is never changed. */
  tiers: Record<string, unknown>;
}

/**
 * The parts of `settings.json` a route needs, with the file's own shape checked. Every message names the file or the
 * key, and never quotes the file.
 */
function parseSettings(file: ConfigFile): ParsedSettings {
  const bad = (said: string) =>
    new ApiError(422, "provider_config_invalid", `${said} Fix it and try again`);
  if (file.bytes === null) return { targets: undefined, tiers: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.bytes.toString("utf8"));
  } catch {
    throw bad(`${file.path} is not valid JSON.`);
  }
  if (!isObject(parsed)) throw bad(`${file.path} is not a JSON object.`);
  const { router, tiers } = parsed;
  if (router !== undefined && !isObject(router)) {
    throw bad(`"router" in ${file.path} is not an object.`);
  }
  const targets = router?.localTargets;
  if (targets !== undefined && !Array.isArray(targets)) {
    throw bad(`"router.localTargets" in ${file.path} is not an array.`);
  }
  if (tiers !== undefined && !isObject(tiers)) {
    throw bad(`"tiers" in ${file.path} is not an object.`);
  }
  return { targets, tiers: tiers ?? {} };
}

/**
 * The tier to add for a model: `local`, or nothing when the file's own `tiers` already names it, because pi-spore
 * never changes a tier.
 */
function tierToAdd(settings: ParsedSettings, model: string): "local" | undefined {
  return model in settings.tiers ? undefined : "local";
}

/**
 * A target the router already has is refused, so this flow never changes a target (ADR 0205, decision 7). A file
 * that names none of its own runs on the router's default list, so a model there is already routed: adding a second
 * target for it would leave the router using the first and ignoring what was just approved.
 */
function refuseExistingTarget(file: ConfigFile, model: string, settings: ParsedSettings): void {
  const effective = settings.targets ?? DEFAULT_SETTINGS.localTargets;
  if (effective.some((entry) => isObject(entry) && entry.model === model)) {
    throw new ApiError(
      409,
      "route_exists",
      `${file.path} already has a local target for ${model}; pi-spore does not change it`,
    );
  }
}

/** The text the router itself must take: a throw from `resolveSettings` is 422 with its message. */
function checkedSettings(path: string, text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // pi-spore built this text, so it parses or something is badly wrong with the edit.
    throw new Error(`pi-spore built settings text that is not valid JSON: ${path}`);
  }
  try {
    resolveSettings(parsed, path);
  } catch (error) {
    throw new ApiError(422, "provider_config_invalid", (error as Error).message);
  }
  return text;
}

/**
 * The new `settings.json` text for one new target: the old text with the target added, and every other byte kept
 * (ADR 0205, decisions 5 and 7). A file that names no `router.localTargets` gets the router's default list plus the
 * new target, so Strata stays; a file that names some gets the new target appended. No file becomes a new 2-space
 * JSON file.
 */
export function routeSettingsText(
  file: ConfigFile,
  target: LocalTarget,
  tier: "local" | undefined,
): string {
  const settings = parseSettings(file);
  refuseExistingTarget(file, target.model, settings);
  const useTier = tier !== undefined && tierToAdd(settings, target.model) !== undefined;
  // A file that names no target of its own gets the router's default list plus the new one, so Strata stays.
  if (file.bytes === null) {
    const next = {
      router: { localTargets: [...DEFAULT_SETTINGS.localTargets, target] },
      ...(useTier ? { tiers: { [target.model]: "local" } } : {}),
    };
    return checkedSettings(file.path, `${JSON.stringify(next, null, 2)}\n`);
  }
  const before = file.bytes.toString("utf8");
  // An append to a list the file has is one insert, so every other byte stays.
  const text =
    settings.targets === undefined
      ? insertValue(before, ["router", "localTargets"], [...DEFAULT_SETTINGS.localTargets, target])
      : insertValue(before, ["router", "localTargets", settings.targets.length], target);
  return checkedSettings(
    file.path,
    useTier ? insertValue(text, ["tiers", target.model], "local") : text,
  );
}

/**
 * The `provider-route` subject for an applied provider: the exact `settings.json` change, and the bytes it was built
 * from. Nothing is written.
 */
export function routeSubjectOf(
  applyId: string,
  apply: ProviderApplySubject,
  file: ConfigFile,
): ProviderRouteSubject {
  const target = targetOf(apply);
  const tier = tierToAdd(parseSettings(file), target.model);
  return {
    applyId,
    path: file.path,
    baseSha256: sha256Of(file.bytes),
    target,
    ...(tier === undefined ? {} : { tier }),
    diff: redactedDiff(file, routeSettingsText(file, target, tier)),
  };
}

export interface RouteOptions {
  /** `<pi-spore home>/providers/applies`, where the apply keeps its bytes. */
  appliesDir: string;
  /** The state of the apply this route belongs to. */
  applyState(applyId: string): ProviderApplyState;
  /** Records the routed `settings.json`, with the time, on the apply row, ahead of the write. */
  routed(file: ProviderApplyFile): void;
  /** Takes the route record back, when the write of `settings.json` did not happen. */
  unrouted(applyId: string): void;
}

/**
 * The `provider-route` approve (ADR 0205, decisions 7 and 9), the user's second yes. It refuses a changed subject, an
 * apply that is no longer `applied`, and a `settings.json` that changed since the change was built. Then it backs the
 * file up, records the route, and writes the file, in that order: the row knows about a routed file before it is on
 * disk. A throw leaves the approval open.
 */
export async function routeProvider(
  options: RouteOptions,
  subject: ProviderRouteSubject,
  approval: Approval,
): Promise<string> {
  if (!isDeepStrictEqual(subject, approval.subject)) {
    throw new ApiError(
      422,
      "approval_subject_changed",
      "Approve or decline this route as filed; pi-spore built it, so it cannot be edited",
    );
  }
  // A rollback, a restore, or a second route takes this away, and then the provider is not there to route to.
  const state = options.applyState(subject.applyId);
  if (state !== "applied") {
    throw new ApiError(
      409,
      "apply_not_applied",
      `Apply ${subject.applyId} is ${state}, so pi-spore does not route to ${subject.target.model}`,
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
  // The same bytes, so the same change; built and checked again rather than trusted from the filing.
  const after = routeSettingsText(file, subject.target, subject.tier);
  const existed = file.bytes !== null;
  // A dotfile manager can keep settings.json as a link. Write the file it points to, so the link stays.
  const target = existed ? await realpath(subject.path) : subject.path;
  const mode = existed ? (await stat(target)).mode & 0o777 : 0o600;

  const backupDir = join(options.appliesDir, subject.applyId);
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  await chmod(backupDir, 0o700);
  if (file.bytes === null)
    await writeFile(join(backupDir, ROUTE_BACKUP.absent), "", { mode: 0o600 });
  else await writeFile(join(backupDir, ROUTE_BACKUP.before), file.bytes, { mode: 0o600 });
  await writeFile(join(backupDir, ROUTE_BACKUP.after), after, { mode: 0o600 });
  // The record comes before the write, so a `settings.json` that holds the routed change is always a route the apply
  // row knows about (ADR 0205, decision 8). A rollback can undo it and a second approve can finish it, whichever of
  // the two steps fails.
  options.routed({
    path: subject.path,
    existed,
    backupDir,
    beforeName: existed ? ROUTE_BACKUP.before : ROUTE_BACKUP.absent,
    afterName: ROUTE_BACKUP.after,
  });
  try {
    await writeAtomic(target, after, mode);
  } catch (error) {
    // Nothing of the change is on disk, so there is nothing to put back: only the record has to go.
    try {
      options.unrouted(subject.applyId);
    } catch (back) {
      throw new ApiError(
        500,
        "route_record_left",
        `pi-spore could not write ${target}${errnoOf(error)} and could not take the route record back${errnoOf(back)}. The route is recorded and ${target} does not hold it: approve again to write it, or roll the apply back to undo it`,
      );
    }
    throw new ApiError(
      500,
      "route_write_failed",
      `pi-spore could not write ${target}${errnoOf(error)}, so the route was not applied and its record is gone: fix that and approve again`,
    );
  }
  const { contextWindow, concurrency } = subject.target;
  return `Routed spore/auto to ${subject.target.model} as a local target: a ${contextWindow} token context window and ${concurrency} ${concurrency === 1 ? "session" : "sessions"} at once (apply ${subject.applyId}).`;
}
