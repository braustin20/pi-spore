import Type, { type Static } from "typebox";

/**
 * One readiness check of a provider probe (ADR 0205, decision 2). In this order: the health URL answered, the model
 * list holds the model, one generation streamed, one tool call came back with valid arguments.
 */
export const ProviderCheckName = Type.Union([
  Type.Literal("health"),
  Type.Literal("models"),
  Type.Literal("stream"),
  Type.Literal("tool"),
]);
export type ProviderCheckName = Static<typeof ProviderCheckName>;

export const ProviderCheck = Type.Object(
  {
    name: ProviderCheckName,
    ok: Type.Boolean(),
    /**
     * pi-spore's own words: status codes and what was wrong. It never holds a response body, a header, or a key
     * (ADR 0205, decision 5).
     */
    detail: Type.String(),
    startedAt: Type.Integer(),
    finishedAt: Type.Integer(),
  },
  { additionalProperties: false },
);
export type ProviderCheck = Static<typeof ProviderCheck>;

/**
 * One probe run, stored whether it passed or not. `checks` holds every check up to the first failure, so a failed
 * probe has fewer than four.
 */
export const ProviderProbe = Type.Object({
  id: Type.String(),
  projectId: Type.String(),
  /** The manifest's path in the project artifacts, such as `providers/strata.json`. */
  manifestPath: Type.String(),
  /** The manifest `id`, kept so the row still reads after the file is replaced. */
  manifestId: Type.String(),
  model: Type.String(),
  startedAt: Type.Integer(),
  finishedAt: Type.Integer(),
  ok: Type.Boolean(),
  checks: Type.Array(ProviderCheck),
});
export type ProviderProbe = Static<typeof ProviderProbe>;

export const ProviderProbeResponse = Type.Object({ probe: ProviderProbe });
export type ProviderProbeResponse = Static<typeof ProviderProbeResponse>;

