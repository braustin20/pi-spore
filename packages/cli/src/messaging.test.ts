import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { createAgentsModule } from "@pi-spore/mod-agents/server";
import { attentionModule } from "@pi-spore/mod-attention/server";
import { memoryModule } from "@pi-spore/mod-memory/server";
import { createMessagingModule } from "@pi-spore/mod-messaging/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import { createTestServer, TEST_TOKEN, type TestServer } from "@pi-spore/server-core/testing";
import {
  MessagingAssistant,
  MessagingReceipt,
  MessagingReplyPage,
  type Project,
  parse,
} from "@pi-spore/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type CliDeps, run } from "./cli.js";

const root = "/api/messaging/assistants";
const statusInput = { projectId: "project", requestId: "request" };
const noNetwork = async () => {
  throw new Error("network forbidden");
};

interface Running {
  server: TestServer;
  listeners: Server[];
  ports: Record<string, number>;
}

let scratch: string;
let running: Running | undefined;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "pi-spore-cli-messaging-"));
});

afterEach(async () => {
  try {
    await stop();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

async function start(home: string, firstId = 0): Promise<Running> {
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({ messaging: { loopback: { enabled: true }, tailscale: { enabled: true } } }),
  );
  const listeners: Server[] = [];
  const ports: Record<string, number> = {};
  const messaging = createMessagingModule({
    lookup: () => "127.0.0.1",
    listening(name, listener) {
      listeners.push(listener);
      ports[name] = (listener.address() as AddressInfo).port;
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
  running = { server, listeners, ports };
  return running;
}

async function stop(): Promise<void> {
  const current = running;
  if (!current) return;
  running = undefined;
  try {
    for (const listener of current.listeners) {
      listener.closeAllConnections();
      await listener[Symbol.asyncDispose]();
    }
  } finally {
    current.server.close();
  }
}

function cli(input: unknown, options: { fetch?: typeof fetch } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const sent: {
    url: string;
    redirect: RequestInit["redirect"];
    headerNames: string[];
    host: string | undefined;
  }[] = [];
  const fetcher = options.fetch ?? globalThis.fetch;
  let tokenReads = 0;
  const deps: CliDeps = {
    fetch: (async (input: URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string> | undefined;
      sent.push({
        url: input.toString(),
        redirect: init?.redirect,
        headerNames: Object.keys(headers ?? {}).sort(),
        host: headers?.host,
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
    readToken: () => {
      tokenReads++;
      return TEST_TOKEN;
    },
    readStdin: async () => (typeof input === "string" ? input : (JSON.stringify(input) ?? "")),
    resolvePath: (path) => path,
    newKey: () => {
      throw new Error("desktop idempotency key used");
    },
    now: () => 0,
    system: {} as CliDeps["system"],
  };
  return { deps, out, err, sent, tokenReads: () => tokenReads };
}

function makeCredential() {
  const folder = join(scratch, "credentials");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  const file = join(folder, "assistant.token");
  const bearer = "x".repeat(43);
  writeFileSync(file, bearer, { mode: 0o600 });
  chmodSync(file, 0o600);
  return { folder, file, bearer };
}

function argsFor(command: string, port: number, credentialFile: string, retryKey?: string) {
  return [
    "messaging",
    command,
    "--credential-file",
    credentialFile,
    "--port",
    String(port),
    ...(retryKey === undefined ? [] : ["--retry-key", retryKey]),
  ];
}

async function enroll(server: TestServer, home: string) {
  const path = join(home, "app");
  mkdirSync(path);
  const projectResponse = await server.request("POST", "/api/projects", { path });
  expect(projectResponse.status).toBe(201);
  const { project } = (await projectResponse.json()) as { project: Project };
  const enrolled = await server.request(
    "POST",
    root,
    { label: "Helper", projectIds: [project.id] },
    { "idempotency-key": "enroll" },
  );
  expect(enrolled.status).toBe(201);
  const assistant = parse(MessagingAssistant, await enrolled.json(), "assistant");
  const bearer = readFileSync(assistant.credentialFile, "utf8");
  return { project, assistant, bearer };
}

async function rest(port: number, path: string, body: unknown, bearer: string, retryKey?: string) {
  return new Promise<{ status: number; data: unknown }>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        agent: false,
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${bearer}`,
          ...(retryKey === undefined ? {} : { "idempotency-key": retryKey }),
        },
      },
      (res) => {
        json(res).then((data) => resolve({ status: res.statusCode ?? 0, data }), reject);
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

it("keeps replay stable across restart and polls current replies without desktop credentials", async () => {
  const home = join(scratch, "home");
  mkdirSync(home);
  const firstServer = await start(home);
  const { project, assistant, bearer } = await enroll(firstServer.server, home);
  const grant = assistant.grants[0];
  if (!grant) throw new Error("Missing project grant");
  const change = cli({ projectId: project.id, kind: "model_change", server: "unlisted" });
  expect(
    await run(
      argsFor("submit", Number(firstServer.ports.loopback), assistant.credentialFile, "change"),
      change.deps,
    ),
  ).toBe(0);
  expect(JSON.parse(change.out[0] ?? "")).toEqual({
    requestId: expect.any(String),
    status: "informational",
    reason: null,
  });
  const question = { projectId: project.id, kind: "question" as const, text: "When?" };
  const submitted = cli(question);
  expect(
    await run(
      argsFor("submit", Number(firstServer.ports.loopback), assistant.credentialFile, "ask-1"),
      submitted.deps,
    ),
  ).toBe(0);
  expect(submitted.err).toEqual([]);
  expect(submitted.out).toHaveLength(1);
  const receipt = parse(MessagingReceipt, JSON.parse(submitted.out[0] ?? ""), "receipt");
  expect(receipt.status).toBe("accepted");
  expect(submitted.tokenReads()).toBe(0);
  expect(submitted.sent[0]?.url).toBe(`http://127.0.0.1:${firstServer.ports.loopback}/submit`);
  expect(submitted.sent[0]?.redirect).toBe("manual");
  expect(submitted.sent[0]?.headerNames).toEqual([
    "authorization",
    "content-type",
    "host",
    "idempotency-key",
  ]);

  await stop();
  const restarted = await start(home, 1000);
  const reply = await restarted.server.request(
    "POST",
    `${root}/${assistant.id}/projects/${project.id}/replies`,
    { grantId: grant.id, requestId: receipt.requestId, text: "At noon" },
    { "idempotency-key": "reply-1" },
  );
  expect(reply.status).toBe(201);

  const replayed = await rest(
    Number(restarted.ports.tailscale),
    "/submit",
    question,
    bearer,
    "ask-1",
  );
  expect(replayed.status).toBe(200);
  const current = parse(MessagingReceipt, replayed.data, "receipt");
  expect(current).toEqual({ requestId: receipt.requestId, status: "answered", reason: null });

  const status = cli({ projectId: project.id, requestId: receipt.requestId });
  expect(
    await run(
      argsFor("status", Number(restarted.ports.loopback), assistant.credentialFile),
      status.deps,
    ),
  ).toBe(0);
  expect(parse(MessagingReceipt, JSON.parse(status.out[0] ?? ""), "receipt")).toEqual(current);
  expect(status.tokenReads()).toBe(0);

  const replies = cli({ projectId: project.id, requestId: receipt.requestId });
  expect(
    await run(
      argsFor("replies", Number(restarted.ports.loopback), assistant.credentialFile),
      replies.deps,
    ),
  ).toBe(0);
  const page = parse(MessagingReplyPage, JSON.parse(replies.out[0] ?? ""), "replies");
  expect(page.replies).toMatchObject([{ author: "user", text: "At noon" }]);
  expect(replies.tokenReads()).toBe(0);
  expect(replies.err).toEqual([]);
});

it("fails closed for missing, insecure, non-regular, and malformed credentials", async () => {
  const { folder, file } = makeCredential();
  const attempt = async (path: string) => {
    const result = cli(statusInput, { fetch: noNetwork });
    expect(await run(argsFor("status", 7431, path), result.deps)).toBe(1);
    expect(result.sent).toEqual([]);
    expect(result.tokenReads()).toBe(0);
    expect(result.out).toEqual([]);
    expect(result.err.join("\n")).toContain("credential");
  };

  await attempt(join(folder, "missing"));
  chmodSync(file, 0o644);
  await attempt(file);
  chmodSync(file, 0o600);
  chmodSync(folder, 0o755);
  await attempt(file);
  chmodSync(folder, 0o700);
  const link = join(folder, "link");
  symlinkSync(file, link);
  await attempt(link);
  writeFileSync(file, "not-an-issued-credential", { mode: 0o600 });
  chmodSync(file, 0o600);
  await attempt(file);
});

it("does not follow redirects or disclose input and server bodies", async () => {
  const { file } = makeCredential();
  const input = { projectId: "project", requestId: "private-request" };
  let redirectCalls = 0;
  const redirected = cli(input, {
    fetch: async () => {
      redirectCalls++;
      return new Response("private redirect body", {
        status: 302,
        headers: { location: "http://127.0.0.1:1/private" },
      });
    },
  });
  expect(await run(argsFor("status", 7431, file), redirected.deps)).toBe(1);
  expect(redirectCalls).toBe(1);
  expect(redirected.sent[0]?.redirect).toBe("manual");
  expect(redirected.out).toEqual([]);
  expect(redirected.err.join("\n")).toContain("redirected");
  expect(redirected.err.join("\n")).not.toContain("private");

  const failed = cli(input, {
    fetch: async () =>
      Response.json(
        { error: { code: "private", message: "private server body" } },
        { status: 400 },
      ),
  });
  expect(await run(argsFor("status", 7431, file), failed.deps)).toBe(1);
  expect(failed.out).toEqual([]);
  expect(failed.err.join("\n")).not.toContain("private");
  expect(failed.err.join("\n")).not.toContain("Bearer");
});

it("keeps the explicit Host header on port 80", async () => {
  const { file } = makeCredential();
  const result = cli(statusInput, {
    fetch: async () => Response.json({ requestId: "request", status: "answered", reason: null }),
  });
  expect(await run(argsFor("status", 80, file), result.deps)).toBe(0);
  expect(result.sent[0]?.host).toBe("127.0.0.1:80");
});

it("keeps the default port and rejects invalid local input before fetching", async () => {
  const { file } = makeCredential();
  const defaultPort = cli(statusInput, {
    fetch: async () => Response.json({ requestId: "request", status: "answered", reason: null }),
  });
  expect(await run(["messaging", "status", "--credential-file", file], defaultPort.deps)).toBe(0);
  expect(defaultPort.sent[0]?.url).toBe("http://127.0.0.1:7431/status");
  expect(defaultPort.tokenReads()).toBe(0);

  const missingKey = cli(
    { projectId: "project", kind: "notice", text: "Ready" },
    { fetch: noNetwork },
  );
  expect(await run(["messaging", "submit", "--credential-file", file], missingKey.deps)).toBe(2);
  expect(missingKey.sent).toEqual([]);

  const badPort = cli(statusInput, { fetch: noNetwork });
  expect(
    await run(["messaging", "status", "--credential-file", file, "--port", "0"], badPort.deps),
  ).toBe(2);
  expect(badPort.sent).toEqual([]);

  const badJson = cli('{"projectId":"project"', { fetch: noNetwork });
  expect(await run(argsFor("status", 7431, file), badJson.deps)).toBe(2);
  expect(badJson.sent).toEqual([]);
  expect(badJson.err.join("\n")).not.toContain("project");
});
