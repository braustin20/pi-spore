import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { installedCli } from "./installed-cli.js";

it.each([
  ["codex", ".codex/auth.json"],
  ["agy", ".config/antigravity/credential-user-scope"],
] as const)(
  "selects only the installed %s login and rejects changes before use",
  async (name, relative) => {
    const home = mkdtempSync(join(tmpdir(), "spore-cli-"));
    try {
      vi.stubEnv("HOME", home);
      const binary = join(home, ".local/bin", name);
      const auth = join(home, relative);
      mkdirSync(dirname(binary), { recursive: true });
      mkdirSync(dirname(auth), { recursive: true });
      writeFileSync(binary, "fixture", { mode: 0o700 });
      symlinkSync(binary, auth);
      await expect(installedCli(name)).rejects.toThrow("private CLI login");
      rmSync(auth);
      writeFileSync(auth, "{}", { mode: 0o600 });
      const cli = await installedCli(name);
      expect(cli).toMatchObject({ binary, auth, relative });
      await cli.verify();
      chmodSync(auth, 0o644);
      await expect(cli.verify()).rejects.toThrow("login changed");
      await expect(installedCli(name)).rejects.toThrow("private CLI login");
      chmodSync(binary, 0o777);
      await expect(installedCli(name)).rejects.toThrow("Unsafe installed");
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  },
);
