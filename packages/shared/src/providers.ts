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
