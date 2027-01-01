import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import Type, { type Static, type TSchema } from "typebox";
import { Check, Errors } from "typebox/value";

/** `PI_SPORE_HOME` overrides `~/.pi-spore`, as for the server. */
export function sporeHome(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return env.PI_SPORE_HOME ?? join(homedir(), ".pi-spore");
}

export const TIERS = ["local", "light", "medium", "heavy", "top"] as const;
export type Tier = (typeof TIERS)[number];

type Help = { title: string; description: string };

/** `provider/id`. The id may contain slashes (`openrouter/~typesafe/jev-latest`). `format: "model"` tells a page to
 * offer the chat model picker; a classifier is not a chat model and nothing lists classifiers, so it edits as text. The
 * pattern still checks the value. */
const modelRef = (help: Help, format: "model" | "classifier" = "model") =>
  Type.String({ pattern: "^[^/\\s]+/\\S+$", format, ...help });
const fraction = (help: Help) => Type.Number({ minimum: 0, maximum: 1, ...help });

const TIER_TITLE: Record<Tier, string> = {
  local: "Local",
  light: "Light",
  medium: "Medium",
  heavy: "Heavy",
  top: "Top",
};
const TIER_HELP: Record<Tier, string> = {
  local: "The weakest tier, meant for models you run on your own machine.",
  light: "Small, cheap cloud models for simple tasks.",
  medium: "Mid-range cloud models.",
  heavy: "Strong cloud models for hard tasks.",
  top: "The strongest models. The router never sends work to them.",
};
const TierSchema = Type.Union(
  TIERS.map((tier) =>
    Type.Literal(tier, { title: TIER_TITLE[tier], description: TIER_HELP[tier] }),
  ),
);

const thinkingLevel = (help: Help) =>
  Type.Union(
    [
      Type.Literal("off", { title: "Off", description: "No extra reasoning before the answer." }),
      Type.Literal("minimal", {
        title: "Minimal",
        description: "A very small amount of reasoning.",
      }),
      Type.Literal("low", { title: "Low", description: "A little reasoning." }),
      Type.Literal("medium", { title: "Medium", description: "A moderate amount of reasoning." }),
      Type.Literal("high", { title: "High", description: "A lot of reasoning." }),
      Type.Literal("xhigh", { title: "Extra high", description: "Very much reasoning." }),
      Type.Literal("max", { title: "Max", description: "The most reasoning the model offers." }),
    ],
    help,
  );
/** Narrowed to the levels pi-ai takes, so a value can be passed on as is. */
export type ThinkingLevel = Static<ReturnType<typeof thinkingLevel>> & ModelThinkingLevel;

export function thinkingLevelIssue(
  setting: string,
  ref: string,
  thinking: ThinkingLevel,
  levels: readonly string[],
): string | undefined {
  if (!levels.includes(thinking)) {
    return `${setting}.thinking ${thinking}: ${ref} takes ${levels.join(", ")}`;
  }
}

const LadderEntry = Type.Object(
  {
    runtime: Type.Optional(
      Type.Union(
        [
          Type.Literal("pi", {
            title: "Pi",
            description: "Run with the Pi catalog and extensions.",
          }),
          Type.Literal("codex", {
            title: "Codex",
            description: "Native Codex CLI. Use codex/id with a supported effort.",
          }),
          Type.Literal("antigravity", {
            title: "Antigravity",
            description: "Native agy CLI. Use antigravity/id and low effort.",
          }),
        ],
        {
          title: "Runtime",
          description:
            "Omit for Pi. Native rungs require an allowed runtime in a trusted user pipeline. Use codex/id or antigravity/id and the native effort.",
        },
      ),
    ),
    model: modelRef({
      title: "Model",
      description:
        "The model for this rung, as provider/id, such as anthropic/claude-sonnet-5-5. It must not be a top tier model.",
    }),
    thinking: thinkingLevel({
      title: "Thinking level",
      description:
        "How much the model reasons before it answers. Higher is slower and costs more, but can solve harder tasks. The model must support the level.",
    }),
  },
  { additionalProperties: false },
);

