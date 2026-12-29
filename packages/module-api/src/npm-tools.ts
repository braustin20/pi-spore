import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath } from "node:fs/promises";
import { libraryMounts } from "./review-libraries.js";

/** Only system executables, the server's Node, and their individual ELF dependencies. */
export async function npmTools(signal: AbortSignal) {
  if (process.versions.node.split(".")[0] !== "26")
    throw new Error("Isolated npm requires Node 26");
  const mounts = new Map<string, string>();
  for (const name of ["node", "env", "sh", "git", "mkfifo", "tar", "cp", "rm", "true", "false"]) {
    const path = name === "node" ? process.execPath : await realpath(`/usr/bin/${name}`);
    mounts.set(`/usr/bin/${name}`, path);
    for (const [target, source] of await libraryMounts(path, signal, false, name === "node"))
      mounts.set(target, source);
  }
  const digest = createHash("sha256");
  const args: string[] = [];
  for (const [target, path] of mounts) {
    const file = createHash("sha256");
    for await (const chunk of createReadStream(path, { signal })) file.update(chunk);
    digest.update(target).update(file.digest());
    args.push("--ro-bind", path, target);
  }
  return { args, hash: digest.digest("hex") };
}
