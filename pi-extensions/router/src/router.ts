import {
  type Api,
  type AssistantMessage,
  getSupportedThinkingLevels,
  type Model,
  type ModelTypeMap,
} from "@earendil-works/pi-ai";
import type {
  ExtensionContext,
  ModelRoute,
  ModelRouteRequest,
} from "@earendil-works/pi-coding-agent";
import Type from "typebox";
import { Check } from "typebox/value";
import {
  type DecideInput,
  type Decision,
  decide,
  escalation,
  ladderChoice,
  type Route,
  type Rung,
  usageKey,
} from "./decide.js";
import { contentText, type Estimate, estimateTokens } from "./estimate.js";
import { hasImages, reviewedInputs } from "./inputs.js";
import {
  INPUT_QUESTION,
  type JevAnswers,
  MAX_PROMPT_CHARS,
  QUESTIONS,
  readAnswers,
  WORKER_BRIEF,
} from "./jev.js";
import type { LocalLocks } from "./lock.js";
import { appendRecord, type Measured, type RoutingRecord } from "./records.js";
import {
  type LadderEntry,
  type LocalTarget,
  loadSettings,
  parse,
  type RouterSettings,
  splitModel,
  type ThinkingLevel,
  thinkingLevelIssue,
} from "./settings.js";
import { measureLocal, readRouterStats } from "./stats.js";
import { ULTRA, ultraView } from "./ultra.js";
import {
  type PlanState,
  planState,
  readHeaders,
  readPlan,
  readStreamEvent,
  recordUltraMessage,
  writeReading,
} from "./usage.js";

/** Router state on the session branch (Pi stores it as a `pi.virtual-model-state` entry). */
export interface RouterState {
  route: Exclude<Route, "wait">;
  rung: Rung;
  /** The ladder plan the session draws on. Absent for a local session when every plan was full. */
  plan?: string;
  /** `provider/id` the session is pinned to. */
  model: string;
  /** The level the router uses for the model, not the one the user picked for `spore/auto`. */
  thinking: ThinkingLevel;
  /** Failed requests in a row on the model. */
  failures: number;
  decidedAt: number;
  reasons: string[];
  reviewedTask?: string;
  stageTurn?: string;
}

function parseLocalPin(value: string) {
  return parse(
    Type.Object({
      model: Type.String({ minLength: 1 }),
      thinking: Type.String({ minLength: 1 }),
      rung: Type.Union([Type.Literal(1), Type.Literal(2)]),
      turn: Type.String({ minLength: 1 }),
    }),
    JSON.parse(value),
    "local stage pin",
  );
}

export function checkLocalResume(raw: string, saved: unknown) {
  const { model, thinking, rung, turn } = parseLocalPin(raw);
  const expected = Type.Object({
    route: Type.Literal("local"),
    model: Type.Literal(model),
    thinking: Type.Literal(thinking),
    rung: Type.Literal(rung),
    stageTurn: Type.Literal(turn),
  });
  if (!Check(expected, saved))
    throw new Error(
      `Saved route does not match local stage pin ${model} (${thinking}) for this turn`,
    );
}

export type RouterRequest = ModelRouteRequest<RouterState>;

/** Thrown when no plan has room: Pi ends the request with this message (the task waits for a reset). */
export class NoRoomError extends Error {
  override name = "NoRoomError";
}

/** A setting is wrong. Pi ends the request with its message; the router does not fall back. */
export class RouterConfigError extends Error {
  override name = "RouterConfigError";
}

export interface RouterDeps {
  /** pi-spore's home folder (`~/.pi-spore`). */
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /** The lock files; throws when they cannot exist (no `XDG_RUNTIME_DIR`). */
  locks(): LocalLocks;
  /** Whether a target answers on its health URL. */
  healthy(url: string, signal?: AbortSignal): Promise<boolean>;
  /** Tells other extensions a request goes to a local provider; returns the promises they asked the router to await. */
  announceLocal(
    target: { provider: string; modelId: string },
    ctx: ExtensionContext,
  ): Promise<unknown>[];
  isOverflow(message: AssistantMessage, contextWindow?: number): boolean;
}