/** A plan's three models, cheapest first. `plan` names the usage file. */
const Ladder = Type.Object(
  {
    plan: Type.String({
      pattern: "^[a-z0-9-]+$",
      title: "Plan name",
      description:
        "Name of the cloud plan, such as claude. Usage comes from usage/<name>.json, except google-ai-ultra rungs always share the provider allowance. Lowercase letters, digits, and hyphens.",
    }),
    rungs: Type.Array(LadderEntry, {
      minItems: 3,
      maxItems: 3,
      title: "Rungs",
      description:
        "Exactly three models, cheapest first. Rung 1 takes easy tasks and rung 3 the hardest.",
    }),
  },
  { additionalProperties: false },
);

const LocalTarget = Type.Object(
  {
    model: modelRef({
      title: "Model",
      description: "The local model, as provider/id. It must not be a top tier model.",
    }),
    thinking: thinkingLevel({
      title: "Thinking level",
      description:
        "How much the local model reasons before it answers. The level you pick for spore/auto has no effect on it.",
    }),
    contextWindow: Type.Integer({
      minimum: 1,
      title: "Context window",
      description:
        "Size of the model's context window, in tokens, such as 131072. With the context budget it limits how big a task the target takes.",
    }),
    budget: Type.Number({
      exclusiveMinimum: 0,
      maximum: 1,
      title: "Context budget",
      description:
        "Share of the context window, above 0 and up to 1, that the brief, the named files, and the conversation may fill. A bigger task goes to the cloud. At 0.5 with 131072 tokens, the limit is 65536.",
    }),
    concurrency: Type.Integer({
      minimum: 1,
      title: "Concurrent sessions",
      description:
        "How many sessions may use the target at once. More wait their turn, up to the queue limit, then go to the cloud.",
    }),
    healthUrl: Type.Optional(
      Type.String({
        pattern: "^https?://",
        title: "Health URL",
        description:
          "An address that answers 2xx when the target can take requests, such as http://127.0.0.1:8080/health. The router checks it before a local route; if it does not answer, the task goes to the cloud instead.",
      }),
    ),
  },
  { additionalProperties: false },
);

