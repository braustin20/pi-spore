import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exec } from "./exec.js";

let cwd: string;

beforeAll(async () => {
  cwd = await mkdtemp(join(tmpdir(), "pi-spore-exec-"));
});

afterAll(async () => {
  await rm(cwd, { recursive: true, force: true });
});

describe("exec", () => {
  // A program that reads a non-TTY stdin (`pi --mode json`) waits for it to close, so exec must close it.
  // The extra Vitest time lets exec's own timeout reject first, so a regression says "timed out".
  it("closes the child's stdin so a program that reads it can finish", {
    timeout: 15_000,
  }, async () => {
    const result = await exec(
      process.execPath,
      [
        "-e",
        "process.stdin.resume(); process.stdin.on('end', () => { process.stdout.write('done'); })",
      ],
      { cwd, timeoutMs: 5000 },
    );
    expect(result).toEqual({ code: 0, stdout: "done", stderr: "" });
  });

  it("resolves with a numeric exit code", async () => {
    const result = await exec(process.execPath, ["-e", "process.exit(3)"], { cwd });
    expect(result.code).toBe(3);
  });

  it("rejects when the program does not exist", async () => {
    await expect(exec("pi-spore-not-a-real-program", [], { cwd })).rejects.toThrow(/Cannot run/);
  });
});
