import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