const RouterSection = Type.Object(
  {
    classifier: Type.Optional(
      modelRef(
        {
          title: "Classifier model",
          description:
            "The model that reads each new task and answers six questions about it, such as whether it is bounded. The answers decide which rung takes the task. It sees the task text, so pick a model you trust with it. If it fails, the task goes to rung 3, the strongest.",
        },
        "classifier",
      ),
    ),
    stageRoles: Type.Optional(
      Type.Object(
        {
          worker: Type.Optional({
            ...LadderEntry,
            title: "Worker",
            description: "Pin the implementation stage.",
          }),
          reviewer: Type.Optional({
            ...LadderEntry,
            title: "Reviewer",
            description: "Pin independent review.",
          }),
          "adversarial-reviewer": Type.Optional({
            ...LadderEntry,
            title: "Adversarial reviewer",
            description: "Pin adversarial review.",
          }),
        },
        {
          additionalProperties: false,
          title: "Pipeline role pins",
          description:
            "Exact runtime, model and thinking for user stages with runtimes and no tier. No automatic substitution. Omit runtime for Pi.",
        },
      ),
    ),
    ladders: Type.Optional(
      Type.Array(Ladder, {
        minItems: 1,
        title: "Model ladders",
        description:
          "One ladder per cloud plan, such as a Claude or Codex subscription, in order of preference. Each has three models, called rungs, from cheapest to strongest. A task goes to the first plan that is not full.",
      }),
    ),
    localTargets: Type.Optional(
      Type.Array(LocalTarget, {
        minItems: 1,
        title: "Local targets",
        description:
          "Models the router prefers for routine tasks and eligible reviewed implementation (rungs 1 and 2), usually ones that run on your own machine. It uses the first one found in the model catalog when the task fits. This is a preference, not a privacy or billing control: the classifier still reads the task. A busy target may make the task queue first, up to Max queued, and one that is full or unreachable sends it to the cloud.",
      }),
    ),
    threshold: Type.Optional(
      fraction({
        title: "Cheap threshold",
        description:
          "A share from 0 to 1. Confidence that scope is bounded and requirements are explicit must reach this or the task goes to rung 3. A routine task must also be this likely to be straightforward for rung 1, unless usage pressure relaxes that last check.",
      }),
    ),
    heavyThreshold: Type.Optional(
      fraction({
        title: "Heavy threshold",
        description:
          "A share from 0 to 1. Confidence that design and difficult decisions are settled must reach this or the task goes to rung 3. Confidence that work is nonvisual and routine must also reach this on each for rung 1. Usage pressure and exploration never relax these checks.",
      }),
    ),
    large: Type.Optional(
      Type.Integer({
        minimum: 1,
        title: "Large task size",
        description:
          "A task estimated above this many tokens goes to rung 3 (the strongest). The estimate is about four characters per token. Raise it to let bigger tasks use cheaper models.",
      }),
    ),
    maxQueued: Type.Optional(
      Type.Integer({
        minimum: 0,
        title: "Max queued",
        description:
          "Most sessions that may wait for a busy local target. When that many already wait, the task goes to the cloud. 0 never waits.",
      }),
    ),
    localMaxFirstTokenSeconds: Type.Optional(
      Type.Integer({
        minimum: 0,
        title: "Local first-token limit",
        description:
          "Most seconds the local target may take to read a task before it writes anything, estimated from its measured speed on big prompts. A task that would take longer goes to the cloud. 0 means no limit.",
      }),
    ),
    explore: Type.Optional(
      fraction({
        title: "Explore chance",
        description:
          "Legacy setting. No effect: a task that misses the straightforward bar stays on rung 2 and needs review and gates to go local.",
      }),
    ),
    pressureThreshold: Type.Optional(
      fraction({
        title: "Pressure threshold",
        description:
          "A share from 0 to 1 that replaces the cheap threshold for the straightforward question while the first plan with room is under usage pressure.",
      }),
    ),
    pressure: Type.Optional(
      Type.Object(
        {
          weekly: Type.Optional(
            fraction({
              title: "Weekly level",
              description:
                "A share from 0 to 1 of the 7-day usage window. A plan is under pressure when its weekly use is above this.",
            }),
          ),
          fiveHour: Type.Optional(
            fraction({
              title: "5-hour level",
              description:
                "A share from 0 to 1 of the 5-hour usage window. A plan is under pressure when its 5-hour use is at or above this. 1 means only when the window is full.",
            }),
          ),
        },
        {
          additionalProperties: false,
          title: "Usage pressure",
          description:
            "When a plan counts as under usage pressure. Under pressure, the router uses the pressure threshold instead of the cheap threshold.",
        },
      ),
    ),
    usageMaxAgeMinutes: Type.Optional(
      Type.Integer({
        minimum: 1,
        title: "Usage max age",
        description:
          "Minutes after which a reading of a plan's usage is stale and ignored. A plan with no fresh reading counts as having room.",
      }),
    ),
    plans: Type.Optional(
      Type.Record(Type.String(), Type.String({ pattern: "^[a-z0-9-]+$" }), {
        title: "Provider plans",
        description:
          "Maps a provider name to the plan its usage counts against, such as openai-codex to codex. Pipelines use it to check the plan of a pinned model. A provider not listed has no plan.",
      }),
    ),
  },
  { additionalProperties: false },
);

/** The parts of `~/.pi-spore/settings.json` the router reads. Other keys belong to the server. `null` removes a
 * built-in tier. */
const SettingsFile = Type.Object({
  router: Type.Optional(RouterSection),
  tiers: Type.Optional(Type.Record(Type.String(), Type.Union([TierSchema, Type.Null()]))),
});

/** The resolved tier list, with no `null` removals. `additionalProperties` types every value, whatever its key,
 * because the file takes any key; the key format only annotates, so a page that rewrites the whole list keeps an
 * entry it does not recognize. */
const ResolvedTiers = Type.Object(
  {},
  {
    additionalProperties: TierSchema,
    propertyNames: { type: "string", format: "model" },
    title: "Model tiers",
    description:
      "How strong each model is, by provider/id, from local (weakest) to top (strongest). A reviewer can review any worker tier. The router never routes to a top model. A model with no tier cannot be used where a tier is needed.",
  },
);

