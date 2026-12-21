import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { ApiError } from "@pi-spore/module-api";

export const verifier = (bearer: string) => createHash("sha256").update(bearer).digest("hex");

export function issueCredential(path: string): string {
  const folder = dirname(path);
  let created = false;
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const info = lstatSync(folder);
    if (!info.isDirectory() || (info.mode & 0o7777) !== 0o700) {
      throw new ApiError(500, "unsafe_folder", `Messaging folder ${folder} must have mode 0700`);
    }
    const fd = openSync(path, "wx", 0o600);
    created = true;
    try {
      if ((fstatSync(fd).mode & 0o7777) !== 0o600) {
        throw new ApiError(500, "unsafe_file", `Messaging file ${path} must have mode 0600`);
      }
      const bearer = randomBytes(32).toString("base64url");
      writeFileSync(fd, bearer);
      fsyncSync(fd);
      return verifier(bearer);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (created) rmSync(path, { force: true });
    if (error instanceof ApiError) throw error;
    throw new ApiError(500, "credential_write_failed", `Cannot create messaging file ${path}`);
  }
}
