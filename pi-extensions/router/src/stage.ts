import { type DecideInput, type Decision, decide, ladderChoice } from "./decide.js";
import { estimateTokens } from "./estimate.js";
import {
  INPUT_QUESTION,
  type JevAnswers,
  MAX_PROMPT_CHARS,
  QUESTIONS,
  readAnswers,
} from "./jev.js";
import { LocalLocks, lockDir } from "./lock.js";
import { appendRecord, type RoutingRecord } from "./records.js";
import { Router } from "./router.js";
import {
  DEFAULT_SETTINGS,
  type LadderEntry,
  type RouterSettings,
  type StageRuntime,
  splitModel,
  thinkingLevelIssue,
} from "./settings.js";

export type StageClassifier = (ref: string, prompt: string, inputs: boolean) => Promise<unknown>;

const classify: StageClassifier = async (ref, prompt, inputs) => {
  const { builtinModels } = await import("@earendil-works/pi-ai/providers/all");
  const models = builtinModels();
  const { provider, id } = splitModel(ref);
  const model = models.getModelOfType("classifier", provider, id);
  if (!model) throw new Error("Unknown classifier");
  return models.classify(
    model,
    { state: { prompt }, questions: inputs ? INPUT_QUESTION : QUESTIONS },
    { signal: AbortSignal.timeout(15000) },
  );
};

interface CatalogModel {
  provider: string;
  id: string;
  thinkingLevels?: readonly string[];
  input?: readonly string[];
  contextWindow?: number;
}

export interface StagePolicy {
  home: string;
  now(): number;
  workspaceId: string;
  cwd: string;
  stage: string;
  brief: string;
  reviewed: boolean;
  settings: RouterSettings;
  runtimes?: StageRuntime[];
  pin?: LadderEntry;
  classifier?: StageClassifier;
  catalog(): Promise<CatalogModel[]>;
  native(runtime: Exclude<StageRuntime, "pi">): Promise<void>;
}