export type LocalTarget = Static<typeof LocalTarget>;
export type LadderEntry = Static<typeof LadderEntry>;
export type Ladder = Static<typeof Ladder>;

export interface RouterSettings {
  /** Classifier model for the routing questions. */
  classifier: string;
  /** Cloud plans in order of preference. The task goes to the first plan that is not full. */
  ladders: Ladder[];
  stageRoles: NonNullable<Static<typeof RouterSection>["stageRoles"]>;
  localTargets: LocalTarget[];
  /** Least probability of every cheap "good" Jev answer for rung 1. */
  threshold: number;
  /** Fixed bar for visual, design and foundational. */
  heavyThreshold: number;
  /** Rung 3 when the token estimate is above this. */
  large: number;
  /** Most sessions that may wait for a busy local target; more go to the cloud. */
  maxQueued: number;
  /** Local first-token time, in whole seconds, above which the task goes to the cloud. 0 means no limit. */
  localMaxFirstTokenSeconds: number;
  /** Legacy setting retained for compatibility. It no longer changes routing. */
  explore: number;
  /** The straightforward bar under usage pressure. */
  pressureThreshold: number;
  /** Claude usage pressure: weekly above `weekly`, or 5-hour at or above `fiveHour`. */
  pressure: { weekly: number; fiveHour: number };
  /** A plan window seen longer ago than this is stale. */
  usageMaxAgeMinutes: number;
  /** Which subscription plan a provider draws on. Providers not listed have no plan window. */
  plans: Record<string, string>;
  /** Model strength order, by `provider/id`. */
  tiers: Record<string, Tier>;
}

export const DEFAULT_TIERS: Readonly<Record<string, Tier>> = {
  "strata/qwen3.8-flash-next-unsloth-ud-iq2_xs": "local",
  "claude-bridge/claude-haiku-5-5": "light",
  "anthropic/claude-haiku-5-5": "light",
  "openai/gpt-6-luna": "light",
  "openai-codex/gpt-6-luna": "light",
  "openrouter/openai/gpt-6-luna": "light",
  "claude-bridge/claude-sonnet-5-5": "medium",
  "anthropic/claude-sonnet-5-5": "medium",
  "openrouter/deepseek/deepseek-v4.1-flash-1017": "medium",
  "claude-bridge/claude-opus-5-5": "heavy",
  "anthropic/claude-opus-5-5": "heavy",
  "openai/gpt-6.1-sol": "heavy",
  "openai-codex/gpt-6.1-sol": "heavy",
  "openrouter/openai/gpt-6.1-sol": "heavy",
  "openai/gpt-6-astra": "heavy",
  "openai-codex/gpt-6-astra": "heavy",
  "claude-bridge/claude-fable-5-1": "top",
  "anthropic/claude-fable-5-1": "top",
};

export const DEFAULT_SETTINGS: Readonly<RouterSettings> = {
  classifier: "openrouter/~typesafe/jev-latest",
  stageRoles: {},
  ladders: [
    {
      plan: "claude",
      rungs: [
        { model: "claude-bridge/claude-haiku-5-5", thinking: "high" },
        { model: "claude-bridge/claude-sonnet-5-5", thinking: "high" },
        { model: "claude-bridge/claude-opus-5-5", thinking: "high" },
      ],
    },
    {
      plan: "codex",
      rungs: [
        { model: "openai/gpt-6-luna", thinking: "xhigh" },
        { model: "openai/gpt-6.1-sol", thinking: "high" },
        { model: "openai/gpt-6-astra", thinking: "high" },
      ],
    },
    {
      plan: "openrouter",
      rungs: [
        { model: "openrouter/openai/gpt-6-luna", thinking: "xhigh" },
        { model: "openrouter/deepseek/deepseek-v4.1-flash-1017", thinking: "high" },
        { model: "openrouter/openai/gpt-6.1-sol", thinking: "high" },
      ],
    },
  ],
  localTargets: [
    {
      model: "strata/qwen3.8-flash-next-unsloth-ud-iq2_xs",
      thinking: "high",
      contextWindow: 131_072,
      budget: 0.5,
      concurrency: 1,
      healthUrl: "http://127.0.0.1:8080/health",
    },
  ],
  threshold: 0.7,
  heavyThreshold: 0.7,
  large: 100_000,
  maxQueued: 1,
  localMaxFirstTokenSeconds: 120,
  explore: 0,
  pressureThreshold: 0.55,
  pressure: { weekly: 0.75, fiveHour: 1 },
  usageMaxAgeMinutes: 60,
  plans: {
    "claude-bridge": "claude",
    anthropic: "claude",
    openai: "codex",
    "openai-codex": "codex",
  },
  tiers: { ...DEFAULT_TIERS },
};

