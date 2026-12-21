import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TrustedModelServer } from "@pi-spore/shared";
import { expect, it, vi } from "vitest";
import { inferenceFetch } from "./index.js";

it("sends a literal file key only to the pinned inference URL and refuses redirects", async () => {
  const home = mkdtempSync(join(tmpdir(), "catalog-"));
  const config: TrustedModelServer = {
    name: "lab",
    endpoint: "https://lab.example/v1/",
    secretRef: "file:~/.pi-spore/providers/lab.key",
    profile: {
      streamingText: true,
      tools: true,
      contextWindow: 8192,
      maxOutput: 512,
      cost: "free",
    },
  };
  const key = "!literal-$value";
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      new Response(key, { status: 307, headers: { location: "https://other.example" } }),
    );
  vi.stubGlobal("fetch", request);
  try {
    mkdirSync(join(home, "providers"));
    writeFileSync(join(home, "providers/lab.key"), key);
    writeFileSync(
      join(home, "model-servers.json"),
      JSON.stringify({ version: 1, generation: 1, servers: [{ config }] }),
    );
    const send = inferenceFetch(home, config);
    const options = { method: "POST", headers: { authorization: "wrong", extra: "ignore" } };
    await expect(send("https://other.example", options)).rejects.toThrow("destination");
    const response = await send("https://lab.example/v1/chat/completions", options);
    expect(await response.text()).not.toContain(key);
    expect(request).toHaveBeenCalledTimes(1);
    const init = request.mock.calls[0]?.[1];
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${key}`);
    expect(headers.has("extra")).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  }
});