/** How long to wait between looks at a busy local target's lock. */
const LOCK_POLL_MS = 1_000;
const STATUS_KEY = "pi-spore-router";
const SESSION_HINT = "Start a new session to choose a new route.";

function lastUserText(messages: RouterRequest["messages"]): string {
  const message = messages.filter((candidate) => candidate.role === "user").at(-1);
  return message ? contentText(message.content) : "";
}

function workerBrief(message: string): string {
  const start = message.indexOf(WORKER_BRIEF);
  return start < 0 ? "" : message.slice(start + WORKER_BRIEF.length);
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The fields of a decision that every routing record carries. */
function decisionFields(decision: Decision) {
  return {
    route: decision.route,
    rung: decision.rung,
    ...(decision.plan ? { plan: decision.plan } : {}),
    ...(decision.model ? { model: decision.model } : {}),
    ...(decision.thinking ? { thinking: decision.thinking } : {}),
    reasons: decision.reasons,
    ...(decision.resetsAt !== undefined ? { resetsAt: decision.resetsAt } : {}),
  };
}

interface Routing {
  ctx: ExtensionContext;
  settings: RouterSettings;
  warnings: string[];
}

function lookup(ctx: ExtensionContext, ref: string): Model<Api> | undefined {
  const { provider, id } = splitModel(ref);
  return ctx.modelRegistry.find(provider, id);
}

const ladderPath = (i: number, j: number) => `router.ladders[${i}].rungs[${j}]`;
function ladderEntry(settings: RouterSettings, rung: Rung, index: number) {
  const { plan, rungs } = settings.ladders[index] as RouterSettings["ladders"][number];
  return { plan, entry: rungs[rung - 1] as LadderEntry, setting: ladderPath(index, rung - 1) };
}
const localPath = (i: number) => `router.localTargets[${i}]`;
const missingModel = (setting: string, ref: string) =>
  `${setting}.model ${ref} is not in Pi's model catalog`;

function checkCatalog(settings: RouterSettings, ctx: ExtensionContext): string[] {
  const warnings: string[] = [];
  const check = (setting: string, entry: LadderEntry, local = false) => {
    const model = lookup(ctx, entry.model);
    if (!model) {
      if (!local) warnings.push(missingModel(setting, entry.model));
      return;
    }
    const issue = thinkingLevelIssue(
      setting,
      entry.model,
      entry.thinking,
      getSupportedThinkingLevels(model),
    );
    if (issue) warnings.push(issue);
  };
  settings.ladders.forEach((ladder, i) => {
    ladder.rungs.forEach((entry, j) => {
      if (!entry.runtime || entry.runtime === "pi") check(ladderPath(i, j), entry);
    });
  });
  settings.localTargets.forEach((target, i) => {
    check(localPath(i), target, true);
  });
  return warnings;
}

function checkedRoute(
  ctx: ExtensionContext,
  setting: string,
  ref: string,
  thinking: ThinkingLevel,
  detail?: string,
) {
  const invalid = (issue: string) => new RouterConfigError(detail ? `${issue}. ${detail}` : issue);
  const model = lookup(ctx, ref);
  if (!model) throw invalid(missingModel(setting, ref));
  const issue = thinkingLevelIssue(setting, ref, thinking, getSupportedThinkingLevels(model));
  if (issue) throw invalid(issue);
  return { model, thinkingLevel: thinking };
}

/**
 * The `spore/auto` router and the usage tap. One instance per Pi process. It holds
 * the local slots this process took, released when the agent run settles or the session shuts down.
 */
export class Router {
  private readonly held = new Map<string, string>();

  constructor(private readonly deps: RouterDeps) {}

  async route(request: RouterRequest, ctx: ExtensionContext): Promise<ModelRoute<RouterState>> {
    // Settings errors end the request: there is no ladder to fall back to.
    const settings = await loadSettings(this.deps.home);
    const pin = this.deps.env.PI_SPORE_LOCAL_PIN;
    if (pin && this.deps.env.PI_SPORE_CHAT_KIND === "stage")
      return this.localStage(pin, request, ctx, settings);
    const warnings = checkCatalog(settings, ctx);
    if (warnings.length) ctx.ui.notify(`spore/auto: ${warnings.join("; ")}`, "warning");
    const routing = { ctx, settings, warnings };
    try {
      return await this.routeOrThrow(request, routing);
    } catch (error) {
      if (
        error instanceof RouterConfigError ||
        error instanceof NoRoomError ||
        request.signal?.aborted
      )
        throw error;
      return this.fallBack(request, routing, error);
    }
  }

  private async localStage(
    raw: string,
    request: RouterRequest,
    ctx: ExtensionContext,
    settings: RouterSettings,
  ): Promise<ModelRoute<RouterState>> {
    const { model, thinking, rung, turn } = parseLocalPin(raw);
    const target = settings.localTargets.find((t) => t.model === model && t.thinking === thinking);
    if (!target)
      throw new RouterConfigError(`Pinned local target ${model} (${thinking}) is unavailable`);
    const route = checkedRoute(ctx, "local stage pin", model, target.thinking);
    const { state, reason, previous } = request;
    const denied = "Local task grant missing or spent; start a fresh pass";
    if (rung === 2 && this.reviewedTask !== turn) throw new RouterConfigError(denied);
    if (hasImages(request) && !route.model.input.includes("image"))
      throw new RouterConfigError(`${model} cannot inspect images`);
    if (reason === "direct") {
      // Pi passes no branch state and sizes compaction input only after resolving the model.
      if (
        previous &&
        (`${previous.model.provider}/${previous.model.id}` !== model ||
          (previous.thinkingLevel !== undefined && previous.thinkingLevel !== thinking))
      )
        throw new RouterConfigError(
          `Previous response does not match local stage pin ${model} (${thinking})`,
        );
    } else {
      const message = lastUserText(request.messages);
      const promptTurn = message.match(/^Turn: (.+)$/m)?.[1];
      // Follow-ups from the pipeline end with the open turn. A new task puts it before the brief.
      const sameTurn = state
        ? (state.stageTurn ?? state.reviewedTask) === turn &&
          state.model === model &&
          state.thinking === thinking &&
          state.rung === rung &&
          (reason === "user"
            ? message.trimEnd().endsWith(`\nTurn: ${turn}`) && !message.includes(WORKER_BRIEF)
            : !promptTurn || promptTurn === turn)
        : reason === "user" && promptTurn === turn;
      if (!sameTurn) throw new RouterConfigError(denied);
      if (!state) {
        const estimate = await estimateTokens(
          ctx.getSystemPrompt(),
          request.messages,
          message,
          ctx.cwd,
        );
        if (
          estimate.total >
          Math.floor(Math.min(target.contextWindow, route.model.contextWindow) * target.budget)
        )
          throw new RouterConfigError(`Actual stage prompt exceeds ${model} local budget`);
      }
    }
    if (!state && !this.held.has(model)) {
      const queue = await this.deps.locks().queue(model, target.concurrency);
      if (queue.busy && queue.waiting >= settings.maxQueued)
        throw new RouterConfigError(`${model} local queue full`);
    }
    await this.holdLocal(target, ctx, request.signal);
    if (reason === "direct") return route;
    return {
      ...route,
      state: {
        route: "local",
        rung,
        model,
        thinking: target.thinking,
        failures: 0,
        decidedAt: this.deps.now(),
        stageTurn: turn,
        reasons: ["Pipeline stage pin"],
      },
    };
  }

  /** Records plan windows from a provider response's headers. */
  async onResponse(headers: Readonly<Record<string, string>>): Promise<void> {
    for (const reading of readHeaders(headers)) {
      await writeReading(this.deps.home, reading, this.deps.now());
    }
  }

  /** Records plan windows from a provider stream event (Codex over WebSocket). */
  async onStreamEvent(data: unknown): Promise<void> {
    const reading = readStreamEvent(data);
    if (reading) await writeReading(this.deps.home, reading, this.deps.now());
  }

  async onMessageEnd(message: unknown): Promise<void> {
    await recordUltraMessage(this.deps.home, message, this.deps.now());
  }

  /** Frees this process's local slots: the run is over, so another session may use the target. */
  async releaseAll(): Promise<void> {
    const paths = [...this.held.values()];
    this.held.clear();
    if (paths.length === 0) return;
    const locks = this.deps.locks();
    await Promise.all(paths.map((path) => locks.release(path)));
  }

  private async routeOrThrow(
    request: RouterRequest,
    routing: Routing,
  ): Promise<ModelRoute<RouterState>> {
    const { ctx, settings } = routing;
    // A state from before rungs existed has no rung: decide again once.
    const state = request.state?.rung === undefined ? undefined : request.state;

    if (request.reason === "direct") {
      // Compaction summaries and other side requests: stay on the model that answered last.
      if (!request.previous) {
        const { entry, setting } = await this.fallbackEntry(settings, 1);
        return checkedRoute(ctx, setting, entry.model, entry.thinking);
      }
      const { model, thinkingLevel } = request.previous;
      return checkedRoute(
        ctx,
        "previous response",
        `${model.provider}/${model.id}`,
        thinkingLevel ?? state?.thinking ?? (await this.fallbackEntry(settings, 1)).entry.thinking,
        SESSION_HINT,
      );
    }
    if (!state) return this.decideNew(request, routing);

    // A new implementation brief in a reused worker must not inherit a local pin.
    if (
      state.route === "local" &&
      request.reason === "user" &&
      this.deps.env.PI_SPORE_STAGE_ROLE === "worker" &&
      lastUserText(request.messages).includes(WORKER_BRIEF)
    ) {
      await this.releaseTarget(state.model);
      return this.decideNew(request, routing);
    }
    if (state.route === "local" && state.rung === 2) {
      if (
        !state.reviewedTask ||
        state.reviewedTask !== this.reviewedTask ||
        request.reason === "user"
      ) {
        return this.escalate(routing, state, "reviewed implementation turn ended");
      }
      if (hasImages(request) && !lookup(ctx, state.model)?.input.includes("image")) {
        return this.escalate(routing, state, "local model cannot inspect images");
      }
    }

    const target =
      state.route === "local"
        ? settings.localTargets.find((candidate) => candidate.model === state.model)
        : undefined;
    if (state.route === "local" && !target) {
      return this.escalate(routing, state, `${state.model} is no longer a local target`);
    }
    let next: RouterState = state;
    // Rung 3 has nowhere to go: its failures pass through.
    if (request.reason === "retry" && request.failed && state.rung < 3) {
      const failed = request.failed.message;
      const contextWindow = target?.contextWindow ?? lookup(ctx, state.model)?.contextWindow;
      const ultra =
        failed.provider === ULTRA ||
        request.failed.model.provider === ULTRA ||
        state.model.startsWith(`${ULTRA}/`);
      let overflow: boolean;
      try {
        overflow = this.deps.isOverflow(failed, contextWindow);
      } catch (error) {
        if (ultra) throw new Error("Could not check Google AI Ultra context overflow");
        throw error;
      }
      const errorMessage = ultra
        ? failed.errorMessage?.includes("queue_wait_timeout")
          ? "queue_wait_timeout"
          : "Google AI Ultra request failed"
        : failed.errorMessage;
      const verdict = escalation(state.failures, {
        overflow,
        ...(errorMessage ? { errorMessage } : {}),
      });
      if (verdict.escalate) {
        return this.escalate(routing, state, verdict.reason ?? "failed on the model");
      }
      if (verdict.failures !== state.failures) next = { ...state, failures: verdict.failures };
    } else if (state.failures > 0) {
      next = { ...state, failures: 0 };
    }
    const route = checkedRoute(ctx, "pinned route", state.model, state.thinking, SESSION_HINT);
    if (target) {
      try {
        await this.holdLocal(target, ctx, request.signal);
      } catch (error) {
        if (request.signal?.aborted) throw error;
        return this.escalate(routing, state, `local target not ready: ${errorText(error)}`);
      }
    }
    return {
      ...route,
      ...(next === state ? {} : { state: next }),
    };
  }

  private get reviewedTask() {
    const { env } = this.deps;
    return env.PI_SPORE_CHAT_KIND === "stage" && env.PI_SPORE_STAGE_ROLE === "worker"
      ? env.PI_SPORE_REVIEWED_TASK
      : undefined;
  }

  private async decideNew(
    request: RouterRequest,
    routing: Routing,
  ): Promise<ModelRoute<RouterState>> {
    const { ctx, settings } = routing;
    const plans = await Router.planStates(settings, this.deps);
    const message = lastUserText(request.messages);
    const worker = this.deps.env.PI_SPORE_STAGE_ROLE === "worker";
    const target = settings.localTargets.find((candidate) => lookup(ctx, candidate.model));

    const estimate = await estimateTokens(
      ctx.getSystemPrompt(),
      request.messages,
      message,
      ctx.cwd,
    );
    const brief = worker ? workerBrief(message) : message;
    const reviewed =
      !!this.reviewedTask &&
      !request.state &&
      request.reason === "user" &&
      message.match(/^Turn: (.+)$/m)?.[1] === this.reviewedTask;
    const { decision: initial, details } = await Router.initial({
      settings,
      plans,
      estimate,
      brief,
      reviewed,
      cwd: ctx.cwd,
      images: hasImages(request),
      target,
      supported: target && lookup(ctx, target.model)?.input,
      deps: this.deps,
      classify: (prior) => this.classify(settings, brief, ctx, request.signal, prior),
    });
    let decision = initial;
    if (decision.route === "local" && target) {
      checkedRoute(
        ctx,
        localPath(settings.localTargets.indexOf(target)),
        target.model,
        target.thinking,
      );
      try {
        await this.holdLocal(target, ctx, request.signal);
      } catch (error) {
        if (request.signal?.aborted) throw error;
        const choice = ladderChoice(settings, decision.rung, plans);
        decision = {
          ...choice,
          rung: decision.rung,
          pressure: decision.pressure,
          threshold: decision.threshold,
          reasons: [
            ...decision.reasons,
            `local target not ready: ${errorText(error)}`,
            ...choice.reasons,
          ],
        };
      }
    }
    return this.finish(routing, {
      at: this.deps.now(),
      kind: "initial",
      ...decisionFields(decision),
      ...details,
    });
  }

  static async initial({
    settings,
    plans,
    estimate,
    brief,
    reviewed,
    cwd,
    images: attached,
    target,
    supported,
    deps,
    classify,
    skip,
    missing,
  }: {
    settings: RouterSettings;
    plans: DecideInput["plans"];
    estimate: Estimate;
    brief: string;
    reviewed: boolean;
    cwd: string;
    images: boolean;
    target: LocalTarget | undefined;
    supported: readonly string[] | undefined;
    deps: Pick<RouterDeps, "home" | "locks" | "now">;
    classify(prior?: JevAnswers): Promise<JevAnswers | { error: string }>;
    skip?: DecideInput["skip"];
    missing?: string;
  }) {
    let jev = await classify();
    let budget: number | undefined;
    let local: DecideInput["local"] = { missing: missing ?? "no local target in the catalog" };
    let measured: Measured | undefined;
    const statsReasons: string[] = [];
    if (target) {
      try {
        const stats = await readRouterStats(deps.home);
        if (stats) measured = measureLocal(stats, target.model, estimate.total, deps.now());
      } catch (error) {
        measured = { model: target.model, ignored: errorText(error) };
        statsReasons.push(`router stats ignored: ${errorText(error)}`);
      }
      budget = Math.floor(target.contextWindow * target.budget);
      try {
        const queue = await deps.locks().queue(target.model, target.concurrency);
        const { calls, prefillTps, firstTokenSeconds } = measured ?? {};
        local = {
          model: target.model,
          budget,
          thinking: target.thinking,
          queue,
          ...(calls !== undefined && prefillTps !== undefined && firstTokenSeconds !== undefined
            ? { measured: { calls, prefillTps, firstTokenSeconds } }
            : {}),
        };
      } catch (error) {
        local = { missing: errorText(error) };
      }
    }

    const input: DecideInput = {
      settings,
      local,
      estimate: estimate.total,
      plans,
      ...(skip && { skip }),
    };
    let decision = decide({ ...input, jev });
    if (decision.rung === 2 && reviewed && !("error" in jev)) {
      jev = await classify(jev);
      let inputs: DecideInput["reviewed"];
      if (!("error" in jev)) {
        const required = await reviewedInputs(cwd, brief, estimate.namedFiles, jev, settings);
        const images = required === "image" || attached;
        if (required === "missing reference") inputs = required;
        else if (
          target &&
          (!supported?.includes("text") || (images && !supported.includes("image")))
        )
          inputs = "unsupported input";
        else inputs = "ready";
      }
      decision = decide({ ...input, jev, ...(inputs ? { reviewed: inputs } : {}) });
    }
    if (statsReasons.length > 0) {
      decision = { ...decision, reasons: [...decision.reasons, ...statsReasons] };
    }
    return {
      decision,
      details: {
        estimate: estimate.total,
        ...(budget !== undefined ? { budget } : {}),
        jev,
        threshold: decision.threshold,
        heavyThreshold: settings.heavyThreshold,
        pressure: decision.pressure,
        ...(measured ? { measured } : {}),
        usage: Object.values(plans).flatMap((plan) => plan.notes),
      },
    };
  }

  /** Moves a session up one rung, on the first plan with room, and records why. */
  private async escalate(
    routing: Routing,
    state: RouterState,
    reason: string,
  ): Promise<ModelRoute<RouterState>> {
    const { settings } = routing;
    await this.releaseTarget(state.model);
    const plans = await Router.planStates(settings, this.deps);
    const rung = (state.rung + 1) as Rung;
    const choice = ladderChoice(settings, rung, plans);
    const decision: Decision = {
      ...choice,
      rung,
      reasons: [reason, ...choice.reasons],
      pressure: false,
      threshold: settings.threshold,
    };
    return this.finish(routing, {
      at: this.deps.now(),
      kind: "escalation",
      ...decisionFields(decision),
      usage: Object.values(plans).flatMap((plan) => plan.notes),
    });
  }

  private async finish(
    { ctx, settings, warnings }: Routing,
    decision: RoutingRecord & ReturnType<typeof decisionFields>,
  ): Promise<ModelRoute<RouterState>> {
    const { model, thinking } = decision;
    const reasons = [...decision.reasons, ...warnings];
    if (decision.route === "wait" || !model || !thinking) {
      await this.record(ctx, { ...decision, reasons });
      const when = decision.resetsAt ? ` until ${new Date(decision.resetsAt).toISOString()}` : "";
      throw new NoRoomError(`No plan has room${when}: ${decision.reasons.join("; ")}`);
    }
    const setting =
      decision.route === "local"
        ? localPath(settings.localTargets.findIndex((target) => target.model === model))
        : ladderPath(
            settings.ladders.findIndex((ladder) => ladder.plan === decision.plan),
            decision.rung - 1,
          );
    const route = checkedRoute(ctx, setting, model, thinking);
    await this.record(ctx, { ...decision, reasons });
    const label = decision.route === "local" ? "local" : decision.plan;
    ctx.ui.notify(
      `spore/auto: rung ${decision.rung} ${label} → ${model} (${thinking}) (${decision.reasons.join("; ")})`,
      "info",
    );
    return {
      ...route,
      state: {
        route: decision.route,
        rung: decision.rung,
        ...(decision.route === "local" && decision.rung === 2 && this.reviewedTask
          ? { reviewedTask: this.reviewedTask }
          : {}),
        ...(decision.plan ? { plan: decision.plan } : {}),
        model,
        thinking,
        failures: 0,
        decidedAt: this.deps.now(),
        reasons,
      },
    };
  }

  private async fallbackEntry(settings: RouterSettings, rung: Rung) {
    let index = settings.ladders.findIndex(
      ({ rungs }) => (rungs[rung - 1]?.runtime ?? "pi") === "pi",
    );
    if (index < 0)
      throw new NoRoomError(
        `No Pi ladder for rung ${rung}; configure a Pi entry in router.ladders`,
      );
    const reasons: string[] = [];
    // Preserve first-ladder fallback unless it could bypass a confirmed Ultra rejection.
    if (settings.ladders.some(({ rungs }) => rungs[rung - 1]?.model.startsWith(`${ULTRA}/`))) {
      const plans = await Router.planStates(settings, this.deps);
      if (plans[ULTRA]?.room === "full") {
        const choice = ladderChoice(settings, rung, plans);
        if (!choice.model) throw new NoRoomError(`No plan has room: ${choice.reasons.join("; ")}`);
        index = settings.ladders.findIndex(
          ({ plan, rungs }) =>
            plan === choice.plan &&
            rungs[rung - 1]?.model === choice.model &&
            (rungs[rung - 1]?.runtime ?? "pi") === "pi",
        );
        reasons.push(...choice.reasons);
      }
    }
    return { ...ladderEntry(settings, rung, index), reasons };
  }

  /** The router's own failure: pin the session to rung 3 and record why. */
  private async fallBack(
    request: RouterRequest,
    { ctx, settings, warnings }: Routing,
    error: unknown,
  ): Promise<ModelRoute<RouterState>> {
    const { plan, entry, setting, reasons: skipped } = await this.fallbackEntry(settings, 3);
    const reasons = [`router error: ${errorText(error)}`, ...skipped, ...warnings];
    const route = checkedRoute(
      ctx,
      setting,
      entry.model,
      entry.thinking,
      `Fallback after ${reasons[0]}`,
    );
    await this.record(ctx, {
      at: this.deps.now(),
      kind: "error",
      route: "cloud",
      rung: 3,
      plan,
      model: entry.model,
      thinking: entry.thinking,
      reasons,
    }).catch(() => undefined);
    ctx.ui.notify(
      `spore/auto: rung 3 ${plan} → ${entry.model} (${entry.thinking}) (${reasons[0]})`,
      "warning",
    );
    return {
      ...route,
      ...(request.reason === "direct"
        ? {}
        : {
            state: {
              route: "cloud",
              rung: 3,
              plan,
              model: entry.model,
              thinking: entry.thinking,
              failures: 0,
              decidedAt: this.deps.now(),
              reasons,
            },
          }),
    };
  }

  private async classify(
    settings: RouterSettings,
    brief: string,
    ctx: ExtensionContext,
    signal: AbortSignal | undefined,
    prior?: JevAnswers,
  ): Promise<JevAnswers | { error: string }> {
    if (!brief.trim()) return { error: "no task text for classification" };
    if (brief.length > MAX_PROMPT_CHARS) {
      return { error: `task exceeds classifier limit of ${MAX_PROMPT_CHARS} characters` };
    }
    const { provider, id } = splitModel(settings.classifier);
    let ultra = provider === ULTRA;
    let classifier: ModelTypeMap["classifier"] | undefined;
    try {
      classifier = ctx.modelRegistry.findOfType("classifier", provider, id);
      if (!classifier) return { error: `classifier ${settings.classifier} is not in the catalog` };
      ultra ||= classifier.provider === ULTRA;
      const result = await ctx.modelRegistry.classify(
        classifier,
        { state: { prompt: brief }, questions: prior ? INPUT_QUESTION : QUESTIONS },
        signal ? { signal } : {},
      );
      ultra ||= result?.provider === ULTRA;
      return readAnswers(result, prior);
    } catch (error) {
      const failure = ultra ? new Error("Google AI Ultra classifier failed") : error;
      if (!classifier || signal?.aborted) throw failure;
      return { error: errorText(failure) };
    }
  }

  static async planStates(
    settings: RouterSettings,
    deps: Pick<RouterDeps, "home" | "now">,
  ): Promise<Record<string, PlanState>> {
    const names = new Set<string>();
    for (const { plan, rungs } of settings.ladders) {
      for (const entry of rungs) {
        const key = usageKey(plan, entry.model, entry.runtime);
        if (key) names.add(key);
      }
    }
    const options = {
      maxAgeMs: settings.usageMaxAgeMinutes * 60_000,
      weekly: settings.pressure.weekly,
      fiveHour: settings.pressure.fiveHour,
    };
    const now = deps.now();
    const states: Record<string, PlanState> = {};
    for (const plan of [...names].sort()) {
      try {
        const snapshot = await readPlan(deps.home, plan);
        if (plan === ULTRA && snapshot) {
          const view = ultraView(snapshot, now, options.maxAgeMs);
          const full = view?.exhaustion && !view.exhaustion.stale;
          states[plan] = {
            plan,
            room: full ? "full" : "unknown",
            pressure: false,
            notes: [`${plan}: ${full ? "monthly allowance exhausted" : "remaining unknown"}`],
          };
        } else {
          states[plan] = planState(plan, snapshot, now, options);
        }
      } catch (error) {
        states[plan] = {
          plan,
          room: "unknown",
          pressure: false,
          notes: [`${plan}: ${errorText(error)}`],
        };
      }
    }
    return states;
  }

  /**
   * Holds a slot on the target for this run, waiting while other sessions use it, then lets the extension that runs
   * the target start it and checks its health URL. Strata itself stays with `strata-model.ts`.
   */
  private async holdLocal(
    target: LocalTarget,
    ctx: ExtensionContext,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (this.held.has(target.model)) return;
    const locks = this.deps.locks();
    const session = ctx.sessionManager.getSessionId();
    const { provider, id } = splitModel(target.model);
    // The wait file tells other sessions the queue is not empty.
    let waitFile: string | undefined;
    try {
      for (;;) {
        const path = await locks.tryAcquire(target.model, target.concurrency, session);
        if (path) {
          this.held.set(target.model, path);
          break;
        }
        if (!waitFile) {
          waitFile = await locks.joinQueue(target.model, session);
          ctx.ui.setStatus(STATUS_KEY, `Waiting for ${id}`);
          ctx.ui.notify(`Waiting for ${id}: another session is using it`, "info");
        }
        await this.deps.sleep(LOCK_POLL_MS, signal);
      }
    } finally {
      if (waitFile) {
        ctx.ui.setStatus(STATUS_KEY, undefined);
        await locks.leaveQueue(waitFile);
      }
    }
    try {
      await Promise.all(this.deps.announceLocal({ provider, modelId: id }, ctx));
      if (target.healthUrl && !(await this.deps.healthy(target.healthUrl, signal))) {
        throw new Error(`${target.model} does not answer at ${target.healthUrl}`);
      }
    } catch (error) {
      await this.releaseTarget(target.model);
      throw error;
    }
  }

  private async releaseTarget(model: string): Promise<void> {
    const path = this.held.get(model);
    if (!path) return;
    this.held.delete(model);
    await this.deps.locks().release(path);
  }

  private async record(
    ctx: ExtensionContext,
    record: Omit<RoutingRecord, "sessionId" | "sessionFile" | "cwd" | "agentId" | "workspaceId">,
  ): Promise<void> {
    const { env } = this.deps;
    const sessionFile = ctx.sessionManager.getSessionFile();
    await appendRecord(this.deps.home, {
      ...record,
      sessionId: ctx.sessionManager.getSessionId(),
      ...(sessionFile ? { sessionFile } : {}),
      cwd: ctx.cwd,
      ...(env.PI_SPORE_AGENT_ID ? { agentId: env.PI_SPORE_AGENT_ID } : {}),
      ...(env.PI_SPORE_WORKSPACE_ID ? { workspaceId: env.PI_SPORE_WORKSPACE_ID } : {}),
    });
  }
}