/** Checks a value from outside the process and throws a readable error if it is wrong. */
export function parse<const S extends TSchema>(schema: S, value: unknown, what: string): Static<S> {
  if (Check(schema, value)) return value;
  const details = Errors(schema, value)
    .slice(0, 5)
    .map((error) => `${error.instancePath || "/"}: ${error.message}`)
    .join("; ");
  throw new Error(`Invalid ${what}: ${details}`);
}

/** Built-in defaults overlaid by the file's values; `null` in `tiers` removes a built-in entry. A missing file means
 * the defaults. */
export function resolveSettings(file: unknown, path: string): RouterSettings {
  const rawRouter = (file as { router?: unknown } | null)?.router;
  if (typeof rawRouter === "object" && rawRouter !== null) {
    for (const key of ["cloud", "spill"]) {
      if (key in rawRouter) {
        throw new Error(
          `"router.${key}" was replaced by "router.ladders" (ADR 0141); remove it from ${path}`,
        );
      }
    }
  }
  const { router = {}, tiers: fileTiers = {} } = parse(SettingsFile, file, path);
  // Every key comes from the file, so merge through a Map: assigning `tiers["__proto__"] = tier` would feed the
  // prototype setter and lose the entry. A `null` removes a tier only where one was set, and a model with no tier is
  // an error at the point of use, not here.
  const merged = new Map(Object.entries(DEFAULT_TIERS));
  const removed = new Set<string>();
  for (const [model, tier] of Object.entries(fileTiers)) {
    if (tier === null) {
      if (merged.delete(model)) removed.add(model);
    } else {
      merged.set(model, tier);
    }
  }
  const settings: RouterSettings = {
    classifier: router.classifier ?? DEFAULT_SETTINGS.classifier,
    ladders: router.ladders ?? DEFAULT_SETTINGS.ladders,
    stageRoles: router.stageRoles ?? {},
    localTargets: router.localTargets ?? DEFAULT_SETTINGS.localTargets,
    threshold: router.threshold ?? DEFAULT_SETTINGS.threshold,
    heavyThreshold: router.heavyThreshold ?? DEFAULT_SETTINGS.heavyThreshold,
    large: router.large ?? DEFAULT_SETTINGS.large,
    maxQueued: router.maxQueued ?? DEFAULT_SETTINGS.maxQueued,
    localMaxFirstTokenSeconds:
      router.localMaxFirstTokenSeconds ?? DEFAULT_SETTINGS.localMaxFirstTokenSeconds,
    explore: router.explore ?? DEFAULT_SETTINGS.explore,
    pressureThreshold: router.pressureThreshold ?? DEFAULT_SETTINGS.pressureThreshold,
    pressure: { ...DEFAULT_SETTINGS.pressure, ...router.pressure },
    usageMaxAgeMinutes: router.usageMaxAgeMinutes ?? DEFAULT_SETTINGS.usageMaxAgeMinutes,
    plans: { ...DEFAULT_SETTINGS.plans, ...router.plans },
    tiers: Object.fromEntries(merged),
  };
  checkRoutable(settings, removed, path);
  return settings;
}

/** The router never routes to `spore/auto` (it would loop) or to a `top` model, or to a model the file
 * takes a tier away from, because the router could only fail on it later. */
