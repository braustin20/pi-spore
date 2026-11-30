import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { ApiError } from "@pi-spore/module-api";
import type { PiProviderEntry, ProviderManifest } from "@pi-spore/shared";
import { createTwoFilesPatch } from "diff";
import {
  applyEdits,
  type Edit,
  type FormattingOptions,
  type JSONPath,
  modify,
  type Node,
  type ParseError,
  parseTree,
} from "jsonc-parser";

/** The text that stands for every `apiKey` and `headers` value in a diff (ADR 0205, decision 5). */
export const REDACTED = "<redacted>";

/**
 * The backup names under `applies/<applyId>/` (ADR 0205, decision 8). An apply writes `models.json` and its route
 * writes `settings.json`, so each keeps its own pair of names in that one folder.
 */
export const APPLY_BACKUP = {
  before: "before.json",
  after: "after.json",
  absent: "before.absent",
};
export const ROUTE_BACKUP = {
  before: "settings-before.json",
  after: "settings-after.json",
  absent: "settings-before.absent",
};

/** A JSON config file pi-spore edits: its bytes, or null when there is no file. */
export interface ConfigFile {
  path: string;
  bytes: Buffer | null;
}

/** The bytes of a file, or null when it does not exist. Any other read error goes up. */
export async function readBytes(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function readConfigFile(path: string): Promise<ConfigFile> {
  return { path, bytes: await readBytes(path) };
}

/**
 * Writes through a temp file and a rename, so a reader never sees half a file. A failed write leaves no temp file.
 * The mode is the file's own, since these files hold key paths and a user's own settings.
 */
export async function writeAtomic(
  path: string,
  data: string | Buffer,
  mode: number,
): Promise<void> {
  const temp = join(dirname(path), `.${basename(path)}.pi-spore-${process.pid}.tmp`);
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(temp, data, { mode });
    await chmod(temp, mode);
    await rename(temp, path);
  } catch (error) {
    // A temp file that cannot be removed must not stand in for the error that says why the write failed.
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Why a file error happened, as ` (EACCES)`, or nothing. The error's own text can quote a path or a value. */
export function errnoOf(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === "string" && /^E[A-Z0-9]+$/.test(code) ? ` (${code})` : "";
}

export const sha256Of = (bytes: Buffer | null): string | null =>
  bytes === null ? null : createHash("sha256").update(bytes).digest("hex");

/** The root object of a config file, or 422 naming the file. The message never quotes the file. */
function rootOf(file: ConfigFile, text: string): Node {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors);
  if (errors.length > 0 || root?.type !== "object") {
    throw new ApiError(
      422,
      "provider_config_invalid",
      `${file.path} is not a JSON object: fix the file and try again`,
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
export function refuseExisting(file: ConfigFile, provider: string): void {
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
 * The old text with `value` at `path` and every other byte kept (ADR 0205, decision 5). No file is rewritten from a
 * parsed copy: a user's own layout, comments, and unrelated keys stay as they are.
 */
export function insertValue(before: string, path: JSONPath, value: unknown): string {
  const formattingOptions: FormattingOptions = {
    insertSpaces: true,
    tabSize: 2,
    eol: before.includes("\r\n") ? "\r\n" : "\n",
  };
  const formatted = applyEdits(before, modify(before, path, value, { formattingOptions }));
  // jsonc-parser formats the whole line it inserts on. On a file laid out some other way that line would change, so
  // then the insert goes in unformatted: valid JSON, and the user's bytes stay.
  return isInsertOnly(before, formatted)
    ? formatted
    : applyEdits(before, modify(before, path, value, {}));
}

/**
 * The new `models.json` text: the old text with `providers.<name>` inserted. No file becomes a new 2-space JSON file.
 */
export function insertProvider(file: ConfigFile, provider: string, entry: PiProviderEntry): string {
  if (file.bytes === null) {
    return `${JSON.stringify({ providers: { [provider]: entry } }, null, 2)}\n`;
  }
  const before = file.bytes.toString("utf8");
  rootOf(file, before);
  return insertValue(before, ["providers", provider], entry);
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
export function redactedDiff(file: ConfigFile, after: string): string {
  const before = file.bytes === null ? "" : file.bytes.toString("utf8");
  return createTwoFilesPatch(file.path, file.path, redact(before), redact(after));
}
