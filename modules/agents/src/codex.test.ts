import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { workspaceTool } from "@pi-spore/shared";
import { expect, it, vi } from "vitest";
import { codex } from "./codex.js";
import { codexProcess } from "./codex-process.js";
import type { Launch } from "./runtime.js";

const fake = (scenario: string, sync: string) => ({
  command: process.execPath,
  args: [
    fileURLToPath(new URL("../test-fixtures/fake-codex.mjs", import.meta.url)),
    scenario,
    sync,
  ],
});

it.each(["worker", "reviewer"])(
  "starts an isolated Codex %s thread with explicit instructions",
  async (role) => {
    const root = await mkdtemp(join(tmpdir(), "codex-test-"));
    const runtime = codex(root, fake("isolated", root));
    const session = await runtime.launch(
      { defaults: { provider: "codex", modelId: "gpt-5.4", thinking: "high" } } as Launch,
      () => {},
    );
    try {
      const dir = join(root, "codex-stage/isolated/skills/project-wiki");
      await mkdir(dir, { recursive: true });
      await copyFile(
        new URL("../../../pi-skills/project-wiki/SKILL.md", import.meta.url),
        join(dir, "SKILL.md"),
      );
      const worker = role === "worker";
      const isolated = {
        binding: role,
        access: "isolated" as const,
        worker,
        schema: workspaceTool(worker),
        open: vi.fn(),
        check: vi.fn(),
        operate: vi.fn(),
      };
      const wire = Object.assign(
        vi.fn(async () => undefined),
        {
          submission: { turn: role, isolated, requireCurrent: vi.fn(), prepare: vi.fn() },
        },
      );
      await expect(session.ready(wire)).resolves.toMatchObject({
        model: { provider: "codex", id: "gpt-5.4" },
        thinkingLevel: "high",
      });
    } finally {
      await session.stop();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each(["cancel", "timeout"])(
  "reaps a Codex pipe holder after leader exit on %s",
  async (action) => {
    const sync = await mkdtemp(join(tmpdir(), "codex-test-"));
    const server = createServer();
    server.listen(join(sync, "holder"));
    await once(server, "listening");
    const connected = once(server, "connection", { signal: AbortSignal.timeout(3000) });
    let holder: Socket | undefined;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const runtime = codex("unused", fake("codex-descendant", sync));
    const session = await runtime.launch(
      { defaults: { provider: "codex", modelId: "gpt-5.4", thinking: "high" } } as Launch,
      () => {},
    );
    const wire = Object.assign(
      vi.fn(async () => undefined),
      { submission: { turn: "review", requireCurrent: vi.fn(), prepare: vi.fn() } },
    );
    try {
      await session.ready(wire);
      await session.prompt({
        text: 'Turn: review\nReview packet (JSON):\n{"diff":"+bad change","revision":{"to":"head"}}',
        images: [],
        whileBusy: "steer",
      });
      [holder] = await connected;
      if (!holder) throw new Error("No pipe holder");
      const closed = once(holder, "close", { signal: AbortSignal.timeout(1500) }).then(
        () => true,
        () => false,
      );
      if (action === "timeout") {
        vi.advanceTimersByTime(180000);
        expect(session.signal?.reason.message).toContain("timed out");
      }
      const stopped = action === "cancel" ? session.cancel() : session.stop();
      expect(await closed, "descendant still holds stdout").toBe(true);
      await stopped;
      expect(session.signal?.aborted).toBe(true);
      expect(wire).not.toHaveBeenCalled();
    } finally {
      holder?.destroy();
      server.close();
      vi.useRealTimers();
      await session.stop();
      await rm(sync, { recursive: true, force: true });
    }
  },
);

it("bounds escaped Codex frames in UTF-8 including the newline before writing", async () => {
  const received: string[] = [];
  const fail = vi.fn();
  const peer = await codexProcess(
    "unused",
    fake("codex-size", "unused"),
    new AbortController().signal,
    (line) => received.push(line),
    fail,
  );
  const limit = 1024 * 1024;
  const prefix = 'é"'.repeat(200000);
  const text = prefix + "a".repeat(limit - Buffer.byteLength(JSON.stringify({ text: prefix })) - 1);
  try {
    peer.send({ text });
    expect(() => peer.send({ text: `${text}a` })).toThrow(/1 MiB/);
    await peer.end();
    expect(received).toEqual([String(limit)]);
    expect(fail).not.toHaveBeenCalled();
  } finally {
    await peer.dispose();
  }
});
