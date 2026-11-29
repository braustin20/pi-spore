import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { ApiError } from "@pi-spore/module-api";
import type { PiProviderEntry, ProviderManifest } from "@pi-spore/shared";
import { createTwoFilesPatch } from "diff";
import {
  applyEdits,
  type Edit,
  type FormattingOptions,
  modify,
  type Node,
  type ParseError,
  parseTree,
} from "jsonc-parser";

/** The text that stands for every `apiKey` and `headers` value in a diff (ADR 0205, decision 5). */
export const REDACTED = "<redacted>";

/** Pi's `models.json` as read: its bytes, or null when there is no file. */
export interface ModelsFile {
  path: string;
  bytes: Buffer | null;
}

export async function readModelsFile(path: string): Promise<ModelsFile> {
  try {
    return { path, bytes: await readFile(path) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path, bytes: null };
    throw error;
  }
}

export const sha256Of = (bytes: Buffer | null): string | null =>
  bytes === null ? null : createHash("sha256").update(bytes).digest("hex");

/** The root object of `models.json`, or 422 naming the file. The message never quotes the file. */
function rootOf(file: ModelsFile, text: string): Node {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors);
  if (errors.length > 0 || root?.type !== "object") {
    throw new ApiError(
      422,
      "provider_config_invalid",
      `${file.path} is not a JSON object: fix it and propose again`,
    );
  }
  return root;
}

const childOf = (node: Node | undefined, key: string): Node | undefined =>
  node?.children?.find((property) => property.children?.[0]?.value === key)?.children?.[1];

/**
 * Refuses a provider name `models.json` already has, so this flow never changes or removes another provider
 * (ADR 0205, decision 3). A `providers` value that is not an object is refused too.
 */
export function refuseExisting(file: ModelsFile, provider: string): void {
  if (file.bytes === null) return;
  const providers = childOf(rootOf(file, file.bytes.toString("utf8")), "providers");
  if (providers === undefined) return;
  if (providers.type !== "object") {
    throw new ApiError(
      422,
      "provider_config_invalid",
      `"providers" in ${file.path} is not an object: fix it and propose again`,
    );
  }
  if (childOf(providers, provider) !== undefined) {
    throw new ApiError(
      409,
      "provider_exists",
      `Pi already has a provider "${provider}" in ${file.path}; pi-spore does not change it`,
    );
  }
}

/**
 * The entry for a manifest. Pi runs `!cat` on the key file itself, so no key value goes in the file
 * (ADR 0205, decision 4). The key path is pi-spore's providers folder plus the manifest's slug.
 */
export function entryOf(manifest: ProviderManifest, keyPath: string | undefined): PiProviderEntry {
  if (keyPath?.includes("'")) {
    throw new ApiError(
      422,
      "provider_key_path_unsafe",
      `The pi-spore home path holds a quote, so Pi's !cat cannot read the key at ${keyPath}: set PI_SPORE_HOME to a path without one`,
    );
  }
  return {
    baseUrl: manifest.endpoint,
    api: manifest.api,
    apiKey: keyPath === undefined ? "none" : `!cat '${keyPath}'`,
    models: [
      {
        id: manifest.model,
        name: manifest.model,
        reasoning: manifest.capabilities.reasoning,
        input: manifest.capabilities.images ? ["text", "image"] : ["text"],
        contextWindow: manifest.tested.contextWindow,
        maxTokens: manifest.tested.maxOutput,
      },
    ],
  };
}

/** Same as the bytes before: one insert, and the rest of the file unchanged. */
function isInsertOnly(before: string, after: string): boolean {
  let prefix = 0;
  while (prefix < before.length && before[prefix] === after[prefix]) prefix++;
  return after.length >= before.length && after.endsWith(before.slice(prefix));
}

/**
 * The new `models.json` text: the old text with `providers.<name>` inserted and every other byte kept
 * (ADR 0205, decision 5). No file becomes a new 2-space JSON file.
 */
export function insertProvider(file: ModelsFile, provider: string, entry: PiProviderEntry): string {
  if (file.bytes === null) {
    return `${JSON.stringify({ providers: { [provider]: entry } }, null, 2)}\n`;
  }
  const before = file.bytes.toString("utf8");
  rootOf(file, before);
  const formattingOptions: FormattingOptions = {
    insertSpaces: true,
    tabSize: 2,
    eol: before.includes("\r\n") ? "\r\n" : "\n",
  };
  const path = ["providers", provider];
  const formatted = applyEdits(before, modify(before, path, entry, { formattingOptions }));
  // jsonc-parser formats the whole line it inserts on. On a file laid out some other way that line would change, so
  // then the insert goes in unformatted: valid JSON, and the user's bytes stay.
  return isInsertOnly(before, formatted)
    ? formatted
    : applyEdits(before, modify(before, path, entry, {}));
}

/** Every `apiKey` value and every value of a `headers` object reads `<redacted>`. */
export function redact(text: string): string {
  if (text === "") return text;
  const root = parseTree(text);
  if (root === undefined) return text;
  const edits: Edit[] = [];
  const hide = (node: Node) =>
    edits.push({ offset: node.offset, length: node.length, content: JSON.stringify(REDACTED) });
  const walk = (node: Node): void => {
    const [key, value] = node.type === "property" ? (node.children ?? []) : [];
    if (key?.value === "apiKey" && value !== undefined) {
      hide(value);
    } else if (key?.value === "headers" && value?.type === "object") {
      for (const header of value.children ?? []) {
        const headerValue = header.children?.[1];
        if (headerValue !== undefined) hide(headerValue);
      }
    } else {
      for (const child of node.children ?? []) walk(child);
    }
  };
  walk(root);
  return applyEdits(text, edits);
}

/** The diff Home shows: redacted views of the old and new text, labeled with the real path. */
export function redactedDiff(file: ModelsFile, after: string): string {
  const before = file.bytes === null ? "" : file.bytes.toString("utf8");
  return createTwoFilesPatch(file.path, file.path, redact(before), redact(after));
}
