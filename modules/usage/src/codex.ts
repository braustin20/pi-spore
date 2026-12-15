import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "@pi-spore/shared";
import Type, { type Static } from "typebox";

/** The Codex CLI's `auth.json`, keeping only what a usage request needs. Other keys are allowed and ignored. */
const CodexAuth = Type.Object({
  auth_mode: Type.Literal("chatgpt"),
  tokens: Type.Object({ access_token: Type.String(), account_id: Type.String() }),
});

/** The payload of the access token, a JWT. Only the expiry is read; the signature is the endpoint's to check. */
const TokenClaims = Type.Object({ exp: Type.Number() });

/** The login that works on ChatGPT's usage endpoint (ADR 0153). A token or account id never goes in an error. */
export interface CodexLogin {
  token: string;
  accountId: string;
  /** When the token expires, in epoch milliseconds. */
  expiresAt: number;
}

/** The Codex CLI's ChatGPT login under `codexHome`, or an error that tells the user how to get one. */
export function readCodexLogin(codexHome: string): CodexLogin {
  const path = join(codexHome, "auth.json");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error(`No Codex login at ${path}; run "codex login"`);
  }
  let auth: Static<typeof CodexAuth>;
  try {
    auth = parse(CodexAuth, JSON.parse(text), path);
  } catch {
    // A validation detail can quote the file, which holds the tokens.
    throw new Error(`The Codex login at ${path} is not a ChatGPT login`);
  }
  const token = auth.tokens.access_token;
  let exp: number;
  try {
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("not a JWT");
    const payload = parts[1] ?? "";
    exp = parse(
      TokenClaims,
      JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
      path,
    ).exp;
  } catch {
    throw new Error(`The Codex login at ${path} has no readable expiry; run "codex login"`);
  }
  return { token, accountId: auth.tokens.account_id, expiresAt: exp * 1000 };
}

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

/**
 * The JSON body of ChatGPT's usage endpoint, as the Codex CLI asks for it. Read only: nothing is refreshed.
 * A token that expires within a minute is not sent.
 */
export async function fetchCodexUsage(
  login: CodexLogin,
  fetchFn: typeof fetch,
  now: number,
): Promise<unknown> {
  if (login.expiresAt - now < 60_000) {
    const day = new Date(login.expiresAt).toISOString().slice(0, 10);
    throw new Error(
      `The Codex CLI login expired on ${day}; open Codex or run "codex" once to renew it`,
    );
  }
  const response = await fetchFn(USAGE_URL, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${login.token}`,
      "ChatGPT-Account-ID": login.accountId,
      "User-Agent": "codex-cli",
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    if (response.status === 401) {
      throw new Error(
        `ChatGPT's usage endpoint rejected the Codex CLI login before it expired; run "codex login"`,
      );
    }
    throw new Error(`ChatGPT's usage endpoint answered HTTP ${response.status}`);
  }
  return await response.json();
}
