import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { estimateTextAndImageContentTokens } from "@earendil-works/pi-ai/utils/estimate";

/** About four characters per token. Deliberately rough: the budget leaves half the context free. */
export const tokensOfText = (text: string): number => Math.ceil(text.length / 4);

const MAX_FILES = 200;

function fileCandidates(brief: string): Set<string> {
  const candidates = new Set<string>();
  // Consume each word once. Searching for a suffix while matching the word can retry every prefix.
  for (const [token] of brief.matchAll(/[\w@~./-]+/g)) {
    let end = token.length;
    while (token[end - 1] === ".") end--;
    const word = token.slice(0, end);
    if (!/\/[^/]/.test(word) && !/\.[A-Za-z0-9]{1,10}$/.test(word)) continue;
    candidates.add(word);
    if (candidates.size === MAX_FILES) break;
  }
  return candidates;
}

/** The text of a message's content, whatever its shape. */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (typeof block !== "object" || block === null) return "";
      const {
        text,
        thinking,
        arguments: args,
      } = block as {
        text?: unknown;
        thinking?: unknown;
        arguments?: unknown;
      };
      if (typeof text === "string") return text;
      if (typeof thinking === "string") return thinking;
      return args === undefined ? "" : JSON.stringify(args);
    })
    .join("\n");
}

export interface Estimate {
  system: number;
  /** Conversation so far, including the brief. */
  conversation: number;
  /** Existing files the brief names, by size. */
  files: number;
  total: number;
  namedFiles: string[];
}

/** Tokens the task brings in at the start: system prompt, conversation (with the brief), and the files the brief names. */
export async function estimateTokens(
  systemPrompt: string,
  messages: readonly Message[],
  brief: string,
  cwd: string,
): Promise<Estimate> {
  const system = tokensOfText(systemPrompt);
  let conversation = 0;
  for (const { role, content } of messages) {
    conversation += tokensOfText(contentText(content));
    if ((role === "user" || role === "toolResult") && Array.isArray(content)) {
      conversation += estimateTextAndImageContentTokens(
        content.filter((part) => part.type === "image"),
      );
    }
  }
  const namedFiles: string[] = [];
  let files = 0;
  for (const word of fileCandidates(brief)) {
    const path = isAbsolute(word) ? word : resolve(cwd, word.replace(/^\.\//, ""));
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile()) continue;
    namedFiles.push(word);
    files += Math.ceil(info.size / 4);
  }
  return { system, conversation, files, total: system + conversation + files, namedFiles };
}
