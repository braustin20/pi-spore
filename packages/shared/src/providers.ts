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
 * says which.
 */
export const ProviderApplyState = Type.Union([
  Type.Literal("checking"),
  Type.Literal("applied"),
  Type.Literal("restored"),
  Type.Literal("failed"),
]);
export type ProviderApplyState = Static<typeof ProviderApplyState>;

/** One file an apply wrote, and where its before and after bytes are kept. */
export const ProviderApplyFile = Type.Object({
  path: Type.String(),
  /** Whether the file was there before the apply. */
  existed: Type.Boolean(),
  backupDir: Type.String(),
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
});
export type ProviderApply = Static<typeof ProviderApply>;

export const ProviderApplyList = Type.Object({ applies: Type.Array(ProviderApply) });
export type ProviderApplyList = Static<typeof ProviderApplyList>;
