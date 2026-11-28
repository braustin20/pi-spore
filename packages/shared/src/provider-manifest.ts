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

/** The manifest is 3 levels deep. The cap turns a deep value into a ValidationError, not a stack overflow. */
const maxDepth = 8;

/**
 * The secret check runs before the schema's length limits, so every rule must take time in line with the string
 * length. Each regex here fails within a few characters of where it starts.
 */
const secretPatterns = [
  /(?:sk-|ghp_|gho_|github_pat_|hf_|xox[abprs]-|glpat-|AIza)[A-Za-z0-9_-]{16,}/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /Bearer\s+\S{8,}/i,
  /(?:api[_-]?key|token|secret|password)\s*[:=]\s*\S{8,}/i,
];

/**
 * `eyJ<part>.<part>.<part>`. A regex for it would rescan the rest of a long run from every `eyJ` in it, so the
 * runs are split on the dots instead.
 */
const looksLikeJwt = (text: string) =>
  text.split(/[^A-Za-z0-9_.-]+/).some((run) => {
    const parts = run.split(".");
    return parts.some(
      (part, index) => /eyJ[A-Za-z0-9_-]/.test(part) && parts[index + 1] && parts[index + 2],
    );
  });

const looksLikeSecret = (text: string) =>
  secretPatterns.some((pattern) => pattern.test(text)) ||
  looksLikeJwt(text) ||
  (text.match(/[A-Za-z0-9+/=_]{32,}/g) ?? []).some((run) => /[A-Za-z]/.test(run) && /\d/.test(run));

const pointerPart = (key: string | number) => String(key).replace(/~/g, "~0").replace(/\//g, "~1");

const refuse = (path: string, why: string) =>
  new ValidationError(`Invalid provider manifest: ${path || "/"} ${why}`);

/** Throws if a string looks like a key value. The error names the path, never the string. */
function checkString(text: string, path: string): void {
  if (looksLikeSecret(text)) {
    throw refuse(
      path,
      "looks like a secret value; put the key in a file under ~/.pi-spore/providers/ and name it in secretRef",
    );
  }
}

/**
 * Checks every string in the value, unknown fields too. Key names are checked as well, because a schema error names
 * them in its path; a bad key name is reported at its parent's path.
 */
function checkStrings(value: unknown, path: string, depth = 0): void {
  if (typeof value === "string") checkString(value, path);
  if (typeof value !== "object" || value === null) return;
  if (depth >= maxDepth) throw refuse(path, `is nested more than ${maxDepth} levels deep`);
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) checkStrings(item, `${path}/${index}`, depth + 1);
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    checkString(key, path);
    checkStrings(item, `${path}/${pointerPart(key)}`, depth + 1);
  }
}

/** Checks a provider manifest (ADR 0204). The version comes first, then the secret check, then the schema. */
export function parseProviderManifest(value: unknown): ProviderManifest {
  if (typeof value === "object" && value !== null && "manifestVersion" in value) {
    const version = (value as { manifestVersion: unknown }).manifestVersion;
    if (version !== 1) {
      // The message holds the version, so the version alone is checked for a key first.
      checkStrings(version, "/manifestVersion");
      throw new ValidationError(
        `Unsupported provider manifest version ${JSON.stringify(version)}; pi-spore reads version 1`,
      );
    }
  }
  checkStrings(value, "");
  return parse(ProviderManifest, value, "provider manifest");
}
