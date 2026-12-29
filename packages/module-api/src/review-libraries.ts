import { execFile } from "node:child_process";
import { open, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import Type from "typebox";
import { Check } from "typebox/value";

const run = promisify(execFile);
const library = Type.String({
  pattern: "^lib[A-Za-z0-9_+.~-]+\\.so(?:\\.[0-9]+)*$",
  maxLength: 255,
});
const elf = Type.String({ pattern: "Elf file type is (?:DYN|EXEC) " });
const unsupported = () =>
  new Error(
    "Unsupported native runtime. Use glibc Linux x64 or arm64, GNU readelf at /usr/bin/readelf, and standalone binaries with system libraries.",
  );

async function nodeScript(path: string) {
  const file = await open(path, "r");
  try {
    const prefix = Buffer.from("#!/bin/node\n");
    const { buffer } = await file.read(Buffer.alloc(prefix.length));
    return prefix.equals(buffer);
  } finally {
    await file.close();
  }
}

// Inspect ELF metadata, never run the CLI, its loader or ldd on the host.
export async function libraryMounts(
  binary: string,
  signal: AbortSignal,
  relay: boolean,
  realtime = false,
) {
  const arch = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : undefined;
  if (process.platform !== "linux" || !arch || !(await stat(binary)).isFile()) throw unsupported();
  const loader = arch === "x86_64" ? "ld-linux-x86-64.so.2" : "ld-linux-aarch64.so.1";
  const roots = [
    `/lib/${arch}-linux-gnu`,
    `/usr/lib/${arch}-linux-gnu`,
    "/lib64",
    "/usr/lib64",
    "/lib",
    "/usr/lib",
  ];
  const resolve = async (name: string) => {
    for (const root of roots) {
      const path = await realpath(join(root, name)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw unsupported();
        return undefined;
      });
      if (!path) continue;
      if (
        !roots.includes(dirname(path)) ||
        !(await stat(path)).isFile() ||
        !(
          Check(library, basename(path)) ||
          (name === "libz.so.1" && /^libz\.so\.1(?:\.[0-9]+)+\.zlib-ng$/.test(basename(path))) ||
          basename(path) === loader ||
          /^ld-[0-9.]+\.so$/.test(basename(path))
        )
      )
        throw unsupported();
      return path;
    }
    throw new Error(`Missing system library ${name} for the isolated native runtime`);
  };
  const mounts = new Map<string, string>();
  if (realtime) {
    const rt = await resolve("librt.so.1");
    mounts.set(join(dirname(rt), "librt.so.1"), rt);
  }
  const needed = new Set<string>();
  const files = new Set(relay ? [process.execPath] : []);
  if (!relay || !(await nodeScript(binary))) files.add(binary);
  for (const file of files) {
    signal.throwIfAborted();
    const { stdout, stderr } = await run("/usr/bin/readelf", ["-Wld", "--", file], {
      env: { LC_ALL: "C" },
      timeout: 5000,
      signal,
    }).catch(() => {
      throw unsupported();
    });
    if (stderr || !Check(elf, stdout)) throw unsupported();
    for (const line of stdout.split("\n")) {
      if (
        (file === process.execPath || file === binary) &&
        line.includes("Requesting program interpreter:")
      ) {
        const target = roots
          .map((root) => join(root, loader))
          .find((path) => line.trim() === `[Requesting program interpreter: ${path}]`);
        if (!target) throw unsupported();
        mounts.set(target, await resolve(loader));
      }
      if (!line.includes("(NEEDED)")) continue;
      const name = /Shared library: \[([^\]]+)\]$/.exec(line)?.[1];
      if (name === loader) continue;
      if (!Check(library, name)) throw unsupported();
      if (needed.has(name)) continue;
      if (needed.size >= 128) throw unsupported();
      needed.add(name);
      const source = await resolve(name);
      mounts.set(join(dirname(source), name), source);
      files.add(source);
    }
  }
  return mounts;
}

export async function reviewLibraries(binary: string, signal: AbortSignal, relay: boolean) {
  const mounts = await libraryMounts(binary, signal, relay);
  return [...mounts].flatMap(([target, source]) => ["--ro-bind", source, target]);
}
