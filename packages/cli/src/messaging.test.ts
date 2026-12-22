import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentsModule } from "@pi-spore/mod-agents/server";
import { attentionModule } from "@pi-spore/mod-attention/server";
import { memoryModule } from "@pi-spore/mod-memory/server";
import { createMessagingModule } from "@pi-spore/mod-messaging/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import { createTestServer, TEST_TOKEN } from "@pi-spore/server-core/testing";
import {
  LocalMessagingThreads,
  MessagingReceipt,
  MessagingReplyPage,
  MessagingThread,
  type Project,
  parse,
} from "@pi-spore/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { type CliDeps, run } from "./cli.js";

const statusInput = { projectId: "project", requestId: "request" };
const noNetwork = async () => {
  throw new Error("network forbidden");
};

async function start(home: string, firstId = 0) {
  const listeners: Server[] = [];
  const messaging = createMessagingModule({
    lookup: () => undefined,
    listening(_, listener) {
      listeners.push(listener);
    },
  });
  const server = await createTestServer(
    [
      projectsModule,
      vcsFolderModule,
      workspacesModule,
      memoryModule,
      createAgentsModule({ maxLive: 0 }),
      attentionModule,
      messaging,
    ],
    { home, firstId },
  );
  const [loopback] = listeners;
  if (!loopback) throw new Error("Missing loopback listener");
  return {
    server,
    port: (loopback.address() as AddressInfo).port,
    async stop() {
      loopback.closeAllConnections();
      await loopback[Symbol.asyncDispose]();
      server.close();
    },
  };
}

function cli(input: unknown, fetcher: typeof fetch = noNetwork) {
  const out: string[] = [];
  const err: string[] = [];
  const sent: { url: string; redirect: RequestInit["redirect"]; headers: Headers }[] = [];
  const deps: CliDeps = {
    fetch: (async (input: URL, init?: RequestInit) => {
      sent.push({
        url: input.toString(),
        redirect: init?.redirect,
        headers: new Headers(init?.headers),
      });
      return await fetcher(input, init);
    }) as typeof fetch,
    env: {
      PI_SPORE_URL: "http://127.0.0.1:1",
      PI_SPORE_PORT: "1",
      PI_SPORE_TOKEN: TEST_TOKEN,
    },
    out: (line) => out.push(line),
    write: () => {},
    err: (line) => err.push(line),
    readToken: vi.fn(() => TEST_TOKEN),
    readStdin: async () => (typeof input === "string" ? input : (JSON.stringify(input) ?? "")),
    resolvePath: vi.fn((path: string) => path),
    newKey: () => {
      throw new Error("desktop idempotency key used");
    },
    now: () => 0,
    system: {} as CliDeps["system"],
  };
  return { deps, out, err, sent };
}

