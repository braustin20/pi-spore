import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import {
  CURRENT_SESSION_VERSION,
  VIRTUAL_MODEL_STATE_ENTRY,
} from "@earendil-works/pi-coding-agent";
import { ApiError } from "@pi-spore/module-api";
import type { ChatMessage } from "@pi-spore/shared";
import Type from "typebox";
import { Check } from "typebox/value";

export interface Transcript {
  /** The working folder stored in the session header. */
  cwd: string | undefined;
  /** Messages on the active branch, oldest first, including those before a compaction. System messages are left out. */
  messages: ChatMessage[];
  /** When requested: file identity and fingerprints of the header and every active entry. */
  branch: string[];
  /** The model selected last on the active branch: Pi resumes with it. */
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  autoState?: unknown;
}

interface Entry {
  type?: unknown;
  id?: unknown;
  parentId?: unknown;
  message?: unknown;
  customType?: unknown;
  data?: unknown;
  provider?: unknown;
  modelId?: unknown;
  thinkingLevel?: unknown;
}

const AutoRoute = Type.Object({
  provider: Type.Literal("spore"),
  modelId: Type.Literal("auto"),
  state: Type.Optional(Type.Unknown()),
});
const Compaction = Type.Object({
  summary: Type.String(),
  timestamp: Type.Optional(Type.Unknown()),
  tokensBefore: Type.Optional(Type.Unknown()),
});
const TokenCount = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

export function compactionMessage(value: unknown): ChatMessage | undefined {
  if (!Check(Compaction, value)) return;
  const { timestamp, tokensBefore } = value;
  const at = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
  return {
    role: "compaction",
    content: value.summary,
    ...(Number.isNaN(at) ? {} : { timestamp: at }),
    ...(Check(TokenCount, tokensBefore) ? { tokensBefore } : {}),
  };
}

/**
 * Reads a Pi session file (Pi docs: session-format.md) without starting Pi. The active branch is the path from the
 * last entry back to the root. Compactions show as a `compaction` message with the summary, so the full history
 * stays visible. Unparseable lines are skipped: a crash can leave a partial last line.
 */
export async function readTranscript(
  path: string,
  trackBranch = false,
  requireHeader = false,
): Promise<Transcript> {
  const file = await open(path);
  let text: string;
  const fingerprints: string[] = [];
  try {
    if (trackBranch) {
      const { dev, ino } = await file.stat();
      fingerprints.push(`${dev}:${ino}`);
    }
    text = await file.readFile("utf8");
  } finally {
    await file.close();
  }
  if (requireHeader) {
    let header: unknown;
    try {
      header = JSON.parse(text.split("\n", 1)[0] ?? "");
    } catch {
      // History tolerates partial writes. Pi must not resume an unrecognized file.
    }
    if (
      !Check(
        Type.Object({
          type: Type.Literal("session"),
          id: Type.String({ minLength: 1 }),
          cwd: Type.String({ minLength: 1 }),
          version: Type.Optional(Type.Integer({ minimum: 1, maximum: CURRENT_SESSION_VERSION })),
        }),
        header,
      )
    )
      throw new ApiError(409, "incompatible_session", "Cannot resume an unrecognized Pi session");
  }
  let cwd: string | undefined;
  let session: Entry | undefined;
  const entries = new Map<string, Entry>();
  let last: Entry | undefined;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry: Entry;
    try {
      entry = JSON.parse(line) as Entry;
    } catch {
      continue;
    }
    if (!entry) continue;
    if (entry.type === "session") {
      session = entry;
      const header = entry as { cwd?: unknown };
      if (typeof header.cwd === "string") cwd = header.cwd;
      continue;
    }
    if (typeof entry.id !== "string") continue;
    entries.set(entry.id, entry);
    last = entry;
  }

  const branch: Entry[] = [];
  const seen = new Set<string>();
  for (let entry = last; entry && typeof entry.id === "string" && !seen.has(entry.id); ) {
    seen.add(entry.id);
    branch.push(entry);
    entry = typeof entry.parentId === "string" ? entries.get(entry.parentId) : undefined;
  }
  branch.reverse();

  const messages: ChatMessage[] = [];
  let model: Transcript["model"];
  let thinkingLevel: string | undefined;
  let autoState: unknown;
  for (const entry of branch) {
    if (
      entry.type === "custom" &&
      entry.customType === VIRTUAL_MODEL_STATE_ENTRY &&
      Check(AutoRoute, entry.data)
    ) {
      autoState = entry.data.state;
    } else if (
      entry.type === "model_change" &&
      typeof entry.provider === "string" &&
      typeof entry.modelId === "string"
    ) {
      model = { provider: entry.provider, id: entry.modelId };
    } else if (entry.type === "thinking_level_change" && typeof entry.thinkingLevel === "string") {
      thinkingLevel = entry.thinkingLevel;
    } else if (
      entry.type === "message" &&
      typeof entry.message === "object" &&
      entry.message !== null
    ) {
      const message = entry.message as ChatMessage;
      if (typeof message.role === "string" && message.role !== "system") messages.push(message);
    } else if (entry.type === "compaction") {
      const message = compactionMessage(entry);
      if (message) messages.push(message);
    }
  }
  if (trackBranch) {
    for (const entry of [session, ...branch]) {
      fingerprints.push(
        createHash("sha256")
          .update(JSON.stringify(entry ?? null))
          .digest("hex"),
      );
    }
  }
  return {
    cwd,
    messages,
    branch: fingerprints,
    ...(autoState !== undefined && { autoState }),
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };
}