/** `manifest` is the artifact path of the manifest to probe, never its contents. */
export const ProviderProbeRequest = Type.Object(
  { projectId: Type.String({ minLength: 1 }), manifest: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);
export type ProviderProbeRequest = Static<typeof ProviderProbeRequest>;

/** What an agent's `propose_provider` asks for (ADR 0205, decision 3): the manifest's artifact path and why. */
export const ProposeProviderRequest = Type.Object(
  {
    manifest: Type.String({ minLength: 1 }),
    reason: Type.String({ minLength: 1, maxLength: 4_000 }),
  },
  { additionalProperties: false },
);
export type ProposeProviderRequest = Static<typeof ProposeProviderRequest>;

/**
 * The `providers.<id>` entry pi-spore writes to Pi's `models.json`. `apiKey` is `!cat '<key file>'` or `none`, never
 * a key value (ADR 0205, decision 4).
 */
export const PiProviderEntry = Type.Object(
  {
    baseUrl: Type.String(),
    api: Type.String(),
    apiKey: Type.String(),
    models: Type.Array(
      Type.Object(
        {
          id: Type.String(),
          name: Type.String(),
          reasoning: Type.Boolean(),
          input: Type.Array(Type.Union([Type.Literal("text"), Type.Literal("image")])),
          contextWindow: Type.Integer(),
          maxTokens: Type.Integer(),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type PiProviderEntry = Static<typeof PiProviderEntry>;

/** The subject of a `provider-apply` approval: the exact change, and the file bytes it was built from. */
export const ProviderApplySubject = Type.Object(
  {
    projectId: Type.String(),
    manifestPath: Type.String(),
    probeId: Type.String(),
    /** The Pi provider name, which is the manifest `id`. */
    provider: Type.String(),
    model: Type.String(),
    /** The absolute path of `models.json`. */
    path: Type.String(),
    /** The sha256 of the file the change was built from, or null when there was no file. */
    baseSha256: Type.Union([Type.String(), Type.Null()]),
    entry: PiProviderEntry,
    /**
     * With it, apply appends `entry.models[0]` to the provider the file already has, and uses no other field of
     * `entry`: the endpoint, the api, the key, and the other models there stay as the user wrote them.
     */
    existing: Type.Optional(Type.Literal(true)),
    /**
     * What the probe ran with: the window it filled and the sessions it ran at once. The route approval takes its
     * target from here rather than from the manifest artifact, which any agent can rewrite between the two yeses
     * (ADR 0205, decision 7).
     */
    tested: Type.Object(
      {
        contextWindow: Type.Integer({ minimum: 1 }),
        concurrency: Type.Integer({ minimum: 1 }),
      },
      { additionalProperties: false },
    ),
    /** The health URL the probe watched, which becomes the route target's `healthUrl`. */
    healthUrl: Type.String({ pattern: "^https?://" }),
    /** A unified diff of redacted views: every `apiKey` and `headers` value reads `<redacted>`. */
    diff: Type.String(),
  },
  { additionalProperties: false },
);
export type ProviderApplySubject = Static<typeof ProviderApplySubject>;

/**
 * `checking`: the file is written and Pi checks it now. `applied`: Pi passed every check. `restored`: a check failed
 * and the file is back. `failed`: a check failed, or the checks did not finish, and pi-spore did not restore the file:
 * someone changed it after pi-spore wrote it, the restore itself failed, or pi-spore stopped mid-check. The message
 * says which. `rolled_back`: the user rolled the apply and its route back, so every file it wrote holds its before
 * bytes again (ADR 0205, decision 8).
 */
export const ProviderApplyState = Type.Union([
  Type.Literal("checking"),
  Type.Literal("applied"),
  Type.Literal("restored"),
  Type.Literal("failed"),
  Type.Literal("rolled_back"),
]);
export type ProviderApplyState = Static<typeof ProviderApplyState>;

/**
 * One file an apply wrote, and where its before and after bytes are kept. An apply and its route write different
 * files into one folder, so each entry names its own backup files.
 */
export const ProviderApplyFile = Type.Object({
  path: Type.String(),
  /** Whether the file was there before the apply. */
  existed: Type.Boolean(),
  backupDir: Type.String(),
  /** The name in `backupDir` of the before state: the bytes, or the marker file when the file did not exist. */
  beforeName: Type.String(),
  /** The name in `backupDir` of the bytes the apply wrote, which a rollback checks before it restores. */
  afterName: Type.String(),
});
export type ProviderApplyFile = Static<typeof ProviderApplyFile>;

export const ProviderApply = Type.Object({
  id: Type.String(),
  approvalId: Type.String(),
  projectId: Type.String(),
  probeId: Type.String(),
  provider: Type.String(),
  model: Type.String(),
  state: ProviderApplyState,
  createdAt: Type.Integer(),
  files: Type.Array(ProviderApplyFile),
  /** pi-spore's own words; never Pi's output, which can quote config. */
  message: Type.String(),
  /** When the user's second yes routed to the provider (ADR 0205, decision 7). Missing when it did not. */
  routedAt: Type.Optional(Type.Integer()),
  /** When the user rolled the apply back (ADR 0205, decision 8). Missing when they did not. */
  rolledBackAt: Type.Optional(Type.Integer()),
});
export type ProviderApply = Static<typeof ProviderApply>;

/**
 * The `router.localTargets` entry pi-spore adds for a routed provider (ADR 0205, decision 7). It mirrors the
 * router's `LocalTarget`; shared cannot import the router, because the web reads this file.
 */
export const ProviderRouteTarget = Type.Object(
  {
    /** `provider/id`: the applied provider's `<id>` and `<model>` joined. */
    model: Type.String({ pattern: "^[^/\\s]+/\\S+$" }),
    /** The level the router uses for the target: `high` for a reasoning model, else `off`. */
    thinking: Type.Union([
      Type.Literal("off"),
      Type.Literal("minimal"),
      Type.Literal("low"),
      Type.Literal("medium"),
      Type.Literal("high"),
      Type.Literal("xhigh"),
      Type.Literal("max"),
    ]),
    /** The context window the probe tested, not what the model lists. */
    contextWindow: Type.Integer({ minimum: 1 }),
    /** Share of the window the brief, the named files, and the conversation may fill. */
    budget: Type.Number({ exclusiveMinimum: 0, maximum: 1 }),
    /** Sessions that may use the target at once, which is what the probe tested. */
    concurrency: Type.Integer({ minimum: 1 }),
    /** Answers 2xx when the target can take requests, so the router checks it first. */
    healthUrl: Type.Optional(Type.String({ pattern: "^https?://" })),
  },
  { additionalProperties: false },
);
export type ProviderRouteTarget = Static<typeof ProviderRouteTarget>;

/**
 * The subject of a `provider-route` approval: the target to add to `router.localTargets`, and the `settings.json`
 * bytes the change was built from. `path` is `<pi-spore home>/settings.json`.
 */
export const ProviderRouteSubject = Type.Object(
  {
    /** The apply this route belongs to, which must still be `applied`. */
    applyId: Type.String(),
    path: Type.String(),
    /** The sha256 of `settings.json`, or null when there was no file. */
    baseSha256: Type.Union([Type.String(), Type.Null()]),
    target: ProviderRouteTarget,
    /** `local`, or missing when `tiers` in the file already names the model: pi-spore never changes a tier. */
    tier: Type.Optional(Type.Literal("local")),
    /** A unified diff of redacted views of `settings.json`. */
    diff: Type.String(),
  },
  { additionalProperties: false },
);
export type ProviderRouteSubject = Static<typeof ProviderRouteSubject>;

export const ProviderApplyList = Type.Object({ applies: Type.Array(ProviderApply) });
export type ProviderApplyList = Static<typeof ProviderApplyList>;
