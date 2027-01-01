import { constants } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// Never resolve a provider executable through a project, PATH, or a package-manager shim.
export async function installedCli(name: "codex" | "agy") {
  const home = homedir();
  const uid = process.getuid?.();
  const invalid = new Error(
    `Unsafe installed ${name} executable. Use a trusted standalone binary.`,
  );
  const local = join(home, ".local/bin");
  for (const dir of [local, "/usr/local/bin", "/usr/bin"]) {
    const path = join(dir, name);
    const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw invalid;
    });
    if (!entry) continue;
    const binary = await realpath(path).catch(() => {
      throw invalid;
    });
    for (let parent = dirname(binary); parent !== "/"; parent = dirname(parent)) {
      const directory = await lstat(parent);
      if (
        !directory.isDirectory() ||
        (directory.mode & 0o022) !== 0 ||
        (directory.uid !== 0 && (dir !== local || directory.uid !== uid))
      )
        throw invalid;
      if (dir === local && parent === home) break;
    }
    const stat = await lstat(binary, { bigint: true });
    if (
      !stat.isFile() ||
      (stat.mode & 0o022n) !== 0n ||
      (dir === local
        ? binary !== path || Number(stat.uid) !== uid
        : !binary.startsWith("/usr/") || stat.uid !== 0n)
    )
      throw invalid;
    await access(binary, constants.X_OK).catch(() => {
      throw invalid;
    });
    const relative =
      name === "codex" ? ".codex/auth.json" : ".config/antigravity/credential-user-scope";
    const auth = join(home, relative);
    const login = await lstat(auth, { bigint: true }).catch(() => undefined);
    if (
      !login?.isFile() ||
      login.nlink !== 1n ||
      Number(login.uid) !== uid ||
      (login.mode & 0o7777n) !== 0o600n ||
      (await realpath(auth)) !== auth
    )
      throw new Error(
        `Installed ${name} needs its private CLI login at ~/${relative} (regular file, mode 0600)`,
      );
    return {
      binary,
      auth,
      relative,
      async verify() {
        const current = await lstat(binary, { bigint: true });
        if (
          current.dev !== stat.dev ||
          current.ino !== stat.ino ||
          current.ctimeNs !== stat.ctimeNs ||
          (await realpath(binary)) !== binary ||
          (await realpath(auth)) !== auth
        )
          throw invalid;
        const file = await lstat(auth, { bigint: true });
        if (
          login.dev !== file.dev ||
          login.ino !== file.ino ||
          login.ctimeNs !== file.ctimeNs ||
          file.mode !== login.mode
        )
          throw new Error(`Installed ${name} login changed during launch`);
      },
    };
  }
  throw new Error(`Install standalone ${name} under ~/.local/bin, /usr/local/bin or /usr/bin`);
}