it("shares local replies and preserves the first sender on replay after restart without credentials", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-spore-cli-messaging-"));
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({ messaging: { loopback: { enabled: true } } }),
  );
  let running = await start(home);
  onTestFinished(async () => {
    await running.stop();
    rmSync(home, { recursive: true, force: true });
  });
  const path = join(home, "app");
  mkdirSync(path);
  const response = await running.server.request("POST", "/api/projects", { path });
  const projectId = ((await response.json()) as { project: Project }).project.id;
  const call = async (command: string, input: unknown, ...args: string[]) => {
    const { deps, sent, out, err } = cli(input, globalThis.fetch);
    const port = running.port;
    expect(await run(["messaging", command, "--port", String(port), ...args], deps)).toBe(0);
    expect(err).toEqual([]);
    expect(out).toHaveLength(1);
    expect(deps.readToken).not.toHaveBeenCalled();
    expect(deps.resolvePath).not.toHaveBeenCalled();
    expect(sent[0]?.url).toBe(`http://127.0.0.1:${port}/${command}`);
    expect(sent[0]?.redirect).toBe("manual");
    expect(sent[0]?.headers.has("authorization")).toBe(false);
    return JSON.parse(out[0] ?? "");
  };
  expect(
    await call(
      "submit",
      { projectId, kind: "model_change", server: "unlisted" },
      "--retry-key",
      "change",
    ),
  ).toMatchObject({ status: "informational" });
  const ask = (sender: string) =>
    call(
      "submit",
      { projectId, kind: "question", text: "When?" },
      "--retry-key",
      "ask",
      "--from",
      sender,
    );
  const receipt = parse(MessagingReceipt, await ask("Beacon"), "receipt");
  expect(receipt.status).toBe("accepted");
  await running.stop();
  running = await start(home, 1000);
  const { server } = running;
  const local = await server.request("GET", "/api/messaging/local-threads");
  const threads = parse(LocalMessagingThreads, await local.json(), "local threads");
  expect(threads).toEqual([{ projectId, grantId: expect.any(String) }]);
  const base = `/api/messaging/assistants/local/projects/${projectId}`;
  const { requestId } = receipt;
  const reply = await server.request(
    "POST",
    `${base}/replies`,
    { grantId: threads[0]?.grantId, requestId, text: "At noon" },
    { "idempotency-key": "reply" },
  );
  expect(reply.status).toBe(201);
  const current = await ask("Kite");
  expect(current).toEqual({ requestId, status: "answered", reason: null });
  expect(await call("status", { projectId, requestId })).toEqual(current);
  const page = parse(
    MessagingReplyPage,
    await call("replies", { projectId, requestId }),
    "replies",
  );
  expect(page.replies).toMatchObject([{ author: "user", text: "At noon" }]);
  const thread = await server.request("GET", `${base}/thread`);
  expect(parse(MessagingThread, await thread.json(), "thread").entries).toMatchObject([
    { kind: "model_change" },
    { id: requestId, from: "Beacon" },
    { author: "user", requestId },
  ]);
});

it("does not follow redirects or disclose input and server bodies", async () => {
  const input = { projectId: "project", requestId: "private-request" };
  const redirected = cli(
    input,
    async () =>
      new Response("private redirect body", {
        status: 302,
        headers: { location: "http://127.0.0.1:1/private" },
      }),
  );
  expect(await run(["messaging", "status"], redirected.deps)).toBe(1);
  expect(redirected.sent).toHaveLength(1);
  expect(redirected.sent[0]?.redirect).toBe("manual");
  expect(redirected.out).toEqual([]);
  expect(redirected.err.join("\n")).toContain("redirected");
  expect(redirected.err.join("\n")).not.toContain("private");

  const failed = cli(input, async () =>
    Response.json({ error: { code: "private", message: "private server body" } }, { status: 400 }),
  );
  expect(await run(["messaging", "status"], failed.deps)).toBe(1);
  expect(failed.out).toEqual([]);
  expect(failed.err.join("\n")).not.toContain("private");
});

it("keeps the explicit Host header on port 80", async () => {
  const result = cli(statusInput, async () =>
    Response.json({ requestId: "request", status: "answered", reason: null }),
  );
  expect(await run(["messaging", "status", "--port", "80"], result.deps)).toBe(0);
  expect(result.sent[0]?.headers.get("host")).toBe("127.0.0.1:80");
});

it("keeps the default port and rejects legacy credentials and invalid input before fetching", async () => {
  const defaultPort = cli(statusInput, async () =>
    Response.json({ requestId: "request", status: "answered", reason: null }),
  );
  expect(await run(["messaging", "status"], defaultPort.deps)).toBe(0);
  expect(defaultPort.sent[0]?.url).toBe("http://127.0.0.1:7431/status");
  for (const args of [
    ["status", "--credential-file", "old"],
    ["status", "--port", "0"],
    ["status", "--from", "name"],
    ["submit"],
    ["submit", "--retry-key", "send", "--from", " "],
  ]) {
    const result = cli(
      args[0] === "submit" ? { projectId: "project", kind: "notice", text: "Ready" } : statusInput,
    );
    expect(await run(["messaging", ...args], result.deps)).toBe(2);
    expect(result.sent).toEqual([]);
    expect(result.deps.resolvePath).not.toHaveBeenCalled();
  }
  const badJson = cli('{"projectId":"project"');
  expect(await run(["messaging", "status"], badJson.deps)).toBe(2);
  expect(badJson.sent).toEqual([]);
  expect(badJson.err.join("\n")).not.toContain("project");
});
