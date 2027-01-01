import { GOOD, HEAVY_QUESTIONS, type JevAnswers, type Question } from "./jev.js";
import type { LadderEntry, RouterSettings, StageRuntime, ThinkingLevel } from "./settings.js";
import { ULTRA } from "./ultra.js";
import type { PlanState } from "./usage.js";

export interface DecideInput {
  settings: RouterSettings;
  /** Without a stage policy only Pi can serve a request. */
  skip?: (entry: LadderEntry) => string | undefined;
  /** The local target that would take the task, or why there is none. */
  local:
    | {
        model: string;
        budget: number;
        thinking: ThinkingLevel;
        /** Sessions using the target's slots, and sessions waiting for one. */
        queue: { busy: boolean; waiting: number };
        /** The target's measured cold prefill speed and the estimated first-token time of this task. */
        measured?: { calls: number; prefillTps: number; firstTokenSeconds: number };
      }
    | { missing: string };
  /** Token estimate of the task (brief, named files, conversation). */
  estimate: number;
  /** Good-answer probabilities, or why the classifier gave none. Undefined when it was not asked. */
  jev?: JevAnswers | { error: string };
  /** Usage state by plan name. */
  plans: Readonly<Record<string, PlanState>>;
  /** Only for a fresh implementation with mandatory downstream review and gates. */
  reviewed?: "ready" | "missing reference" | "unsupported input";
}

export type Rung = 1 | 2 | 3;
export type Route = "local" | "cloud" | "wait";

export interface Decision {
  route: Route;
  rung: Rung;
  /** The ladder plan whose usage the task draws on. Absent for `wait`, and for local when every plan is full. */
  plan?: string;
  /** The model to send to, `provider/id`. Absent for `wait`. */
  model?: string;
  /** The thinking level the router uses for the model. Absent for `wait`. */
  thinking?: ThinkingLevel;
  runtime?: StageRuntime;
  reasons: string[];
  /** Usage pressure on the first plan that is not full. */
  pressure: boolean;
  /** Confidence required for straightforward. */
  threshold: number;
  /** For `wait`: the first reset of a full window, epoch ms. */
  resetsAt?: number;
}

/** Ultra is a physical provider pool, even on a mixed ladder or under a custom label. */
export function usageKey(plan: string, model: string, runtime?: StageRuntime): string | undefined {
  if (runtime === "codex") return "codex";
  if (runtime === "antigravity") return undefined;
  if (model.startsWith(`${ULTRA}/`)) return ULTRA;
  return plan === ULTRA ? undefined : plan;
}

/**
 * The rung's model on the first plan that is not full, or `wait` when every plan is full. Also used to
 * move a session up a rung.
 */
export function ladderChoice(
  settings: RouterSettings,
  rung: Rung,
  plans: Readonly<Record<string, PlanState>>,
  skip: DecideInput["skip"] = ({ runtime }) =>
    runtime && runtime !== "pi" ? "not a Pi rung" : undefined,
): Pick<Decision, "route" | "plan" | "model" | "thinking" | "runtime" | "reasons" | "resetsAt"> {
  const reasons: string[] = [];
  const resets: number[] = [];
  let skipped = false;
  for (const { plan, rungs } of settings.ladders) {
    const entry = rungs[rung - 1] as LadderEntry;
    const { model, thinking, runtime } = entry;
    const why = skip(entry);
    if (why) {
      skipped = true;
      reasons.push(`${plan} · ${runtime ?? "pi"} ${model}: ${why}`);
      continue;
    }
    const key = usageKey(plan, model, runtime);
    const state = key ? plans[key] : undefined;
    if (state?.room === "full") {
      reasons.push(
        key === ULTRA
          ? `${plan}: Google AI Ultra monthly allowance exhausted`
          : `${key} plan is full${runtime === "codex" ? ` (${plan} · ${model})` : ""}`,
      );
      if (state.resetsAt !== undefined) resets.push(state.resetsAt);
      continue;
    }
    if (state?.room !== "room")
      reasons.push(
        `${runtime === "antigravity" ? "Antigravity" : (key ?? plan)} usage unknown, treated as room`,
      );
    return { route: "cloud", plan, model, thinking, ...(runtime && { runtime }), reasons };
  }
  return {
    route: "wait",
    reasons: [...reasons, skipped ? "no eligible plan" : "every plan is full"],
    ...(resets.length > 0 ? { resetsAt: Math.min(...resets) } : {}),
  };
}

const probability = (question: Question, answers: JevAnswers, bar: number): string =>
  `${question}: ${GOOD[question]} ${answers[question].toFixed(2)} < ${bar}`;