export async function routeStage(policy: StagePolicy): Promise<RoutingRecord> {
  const { home, workspaceId, stage, settings, brief, reviewed, cwd, pin, now } = policy;
  const runtimes = policy.runtimes ?? ["pi"];
  const base = { at: now(), kind: "initial" as const, stage, workspaceId };
  const fail = async (reasons: string[], details?: RoutingRecord): Promise<never> => {
    await appendRecord(home, { ...base, ...details, route: "wait", reasons });
    throw new Error(`Stage ${stage}: ${reasons.join("; ")}`);
  };
  let catalog: Promise<CatalogModel[]> | undefined;
  let missing = "no local target in Pi's catalog";
  const pi = () =>
    (catalog ??= policy.catalog().catch(() => {
      missing = "Pi catalog unavailable; check Pi installation and login";
      return [];
    }));
  const lookup = (models: CatalogModel[], ref: string) =>
    models.find((m) => `${m.provider}/${m.id}` === ref);
  const allowed = ({ runtime = "pi" }: LadderEntry) =>
    runtimes.includes(runtime) ? undefined : "runtime not allowed for this stage";
  const unavailable = async (entry: LadderEntry) => {
    const { runtime = "pi", model, thinking } = entry;
    const restriction = allowed(entry);
    if (restriction) return restriction;
    if (runtime !== "pi") {
      try {
        await policy.native(runtime);
      } catch (error) {
        return (error as Error).message;
      }
      return;
    }
    const found = lookup(await pi(), model);
    if (!found)
      return missing.startsWith("Pi catalog")
        ? missing
        : "not in Pi's available models; check model and login";
    if (found.input && !found.input.includes("text")) return "no text input";
    if (!found.thinkingLevels?.length) return "Pi did not advertise supported thinking levels";
    return thinkingLevelIssue(stage, model, thinking, found.thinkingLevels);
  };
  const isLocal = ({ runtime = "pi", model }: LadderEntry) =>
    runtime === "pi" &&
    (settings.tiers[model] === "local" || settings.localTargets.some((t) => t.model === model));
  if (pin) {
    const issue = isLocal(pin)
      ? 'local targets require tier = "route" and queue admission'
      : await unavailable(pin);
    if (issue)
      return fail([`Pinned ${pin.runtime ?? "pi"} ${pin.model} (${pin.thinking}): ${issue}`]);
    return {
      ...base,
      ...pin,
      runtime: pin.runtime ?? "pi",
      route: "cloud",
      reasons: ["Explicit pipeline pin; no fallback"],
    };
  }
  const estimate = await estimateTokens(
    "",
    [{ role: "user", content: brief, timestamp: base.at }],
    brief,
    cwd,
  );
  const deps = { home, now, locks: () => new LocalLocks(lockDir()) };
  const plans = await Router.planStates(settings, deps);
  const ask = async (prior?: JevAnswers) => {
    if (!brief.trim()) return { error: "no task text for classification" };
    if (brief.length > MAX_PROMPT_CHARS)
      return { error: `task exceeds classifier limit of ${MAX_PROMPT_CHARS} characters` };
    try {
      return readAnswers(
        await (policy.classifier ?? classify)(settings.classifier, brief, !!prior),
        prior,
      );
    } catch {
      return {
        error: `classifier ${settings.classifier} unavailable or invalid; using heavy rung`,
      };
    }
  };
  const jev = await ask();
  const skip: NonNullable<DecideInput["skip"]> = (entry) =>
    allowed(entry) ?? (isLocal(entry) ? "local targets require queue admission" : undefined);
  const { rung } = decide({
    settings,
    plans,
    skip,
    jev,
    estimate: estimate.total,
    local: { missing: "checking eligibility" },
  });
  const hasPi =
    runtimes.includes("pi") &&
    settings.ladders.some((l) => (l.rungs[rung - 1]?.runtime ?? "pi") === "pi");
  const models = hasPi && (rung === 1 || (reviewed && rung === 2)) ? await pi() : [];
  const target = settings.localTargets.find((t) => lookup(models, t.model));
  const local = target && lookup(models, target.model);
  const { decision, details } = await Router.initial({
    settings,
    plans,
    estimate,
    brief,
    reviewed,
    cwd,
    images: false,
    deps,
    skip,
    target:
      target && local?.contextWindow
        ? { ...target, contextWindow: Math.min(target.contextWindow, local.contextWindow) }
        : target,
    supported: local?.input,
    missing: hasPi ? missing : "no Pi local route enabled",
    classify: (prior) => (prior ? ask(prior) : Promise.resolve(jev)),
  });
  const reasons = [...decision.reasons];
  let choice: Pick<Decision, "model" | "thinking" | "runtime" | "route" | "plan" | "resetsAt"> =
    decision;
  const rejected: LadderEntry[] = [];
  while (choice.model && choice.thinking) {
    const runtime = choice.runtime ?? "pi";
    const entry = { runtime, model: choice.model, thinking: choice.thinking };
    const issue = await unavailable(entry);
    if (!issue)
      return {
        ...base,
        ...details,
        route: choice.route,
        rung: decision.rung,
        ...(choice.plan && { plan: choice.plan }),
        ...entry,
        reasons,
      };
    reasons.push(
      `${choice.plan ?? choice.route} · ${runtime} ${entry.model} (${entry.thinking}): ${issue}`,
    );
    if (!policy.runtimes || settings.ladders === DEFAULT_SETTINGS.ladders) break;
    rejected.push(entry);
    const next = ladderChoice(
      settings,
      decision.rung,
      plans,
      (r) =>
        skip(r) ??
        (rejected.some(
          (e) =>
            e.runtime === (r.runtime ?? "pi") && e.model === r.model && e.thinking === r.thinking,
        )
          ? "unavailable"
          : undefined),
    );
    reasons.push(...next.reasons.filter((reason) => !reasons.includes(reason)));
    choice = next;
  }
  if (choice.resetsAt !== undefined)
    reasons.push(`first reset ${new Date(choice.resetsAt).toISOString()}`);
  return fail(reasons, {
    ...base,
    ...details,
    route: "wait",
    rung: decision.rung,
    reasons,
    ...(choice.resetsAt !== undefined && { resetsAt: choice.resetsAt }),
  });
}
