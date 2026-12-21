import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ApiError } from "@pi-spore/module-api";
import { readFileInside } from "@pi-spore/module-api/node";
import {
  type KnowledgeDocument,
  type KnowledgeDocumentRequest,
  KnowledgePath,
  type Project,
  parse,
} from "@pi-spore/shared";

const run = promisify(execFile);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const unavailable = () => new ApiError(503, "docs_unavailable", "Project docs unavailable");
const missing = () => new ApiError(404, "document_unavailable", "Document unavailable");
const maxBytes = 512 * 1024;

export async function documents({ vcs, path }: Project) {
  if (vcs !== "git" || (await realpath(path)) !== path) throw unavailable();
  if ((await lstat(join(path, ".git"))).isSymbolicLink()) throw unavailable();
  // Don't inherit a caller's alternate index or checkout.
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"])
    delete env[key];
  const git = async (...args: string[]) => {
    const { stdout, stderr } = await run("git", args, {
      cwd: path,
      env,
      encoding: "buffer",
      maxBuffer: 1024 * 1024,
      timeout: 5000,
    });
    if (stderr.length) throw unavailable();
    return utf8.decode(stdout);
  };
  if ((await git("rev-parse", "--show-toplevel")) !== `${path}\n`) throw unavailable();
  const files = async (...options: string[]) => {
    const text = await git(
      "ls-files",
      "-z",
      ...options,
      "--",
      ":(icase)docs/*.md",
      ":(icase)docs/*.markdown",
    );
    if (!text) return [];
    if (!text.endsWith("\0")) throw unavailable();
    return text.slice(0, -1).split("\0");
  };
  const tracked = await files("--stage");
  const ignored = new Set(await files("--cached", "--ignored", "--exclude-standard"));
  const paths = new Set<string>();
  let partial = false;
  for (const entry of tracked) {
    const row = /^(\d{6}) [0-9a-f]+ ([0-3])\t(.+)$/s.exec(entry);
    if (!row) throw unavailable();
    const name = row[3];
    if (!name?.startsWith("docs/") || ignored.has(name) || row[1] === "120000") continue;
    if (row[2] !== "0" || (row[1] !== "100644" && row[1] !== "100755")) {
      partial = true;
      continue;
    }
    try {
      paths.add(parse(KnowledgePath, name, "document path"));
    } catch {
      partial = true;
    }
  }
  return { paths, partial };
}

export async function readDocument(root: string, path: string, budget = maxBytes) {
  const parts = path.split("/");
  let directory = root;
  for (const part of parts.slice(0, -1)) {
    directory = join(directory, part);
    if (!(await lstat(directory)).isDirectory()) throw missing();
    const nested = await lstat(join(directory, ".git")).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (nested) throw missing();
  }
  const file = join(root, path);
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1) throw missing();
  const { bytes } = await readFileInside(file, [root], Math.min(maxBytes, budget), (real) => {
    if (real !== file) throw missing();
  });
  return utf8.decode(bytes);
}

export function documentPassage(
  path: string,
  text: string,
  offset: number,
  end: number,
): KnowledgeDocument {
  return {
    kind: "document",
    path,
    text: text.slice(offset, end),
    offset,
    line: text.slice(0, offset).split("\n").length,
    clipped: offset > 0 || end < text.length,
    ...(end < text.length && { nextOffset: end }),
  };
}

export async function inspectDocument(
  project: Project,
  { path, offset = 0 }: KnowledgeDocumentRequest,
) {
  const listed = await documents(project).catch(() => {
    throw unavailable();
  });
  if (!listed.paths.has(path)) throw missing();
  const text = await readDocument(project.path, path).catch(() => {
    throw missing();
  });
  if (offset > text.length) throw new ApiError(400, "bad_offset", "Offset past end of document");
  let end = offset + 8000;
  if (text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end--;
  return documentPassage(path, text, offset, end);
}