function rungFor(input: DecideInput, threshold: number): { rung: Rung; why: string[] } {
  const { settings, jev, estimate } = input;
  if (!jev) return { rung: 3, why: ["classifier not asked"] };
  if ("error" in jev) return { rung: 3, why: [jev.error] };

  const bar = (question: Question) =>
    HEAVY_QUESTIONS.includes(question) ? settings.heavyThreshold : settings.threshold;
  const failures = (...questions: Question[]) =>
    questions.filter((q) => jev[q] < bar(q)).map((q) => probability(q, jev, bar(q)));
  const unresolved = failures("bounded", "explicit", "design");
  if (estimate > settings.large) {
    unresolved.push(`estimate ${estimate} tokens is over router.large ${settings.large}`);
  }
  if (unresolved.length) return { rung: 3, why: unresolved };

  const substantial = failures("visual", "foundational");
  if (!substantial.length && jev.straightforward >= threshold) {
    return { rung: 1, why: [`routine task; straightforward reaches ${threshold}`] };
  }
  if (input.reviewed === "missing reference") {
    return { rung: 3, why: ["required reference missing or uncertain"] };
  }
  return {
    rung: 2,
    why: substantial.length ? substantial : [probability("straightforward", jev, threshold)],
  };
}

/** Why the local target cannot take the task now; undefined when it can. */
function localBlock({ local, estimate, settings }: DecideInput): string | undefined {
  if ("missing" in local) return local.missing;
  if (estimate > local.budget) {
    return `estimate ${estimate} tokens is over the local budget of ${local.budget}`;
  }
  if (local.queue.busy && local.queue.waiting >= settings.maxQueued) {
    return `queue for ${local.model} is ${local.queue.waiting}; router.maxQueued is ${settings.maxQueued}`;
  }
  const { measured } = local;
  const limit = settings.localMaxFirstTokenSeconds;
  if (measured && limit > 0 && measured.firstTokenSeconds > limit) {
    return `local first token about ${measured.firstTokenSeconds} s (${estimate} tokens at ${measured.prefillTps} tok/s over ${measured.calls} calls) is over router.localMaxFirstTokenSeconds ${limit}`;
  }
  return undefined;
}

/**
 * Routes a new task: picks a rung from the Jev answers and the size, then the first plan that is
 * not full. Try local for routine work and eligible reviewed implementation.
 */
export function decide(input: DecideInput): Decision {
  const { settings, local, plans } = input;
  const cheap = ladderChoice(settings, 1, plans, input.skip);
  const key = cheap.plan && cheap.model && usageKey(cheap.plan, cheap.model, cheap.runtime);
  const pressure = !!key && plans[key]?.pressure === true;
  const threshold = pressure ? settings.pressureThreshold : settings.threshold;
  const pressureNote = pressure
    ? [`${cheap.plan} usage pressure: straightforward threshold ${threshold}`]
    : [];

  const { rung, why } = rungFor(input, threshold);
  const choice = rung === 1 ? cheap : ladderChoice(settings, rung, plans, input.skip);
  const rungReasons = why.map((reason) => `rung ${rung}: ${reason}`);
  const base = { rung, pressure, threshold };

  let notLocal: string[] = [];
  if (rung === 2 && input.reviewed !== "ready") {
    notLocal = [
      input.reviewed === "unsupported input"
        ? "local model does not support required inputs"
        : "no reviewed implementation task with required gates",
    ];
  } else if (rung !== 3) {
    if (rung === 2) rungReasons.push("reviewed implementation with required gates");
    const block = localBlock(input);
    if (block === undefined && !("missing" in local)) {
      return {
        route: "local",
        ...base,
        ...(choice.plan === undefined ? {} : { plan: choice.plan }),
        model: local.model,
        thinking: local.thinking,
        reasons: [...rungReasons, ...pressureNote],
      };
    }
    notLocal = [block as string];
  }
  return {
    ...choice,
    ...base,
    reasons: [...rungReasons, ...pressureNote, ...notLocal, ...choice.reasons],
  };
}

/** Failures in a row on a local target before the session moves to the cloud model. */
export const MAX_LOCAL_FAILURES = 2;

/**
 * Whether a failed request moves the session up one rung: at once on a context overflow, else on
 * the second failure in a row. A busy queue (`queue_wait_timeout`) is not a failure.
 */
export function escalation(
  failures: number,
  failed: { overflow: boolean; errorMessage?: string },
): { escalate: boolean; failures: number; reason?: string } {
  if (failed.overflow) return { escalate: true, failures, reason: "context overflow" };
  if (failed.errorMessage?.includes("queue_wait_timeout")) return { escalate: false, failures };
  const next = failures + 1;
  if (next >= MAX_LOCAL_FAILURES) {
    return {
      escalate: true,
      failures: next,
      reason: `failed ${next} times in a row${failed.errorMessage ? `: ${failed.errorMessage}` : ""}`,
    };
  }
  return { escalate: false, failures: next };
}
