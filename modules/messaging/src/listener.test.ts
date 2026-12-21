import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type RequestOptions, request, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json, text } from "node:stream/consumers";
import { createAgentsModule } from "@pi-spore/mod-agents/server";
import { attentionModule } from "@pi-spore/mod-attention/server";
import { memoryModule } from "@pi-spore/mod-memory/server";
import { projectsModule } from "@pi-spore/mod-projects/server";
import { vcsFolderModule } from "@pi-spore/mod-vcs-folder/server";
import { workspacesModule } from "@pi-spore/mod-workspaces/server";
import { createTestServer, TEST_TOKEN } from "@pi-spore/server-core/testing";
import { MessagingAssistant, MessagingReceipt, type Project, parse } from "@pi-spore/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { createMessagingModule } from "./server.js";

const root = "/api/messaging/assistants";
const both = { loopback: { enabled: true }, tailscale: { enabled: true } };
const key = (value: string) => ({ "idempotency-key": value });

async function start(settings: object, lookup: () => "127.0.0.1" | undefined = () => "127.0.0.1") {
  const home = mkdtempSync(join(tmpdir(), "messaging-"));
  const configure = (messaging: object) =>
    writeFileSync(join(home, "settings.json"), JSON.stringify({ messaging }));
  configure(settings);
  const ports: Record<string, number> = {};
  const listeners: Server[] = [];
  const messaging = createMessagingModule({
    lookup,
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
    { home },
  );
  onTestFinished(async () => {
    for (const listener of listeners) {
      listener.closeAllConnections();
      await listener[Symbol.asyncDispose]();
      expect(listener.listening).toBe(false);
    }
    server.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { server, ports, configure };
}

function post(
  port: number,
  path: string,
  body: unknown,
  headers = {},
  options: RequestOptions = {},
) {
  return new Promise<{ status: number; data: unknown }>((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        agent: false,
        method: "POST",
        ...options,
        headers: { "content-type": "application/json", ...headers },
      },
      (res) => {
        json(res).then((data) => resolve({ status: res.statusCode ?? 0, data }), reject);
      },
    );
    req.on("error", reject);
    req.end(typeof body === "string" ? body : JSON.stringify(body));
  });
}

it("binds nothing by default and keeps loopback independent of a missing Tailscale address", async () => {
  const lookup = vi.fn(() => undefined);
  expect((await start({}, lookup)).ports).toEqual({});
  expect(lookup).not.toHaveBeenCalled();
  const { ports, configure } = await start(both, lookup);
  expect(lookup).toHaveBeenCalledOnce();
  expect(Object.keys(ports)).toEqual(["loopback"]);
  configure({});
  const disabled = await post(
    Number(ports.loopback),
    "/status",
    {},
    { authorization: "Bearer fake" },
  );
  expect(disabled.status).toBe(503);
});

it("shares one question, follow-ups and immediate revocation across both listeners", async () => {
  const { server, ports } = await start(both);
  const path = join(server.paths.root, "app");
  mkdirSync(path);
  const project = await server.request("POST", "/api/projects", { path });
  const projectId = ((await project.json()) as { project: Project }).project.id;
  const enrolled = await server.request(
    "POST",
    root,
    { label: "Helper", projectIds: [projectId] },
    key("setup"),
  );
  const assistant = parse(MessagingAssistant, await enrolled.json(), "assistant");
  const auth = { authorization: `Bearer ${readFileSync(assistant.credentialFile, "utf8")}` };
  const question = { projectId, kind: "question", text: "When?" };
  const submit = (port: number) => post(port, "/submit", question, { ...auth, ...key("ask") });
  expect(Object.keys(ports)).toEqual(["loopback", "tailscale"]);
  const first = await submit(Number(ports.loopback));
  const receipt = parse(MessagingReceipt, first.data, "receipt");
  expect(receipt.status).toBe("accepted");
  const { requestId } = receipt;
  const target = { projectId, requestId };
  const thread = `${root}/${assistant.id}/projects/${projectId}`;
  for (const [i, text] of ["Today", "At noon"].entries()) {
    const body = { grantId: assistant.grants[0]?.id, requestId, text };
    const reply = await server.request("POST", `${thread}/replies`, body, key(`reply-${i}`));
    expect(reply.status).toBe(201);
  }
  for (const port of Object.values(ports)) {
    const answered = { status: 200, data: { requestId, status: "answered", reason: null } };
    expect(await submit(port)).toEqual(answered);
    expect(await post(port, "/status", target, auth)).toEqual(answered);
    expect(await post(port, "/replies", target, auth)).toMatchObject({
      status: 200,
      data: { replies: [{ text: "Today" }, { text: "At noon" }] },
    });
  }
  await server.request("DELETE", `${root}/${assistant.id}`, undefined, key("revoke"));
  for (const port of Object.values(ports)) {
    expect((await submit(port)).status).toBe(404);
    expect((await post(port, "/replies", target, auth)).status).toBe(404);
  }
});

it("rejects desktop access, ambiguous headers, wrong peers and unsafe bodies without reflecting input", async () => {
  const { server, ports } = await start({ loopback: both.loopback });
  const port = Number(ports.loopback);
  const authorization = `Bearer ${TEST_TOKEN}`;
  const input = { projectId: "project", requestId: "private" };
  const call = (headers = {}, body: unknown = input, options?: RequestOptions) =>
    post(port, "/status", body, { authorization, ...headers }, options);
  const denied = (status: number, code: string) => ({ status, data: { error: { code } } });
  for (const path of [root, "/api/ws", "/status?token=private"]) {
    expect(await post(port, path, input, { authorization })).toEqual(denied(404, "not_found"));
  }
  const agent = server.agentTokens.issue({ agentId: "a", workspaceId: "w" });
  for (const token of [TEST_TOKEN, agent, "wrong"]) {
    expect(await call({ authorization: `Bearer ${token}` })).toEqual(
      denied(404, "message_not_found"),
    );
  }
  expect(await call({ authorization: "", "x-pi-spore-token": TEST_TOKEN })).toEqual(
    denied(401, "unauthorized"),
  );
  expect(await call({ authorization: [authorization, authorization] })).toEqual(
    denied(400, "ambiguous_headers"),
  );
  expect(await call({ host: "localhost" })).toEqual(denied(403, "bad_host"));
  expect(await call({ origin: "" })).toEqual(denied(403, "bad_origin"));
  expect(
    await call({ "x-forwarded-for": "127.0.0.1" }, input, { localAddress: "127.0.0.2" }),
  ).toEqual(denied(403, "bad_peer"));
  expect(await call({}, "", { method: "GET" })).toEqual(denied(405, "bad_method"));
  expect(await call({ "content-type": "application/jsonp" })).toEqual(
    denied(415, "bad_content_type"),
  );
  expect(await call({}, "{private")).toEqual(denied(400, "bad_request"));
  expect(await call({}, { ...input, assistantId: "private" })).toEqual(denied(400, "bad_request"));
  expect(await call({}, "x".repeat(65_537))).toEqual(denied(413, "body_too_large"));
  expect(await post(port, "/submit", input, { authorization })).toEqual(denied(400, "missing_key"));
});

it("closes an oversized chunked upload after sending 413 without waiting for the last chunk", async () => {
  const { ports } = await start({ loopback: both.loopback });
  const socket = connect(Number(ports.loopback), "127.0.0.1");
  const chunk = "x".repeat(65_537);
  socket.write(
    [
      "POST /status HTTP/1.1",
      `Host: 127.0.0.1:${ports.loopback}`,
      "Authorization: Bearer fake",
      "Content-Type: application/json",
      "Transfer-Encoding: chunked",
      "",
      chunk.length.toString(16),
      chunk,
      "",
    ].join("\r\n"),
  );
  const response = await text(socket);
  expect(response).toMatch(/^HTTP\/1\.1 413 /);
  expect(response).toContain("body_too_large");
});

it("limits unauthenticated traffic independently on each port", async () => {
  const { ports, server } = await start(both);
  const attempt = (port: number) => post(port, "/status", {});
  const loopback = Number(ports.loopback);
  for (let i = 0; i < 120; i++) expect((await attempt(loopback)).status).toBe(401);
  expect((await attempt(loopback)).status).toBe(429);
  expect((await attempt(Number(ports.tailscale))).status).toBe(401);
  server.advance(60_000);
  expect((await attempt(loopback)).status).toBe(401);
});
