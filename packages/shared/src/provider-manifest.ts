import Type, { type Static } from "typebox";
import { parse, ValidationError } from "./validate.js";

const Slug = Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,62}$" });
const UtcIso = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$" });

/** No user info, query, or fragment, so a URL can never carry a credential (ADR 0204, decision 1). */
const HttpUrl = Type.String({ pattern: "^https?://[^/@?#\\s]+(/[^?#\\s]*)?$" });

/**
 * A ready inference service, handed from the server side to the desktop (ADR 0204). It holds no secret: it travels
 * through artifacts, chats, and approvals. `secretRef` only names a key file in pi-spore's providers folder, so a
 * manifest cannot make the desktop send some other key to a foreign host.
 */
export const ProviderManifest = Type.Object(
  {
    manifestVersion: Type.Literal(1),
    id: Slug,
    createdAt: UtcIso,
    createdBy: Slug,
    /** Rollback restores this manifest; without it, rollback removes the provider (decision 2). */
    supersedes: Type.Optional(Slug),
    endpoint: HttpUrl,
    api: Type.Union([Type.Literal("openai-completions"), Type.Literal("openai-responses")]),
    model: Type.String({ minLength: 1, maxLength: 256, pattern: "^\\S+$" }),
    tested: Type.Object(
      {
        at: UtcIso,
        contextWindow: Type.Integer({ minimum: 1 }),
        maxOutput: Type.Integer({ minimum: 1 }),
        concurrency: Type.Integer({ minimum: 1 }),
        outputTokensPerSecond: Type.Number({ exclusiveMinimum: 0 }),
        prompts: Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), {
          minItems: 1,
          maxItems: 10,
        }),
      },
      { additionalProperties: false },
    ),
    /** Each is `true` only if the writer tested it. */
    capabilities: Type.Object(
      {
        streaming: Type.Boolean(),
        tools: Type.Boolean(),
        reasoning: Type.Boolean(),
        images: Type.Boolean(),
      },
      { additionalProperties: false },
    ),
    health: Type.Object(
      { url: HttpUrl, warmupSeconds: Type.Integer({ minimum: 0 }) },
      { additionalProperties: false },
    ),
    secretRef: Type.Union([
      Type.Literal("none"),
      Type.String({ pattern: "^file:~/\\.pi-spore/providers/[a-z0-9][a-z0-9-]{0,62}\\.key$" }),
    ]),
    notes: Type.Optional(Type.String({ maxLength: 2000 })),
  },
  { additionalProperties: false },
);
export type ProviderManifest = Static<typeof ProviderManifest>;

const secretPatterns = [
  /\b(?:sk-|ghp_|gho_|github_pat_|hf_|xox[abprs]-|glpat-|AIza)[A-Za-z0-9_-]{16,}/,
  /\bAKIA[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/,
  /Bearer\s+\S{8,}/i,
  /(?:api[_-]?key|token|secret|password)\s*[:=]\s*\S{8,}/i,
  /(?=[A-Za-z0-9+/=_]*[A-Za-z])(?=[A-Za-z0-9+/=_]*\d)[A-Za-z0-9+/=_]{32,}/,
];

const looksLikeSecret = (text: string) => secretPatterns.some((pattern) => pattern.test(text));

const pointerPart = (key: string | number) => String(key).replace(/~/g, "~0").replace(/\//g, "~1");

/**
 * Returns the JSON pointer of the first string that looks like a key value, or undefined. Key names are checked
 * too, because a schema error names them in its path; a bad key name is reported at its parent's path.
 */
function findSecret(value: unknown, path: string): string | undefined {
  if (typeof value === "string") return looksLikeSecret(value) ? path || "/" : undefined;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findSecret(item, `${path}/${index}`);
      if (found !== undefined) return found;
    }
  } else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      if (looksLikeSecret(key)) return path || "/";
      const found = findSecret(item, `${path}/${pointerPart(key)}`);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/** Checks a provider manifest (ADR 0204). The version comes first, then the secret check, then the schema. */
export function parseProviderManifest(value: unknown): ProviderManifest {
  if (typeof value === "object" && value !== null && "manifestVersion" in value) {
    const version = (value as { manifestVersion: unknown }).manifestVersion;
    // A version that looks like a key falls through to the secret check, so the message never holds it.
    if (version !== 1 && findSecret(version, "") === undefined) {
      throw new ValidationError(
        `Unsupported provider manifest version ${JSON.stringify(version)}; pi-spore reads version 1`,
      );
    }
  }
  const secretPath = findSecret(value, "");
  if (secretPath !== undefined) {
    throw new ValidationError(
      `Invalid provider manifest: ${secretPath} looks like a secret value; put the key in a file under ~/.pi-spore/providers/ and name it in secretRef`,
    );
  }
  return parse(ProviderManifest, value, "provider manifest");
}
