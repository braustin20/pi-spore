import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, opendir, readdir, rename, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { ApiError } from "@pi-spore/module-api";
import { readFileInside } from "@pi-spore/module-api/node";
import {
  MEMORY_MAX_BYTES,
  MemoryId,
  type MemoryList,
  MemoryMetadata,
  type MemoryNote,
  type MemoryOwner,
  type MemoryReceipt,
  parse,
  parseJsonBody,
  ValidationError,
} from "@pi-spore/shared";

const versionOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;
const invalid = (problem: string) => new ApiError(422, "invalid_memory", problem);
const missing = () => new ApiError(404, "memory_not_found", "Memory note not found");
const tooLarge = () => new ApiError(413, "memory_too_large", "Memory files are limited to 64 KiB");
const location = (owner: MemoryOwner) =>
  owner.scope === "project" ? `memory/projects/${owner.projectId}` : "memory/global";

async function directory(home: string, owner: MemoryOwner, create = false): Promise<string> {
  let folder = home;
  for (const part of location(owner).split("/")) {
    folder = join(folder, part);
    if (create) {
      await mkdir(folder, { mode: 0o700 }).catch((error) => {
        if (errno(error) !== "EEXIST") throw error;
      });
    }
    if (!(await lstat(folder)).isDirectory()) {
      throw invalid("Expected a directory, not a link or file");
    }
  }
  return folder;
}

function decode(bytes: Buffer, owner: MemoryOwner, id: string): MemoryNote {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalid("Invalid UTF-8");
  }
  const header = /^---\r?\n([^\r\n]*)\r?\n---\r?\n/.exec(text);
  if (!header) throw invalid("Expected one JSON line between --- delimiters");
  let metadata: MemoryMetadata;
  try {
    metadata = parseJsonBody(MemoryMetadata, header[1] ?? "", "memory metadata");
  } catch {
    throw invalid("Invalid format or metadata");
  }
  if (metadata.id !== id || location(metadata.owner) !== location(owner)) {
    throw invalid("Note ID or owner does not match its location");
  }
  const body = text.slice(header[0].length);
  if (!body.trim()) throw invalid("Empty Markdown body");
  return { ...metadata, body, version: versionOf(bytes) };
}

async function readNote(folder: string, owner: MemoryOwner, id: string): Promise<MemoryNote> {
  const path = join(folder, `${id}.md`);
  const info = await lstat(path);
  if (!info.isFile()) throw invalid("Expected a regular file, not a link or directory");
  if (info.size > MEMORY_MAX_BYTES) throw tooLarge();
  const { bytes } = await readFileInside(path, [folder], MEMORY_MAX_BYTES).catch(() => {
    throw invalid("Could not read the note safely");
  });
  return decode(bytes, owner, id);
}

function problem(error: unknown): string {
  if (error instanceof ValidationError) return "Invalid note filename";
  return error instanceof ApiError ? error.message : "Could not read memory from disk";
}

export async function noteCandidates(home: string, owner: MemoryOwner) {
  const ids: string[] = [];
  let entries = 0;
  try {
    for await (const { name } of await opendir(await directory(home, owner))) {
      if (++entries > 1024) break;
      if (name.endsWith(".md")) ids.push(name.slice(0, -3));
    }
  } catch (error) {
    if (errno(error) !== "ENOENT") throw error;
  }
  return { ids: ids.sort().slice(-64), partial: entries > 1024 || ids.length > 64 };
}

export async function listNotes(home: string, owner: MemoryOwner, result: MemoryList) {
  const path = location(owner);
  let folder: string;
  let names: string[];
  try {
    folder = await directory(home, owner);
    names = await readdir(folder);
  } catch (error) {
    if (errno(error) !== "ENOENT") result.errors.push({ owner, path, problem: problem(error) });
    return;
  }
  for (const name of names.sort()) {
    if (!name.endsWith(".md")) continue;
    const id = name.slice(0, -3);
    try {
      parse(MemoryId, id, "memory ID");
      const { title, status, revision, updatedAt } = await readNote(folder, owner, id);
      result.notes.push({ owner, id, title, status, revision, updatedAt });
    } catch (error) {
      result.errors.push({ owner, id, path: `${path}/${name}`, problem: problem(error) });
    }
  }
}

export async function recipientNote(home: string, owner: MemoryOwner, id: string) {
  parse(MemoryId, id, "memory ID");
  const folder = await directory(home, owner);
  try {
    return await readNote(folder, owner, id);
  } catch (error) {
    if (errno(error) === "ENOENT") return undefined;
    throw error;
  }
}

export async function loadNote(home: string, owner: MemoryOwner, id: string) {
  try {
    const note = await recipientNote(home, owner, id);
    if (!note) throw missing();
    return note;
  } catch (error) {
    if (errno(error) === "ENOENT") throw missing();
    if (error instanceof ApiError || error instanceof ValidationError) throw error;
    throw invalid(problem(error));
  }
}

export async function saveNote(
  home: string,
  metadata: MemoryMetadata,
  body: string,
  mode: "create" | "correct",
): Promise<MemoryReceipt> {
  const { id, owner, revision } = metadata;
  if (!body.isWellFormed()) throw new ApiError(400, "invalid_request", "Invalid Unicode in body");
  const bytes = Buffer.from(`---\n${JSON.stringify(metadata)}\n---\n${body}`);
  if (bytes.length > MEMORY_MAX_BYTES) throw tooLarge();
  const version = versionOf(bytes);
  try {
    const folder = await directory(home, owner, mode === "create");
    const path = join(folder, `${id}.md`);
    const temporary = join(folder, `.${randomUUID()}.tmp`);
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(bytes).finally(() => handle.close());
      // A hard link publishes the complete file only if the name is still free.
      if (mode === "create") await link(temporary, path);
      else await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
    return { id, owner, revision, version };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (errno(error) === "EEXIST") throw new ApiError(409, "memory_exists", "Note already exists");
    throw new ApiError(500, "memory_write_failed", "Could not save the note");
  }
}

export async function removeNote(home: string, note: MemoryNote) {
  try {
    await unlink(join(await directory(home, note.owner), `${note.id}.md`));
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(500, "memory_write_failed", "Could not remove the note");
  }
}