function checkRoutable(settings: RouterSettings, removed: ReadonlySet<string>, path: string): void {
  const check = (setting: string, model: string) => {
    if (model === "spore/auto") {
      throw new Error(`${setting} is spore/auto; the router cannot route to itself in ${path}`);
    }
    if (settings.tiers[model] === "top") {
      throw new Error(
        `${setting} ${model} is tier top; the router never routes to a top model (ADR 0141) in ${path}`,
      );
    }
    if (removed.has(model)) {
      throw new Error(`${setting} ${model} has no tier: "tiers" removes it in ${path}`);
    }
  };
  settings.localTargets.forEach((target, i) => {
    check(`router.localTargets[${i}].model`, target.model);
  });
  for (const [role, entry] of Object.entries(settings.stageRoles)) {
    if (entry.model === "spore/auto")
      throw new Error(`router.stageRoles.${role} requires a physical model`);
    checkRuntime(entry, `router.stageRoles.${role}`);
  }
  settings.ladders.forEach((ladder, i) => {
    ladder.rungs.forEach((entry, j) => {
      const key = `router.ladders[${i}].rungs[${j}]`;
      checkRuntime(entry, key);
      check(`${key}.model`, entry.model);
    });
  });
}

export type StageRuntime = NonNullable<LadderEntry["runtime"]>;

function checkRuntime({ runtime, model, thinking }: LadderEntry, path: string) {
  if (!runtime || runtime === "pi") return;
  const valid =
    runtime === "codex"
      ? /^codex\/[a-z0-9][a-z0-9.-]{0,79}$/.test(model) &&
        ["low", "medium", "high", "xhigh"].includes(thinking)
      : /^antigravity\/[a-z0-9][a-z0-9-]{0,79}$/.test(model) && thinking === "low";
  if (!valid || /\/(auto|default)$/.test(model))
    throw new Error(
      `${path}: expected ${runtime}/<model id> and ${runtime === "codex" ? "low, medium, high or xhigh" : "low"} thinking`,
    );
}

/** The parsed file, or `{}` when it does not exist. */
async function readSettingsFile(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON`);
  }
}

export async function loadSettings(home: string): Promise<RouterSettings> {
  const path = join(home, "settings.json");
  return resolveSettings(await readSettingsFile(path), path);
}

export interface RouterSettingEntry {
  key: string;
  value: unknown;
  source: "global" | "default";
  /** The value's JSON Schema, so a page can pick a control from it. */
  schema: Record<string, unknown>;
  /** The built-in value, before any file or detected value applies. */
  default: unknown;
}

/** Every router setting with its resolved value, for the settings page. */
export async function routerSettingEntries(home: string): Promise<RouterSettingEntry[]> {
  const path = join(home, "settings.json");
  const file = (await readSettingsFile(path)) as {
    router?: Record<string, unknown>;
    tiers?: unknown;
  };
  const { tiers, ...router } = resolveSettings(file, path);
  const fromFile = (name: string) => file.router?.[name] !== undefined;
  const schemas = RouterSection.properties as Record<string, TSchema>;
  const defaults = DEFAULT_SETTINGS as Readonly<Record<string, unknown>>;
  return [
    ...Object.entries(router).map(([name, value]) => ({
      key: `router.${name}`,
      value,
      source: fromFile(name) ? ("global" as const) : ("default" as const),
      schema: { ...schemas[name] },
      default: defaults[name],
    })),
    {
      key: "tiers",
      value: tiers,
      source: file.tiers !== undefined ? "global" : "default",
      schema: { ...ResolvedTiers },
      default: DEFAULT_TIERS,
    },
  ];
}

/** Splits `provider/id` at the first slash. */
export function splitModel(ref: string): { provider: string; id: string } {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) throw new Error(`${ref} is not provider/id`);
  return { provider: ref.slice(0, slash), id: ref.slice(slash + 1) };
}

/** The tier of a model. A model with no tier is an error at the point of use. */
export function tierOf(settings: RouterSettings, ref: string): Tier {
  const tier = settings.tiers[ref];
  if (!tier) throw new Error(`${ref} has no tier; add it to "tiers" in settings.json`);
  return tier;
}
