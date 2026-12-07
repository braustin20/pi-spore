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
  type ModificationOptions,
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

/**
 * The file's text, refused when pi-spore and Pi would not read the same JSON out of it. Pi strips `//` comments to
 * the next line feed and knows no block comment; jsonc-parser ends a line comment at a lone carriage return and skips
 * a block comment. Either in the file can hide a key from one reader and leave it live for the other, and a decode
 * that had to replace bytes would write those replacements back.
 */
function textOf(file: ConfigFile): string {
  const bytes = file.bytes ?? Buffer.alloc(0);
  const text = bytes.toString("utf8");
  const bad = (said: string) =>
    new ApiError(422, "provider_config_invalid", `${file.path} ${said}: fix it and propose again`);
  if (!Buffer.from(text, "utf8").equals(bytes)) throw bad("is not valid UTF-8");
  if (/\r(?!\n)/.test(text)) throw bad("has a line that ends with a lone carriage return");
  if (text.includes("/*")) throw bad('has a "/*" comment, which Pi reads as JSON');
  return text;
}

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
 * The value of `key` in an object node, refusing a file that names it twice: the edit jsonc-parser makes lands on the
 * first and Pi's own `JSON.parse` keeps the last, so a repeated key would have pi-spore check one value and change
 * another.
 */
function once(node: Node | undefined, key: string, named: string): Node | undefined {
  const found = (node?.children ?? []).filter((property) => property.children?.[0]?.value === key);
  if (found.length > 1) {
    throw new ApiError(
      422,
      "provider_config_invalid",
      `${named} has the "${key}" key twice: fix it and propose again`,
    );
  }
  return found[0]?.children?.[1];
}

/** One entry of a provider's `models` list. */
type PiModel = PiProviderEntry["models"][number];

/** The provider entry a model can only be appended to. */
const notAddable = (file: ConfigFile, provider: string): ApiError =>
  new ApiError(
    422,
    "provider_config_invalid",
    `"providers.${provider}" in ${file.path} is not an object with a "models" array: fix it and propose again`,
  );

/**
 * Whether `providers.<id>` is already in the file, which decides whether a proposal adds a provider or a model to it.
 * A file that has the name can only gain a model, so an entry nothing can be appended to, a `baseUrl` or `api` other
 * than the manifest's, a model id the entry already has, and a repeated key on any of that path are each refused. A
 * `providers` value that is not an object is refused too. Every message names the field it conflicts on and never
 * quotes the file, so nothing read out of it, such as a key, comes back.
 */
export function existingProvider(file: ConfigFile, manifest: ProviderManifest): boolean {
  if (file.bytes === null) return false;
  const providers = once(rootOf(file, textOf(file)), "providers", file.path);
  if (providers === undefined) return false;
  if (providers.type !== "object") {
    throw new ApiError(
      422,
      "provider_config_invalid",
      `"providers" in ${file.path} is not an object: fix it and propose again`,
    );
  }
  const provider = `provider "${manifest.id}" in ${file.path}`;
  const entry = once(providers, manifest.id, `"providers" in ${file.path}`);
  if (entry === undefined) return false;
  const models = once(entry, "models", provider);
  if (entry.type !== "object" || models?.type !== "array") {
    throw notAddable(file, manifest.id);
  }
  for (const [field, wanted] of [
    ["baseUrl", manifest.endpoint],
    ["api", manifest.api],
  ] as const) {
    if (once(entry, field, provider)?.value !== wanted) {
      throw new ApiError(
        409,
        "provider_mismatch",
        `The "${field}" of ${provider} is not the manifest's: fix one of them and propose again`,
      );
    }
  }
  for (const model of models.children ?? []) {
    if (once(model, "id", `a model of ${provider}`)?.value === manifest.model) {
      throw new ApiError(
        409,
        "provider_model_exists",
        `${provider} already has a model "${manifest.model}", so there is nothing to add`,
      );
    }
  }
  return true;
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
export function insertValue(
  before: string,
  path: JSONPath,
  value: unknown,
  options: ModificationOptions = {},
): string {
  const formattingOptions: FormattingOptions = {
    insertSpaces: true,
    tabSize: 2,
    eol: before.includes("\r\n") ? "\r\n" : "\n",
  };
  const formatted = applyEdits(
    before,
    modify(before, path, value, { formattingOptions, ...options }),
  );
  // jsonc-parser formats the whole line it inserts on. On a file laid out some other way that line would change, so
  // then the insert goes in unformatted: valid JSON, and the user's bytes stay.
  return isInsertOnly(before, formatted)
    ? formatted
    : applyEdits(before, modify(before, path, value, options));
}

/**
 * The new `models.json` text: the old text with `providers.<name>` inserted. No file becomes a new 2-space JSON file.
 */
export function insertProvider(file: ConfigFile, provider: string, entry: PiProviderEntry): string {
  if (file.bytes === null) {
    return `${JSON.stringify({ providers: { [provider]: entry } }, null, 2)}\n`;
  }
  const before = textOf(file);
  rootOf(file, before);
  return insertValue(before, ["providers", provider], entry);
}

/**
 * The new `models.json` text: the old text with `model` appended to `providers.<name>.models`, and every other byte
 * kept. `existingProvider` is what said the provider is there and can take one.
 */
export function insertModel(file: ConfigFile, provider: string, model: PiModel): string {
  const before = textOf(file);
  const models = childOf(childOf(childOf(rootOf(file, before), "providers"), provider), "models");
  if (models?.type !== "array") throw notAddable(file, provider);
  return insertValue(
    before,
    ["providers", provider, "models", models.children?.length ?? 0],
    model,
    { isArrayInsertion: true },
  );
}

/** The one model of a change's entry, which is what an add-model apply appends. */
export function modelOf(entry: PiProviderEntry): PiModel {
  const [model] = entry.models;
  if (model === undefined) {
    throw new ApiError(
      422,
      "approval_subject_changed",
      "This change holds no model to add: decline it and propose again",
    );
  }
  return model;
}

/**
 * Every `apiKey` value, every value of a `headers` object, and a `headers` value that is no object at all read
 * `<redacted>`.
 */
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
    } else if (key?.value === "headers") {
      if (value?.type === "object") {
        for (const header of value.children ?? []) {
          const headerValue = header.children?.[1];
          if (headerValue !== undefined) hide(headerValue);
        }
      } else if (value !== undefined) {
        // Nothing can be picked out of a value that is not a list of headers, so all of it goes.
        hide(value);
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
