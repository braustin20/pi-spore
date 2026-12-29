import Type, { type Static } from "typebox";
import { IsUrl } from "typebox/format";

const secretPatterns = [
  /(?:sk-|ghp_|gho_|github_pat_|hf_|xox[abprs]-|glpat-|AIza)[A-Za-z0-9_-]{16,}/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /Bearer\s+\S{8,}/i,
  /(?:api[_-]?key|token|secret|password)\s*[:=]\s*\S{8,}/i,
];

// Split on dots to avoid rescanning a long run from every `eyJ` in it.
const looksLikeJwt = (text: string) =>
  text.split(/[^A-Za-z0-9_.-]+/).some((run) => {
    const parts = run.split(".");
    return parts.some(
      (part, index) => /eyJ[A-Za-z0-9_-]/.test(part) && parts[index + 1] && parts[index + 2],
    );
  });

export const containsCredentialPattern = (text: string) =>
  secretPatterns.some((pattern) => pattern.test(text)) || looksLikeJwt(text);

const looksLikeSecret = (text: string) =>
  containsCredentialPattern(text) ||
  (text.match(/[A-Za-z0-9+/=_]{32,}/g) ?? []).some((run) => /[A-Za-z]/.test(run) && /\d/.test(run));

const closed = { additionalProperties: false };
const tokens = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const rate = Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const profile = Type.Refine(
  Type.Object(
    {
      streamingText: Type.Literal(true),
      tools: Type.Literal(true),
      contextWindow: tokens,
      maxOutput: tokens,
      /** USD per million tokens, common to every model on this server. */
      cost: Type.Union([
        Type.Literal("free"),
        Type.Object({ input: rate, output: rate, cacheRead: rate, cacheWrite: rate }, closed),
      ]),
    },
    closed,
  ),
  (value) => value.maxOutput < value.contextWindow,
  () => "The output limit must leave room for input",
);

export const TrustedModelServer = Type.Object(
  {
    name: Type.Refine(
      Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,62}$" }),
      (name) => !looksLikeSecret(name),
    ),
    endpoint: Type.Refine(
      Type.String({ pattern: "^https?://[^/@?#\\s]+(/[^?#\\s]*)?$" }),
      (url) => url.length <= 2048 && IsUrl(url) && !url.includes("\\") && !looksLikeSecret(url),
      () => "Expected an HTTP(S) API root without credentials, query or fragment",
    ),
    secretRef: Type.Optional(
      Type.Union([
        Type.Literal("none"),
        Type.String({ pattern: "^file:~/\\.pi-spore/providers/[a-z0-9][a-z0-9-]{0,62}\\.key$" }),
      ]),
    ),
    profile,
  },
  closed,
);
export type TrustedModelServer = Static<typeof TrustedModelServer>;

export function modelServerBaseUrl(endpoint: string): string {
  let end = endpoint.length;
  while (end > 0 && endpoint[end - 1] === "/") end--;
  return endpoint.slice(0, end);
}

export const RefreshModelServerRequest = Type.Object({ force: Type.Boolean() }, closed);

export const ModelServerIds = Type.Array(
  Type.String({ pattern: "^[^\\s\\x00-\\x1f\\x7f]+$", maxLength: 256 }),
  { maxItems: 1024, uniqueItems: true },
);
const failureReason = Type.Enum([
  "key",
  "network",
  "timeout",
  "http",
  "oversized",
  "invalid",
] as const);
export type ModelServerFailure = Static<typeof failureReason>;

const state = {
  config: TrustedModelServer,
  lastSuccess: Type.Optional(Type.Object({ at: Type.Integer(), ids: ModelServerIds }, closed)),
  failure: Type.Optional(Type.Object({ at: Type.Integer(), reason: failureReason }, closed)),
};
const ModelServerState = Type.Object(state, closed);
export type ModelServerState = Static<typeof ModelServerState>;
const generation = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
export const ModelServerSnapshot = Type.Object(
  {
    version: Type.Literal(1),
    generation,
    removed: Type.Optional(Type.Array(TrustedModelServer.properties.name, { uniqueItems: true })),
    servers: Type.Refine(
      Type.Array(ModelServerState),
      (servers) => new Set(servers.map(({ config }) => config.name)).size === servers.length,
    ),
  },
  closed,
);
export type ModelServerSnapshot = Static<typeof ModelServerSnapshot>;

export const ModelServerView = Type.Object(
  { ...state, stale: Type.Boolean(), selectableIds: ModelServerIds },
  closed,
);
export type ModelServerView = Static<typeof ModelServerView>;
export const ModelServerList = Type.Object(
  { generation, servers: Type.Array(ModelServerView) },
  closed,
);
export type ModelServerList = Static<typeof ModelServerList>;

export const CATALOG_API = "spore-catalog";
export const CatalogReply = Type.Object({
  request: Type.String(),
  generation,
  status: Type.Enum(["ok", "conflict", "busy", "reload"] as const),
});
export type CatalogReply = Static<typeof CatalogReply>;

export function catalogModels({ config, selectableIds }: ModelServerView) {
  const { contextWindow, maxOutput, cost } = config.profile;
  return selectableIds.map((id) => ({
    api: CATALOG_API,
    provider: config.name,
    id,
    name: id,
    reasoning: false,
    input: ["text" as const],
    contextWindow,
    maxTokens: maxOutput,
    cost: cost === "free" ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : cost,
  }));
}

export function modelServerView(server: ModelServerState, now: number): ModelServerView {
  return {
    ...server,
    stale: !server.lastSuccess || now - server.lastSuccess.at >= 60_000,
    selectableIds: server.failure ? [] : (server.lastSuccess?.ids ?? []),
  };
}
