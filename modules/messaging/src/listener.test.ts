import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type RequestOptions, request, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json, text } from "node:stream/consumers";
import { AgentsKey, createAgentsModule } from "@pi-spore/mod-agents/server";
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
  const evidence: string[] = [];
  let sent = Promise.withResolvers<void>();
  const nextTurn = async () => {
    await sent.promise;
    sent = Promise.withResolvers<void>();
  };
  const server = await createTestServer(
    [
      projectsModule,
      vcsFolderModule,
      workspacesModule,
      memoryModule,
      createAgentsModule({ maxLive: 0 }),
      attentionModule,
      messaging,
      {
        id: "answer-probe",
        core: false,
        requires: ["agents"],
        setup(host) {
          host.use(AgentsKey).answerProjectQuestion = (_, dispatch) =>
            dispatch(async (input) => {
              evidence.push(input);
              sent.resolve();
              return JSON.stringify({ status: "needs_user" });
            });
        },
      },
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
  const register = async (name: string) => {
    const path = join(home, name);
    mkdirSync(path);
    const response = await server.request("POST", "/api/projects", { path });
    return ((await response.json()) as { project: Project }).project.id;
  };
  return { server, ports, configure, register, evidence, nextTurn };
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
  const disabled = await post(Number(ports.loopback), "/status", {});
  expect(disabled.status).toBe(503);
});

it("shares local threads only within a registered project and keeps them out of setup", async () => {
  const { server, ports, register, configure } = await start(both);
  const port = Number(ports.loopback);
  const notice = { kind: "notice", text: "Ready" };
  const submit = (projectId: string, extra = {}) =>
    post(port, "/submit", { projectId, ...notice, ...extra }, key("send"));
  const threads = async () => (await server.request("GET", "/api/messaging/local-threads")).json();
  expect((await submit("missing")).status).toBe(404);
  const projectId = await register("first");
  for (const from of ["   ", "x".repeat(101), null])
    expect((await submit(projectId, { from })).status).toBe(400);
  expect((await submit(projectId, { assistantId: "local" })).status).toBe(400);
  expect(await threads()).toEqual([]);
  const first = await submit(projectId, { from: "Beacon" });
  const { requestId } = parse(MessagingReceipt, first.data, "notice");
  expect(await submit(projectId, { from: "Kite" })).toEqual(first);
  expect((await submit(projectId, { text: "Changed" })).status).toBe(422);
  const other = await register("second");
  const second = await submit(other);
  expect(parse(MessagingReceipt, second.data, "second notice").requestId).not.toBe(requestId);
  for (const path of ["/status", "/replies"]) {
    expect((await post(port, path, { projectId: other, requestId })).status).toBe(404);
    expect((await post(port, path, { projectId, requestId, from: "Beacon" })).status).toBe(400);
  }
  expect(await (await server.request("GET", root)).json()).toEqual({ assistants: [] });
  expect(
    (await server.request("PUT", `${root}/local/grants`, { projectIds: [] }, key("edit"))).status,
  ).toBe(404);
  expect((await server.request("DELETE", `${root}/local`, undefined, key("delete"))).status).toBe(
    404,
  );
  configure({});
  expect((await submit(projectId)).status).toBe(503);
  expect(await threads()).toHaveLength(2);
});

it("isolates local and remote questions, evidence, retries and replies even with known ids", async () => {
  const { server, ports, register, evidence, nextTurn } = await start(both);
  const projectId = await register("app");
  const enrolled = await server.request(
    "POST",
    root,
    { label: "Helper", projectIds: [projectId] },
    key("setup"),
  );
  const assistant = parse(MessagingAssistant, await enrolled.json(), "assistant");
  const auth = { authorization: `Bearer ${readFileSync(assistant.credentialFile, "utf8")}` };
  const question = { projectId, kind: "question", text: "When?" };
  const local = Number(ports.loopback);
  const remote = Number(ports.tailscale);
  const submit = (port: number, headers = {}, extra = {}) =>
    post(port, "/submit", { ...question, ...extra }, { ...headers, ...key("ask") });
  expect((await submit(local, auth)).status).toBe(400);
  expect((await submit(remote)).status).toBe(401);
  expect((await submit(remote, { authorization: "Bearer invalid" })).status).toBe(404);
  for (const extra of [{ from: "Local" }, { assistantId: "local" }, { transport: "loopback" }])
    expect((await submit(remote, auth, extra)).status).toBe(400);
  for (const [port, headers, text] of [
    [remote, auth, "Remote only"],
    [local, {}, "Local only"],
  ] as const) {
    const body = { projectId, kind: "notice", text };
    expect((await post(port, "/submit", body, { ...headers, ...key("notice") })).status).toBe(200);
  }
  const first = await submit(local, {}, { from: "Unverified" });
  const localId = parse(MessagingReceipt, first.data, "local").requestId;
  await nextTurn();
  const second = await submit(remote, auth);
  const requestId = parse(MessagingReceipt, second.data, "remote").requestId;
  expect(requestId).not.toBe(localId);
  await nextTurn();
  const target = { projectId, requestId };
  const localTarget = { projectId, requestId: localId };
  const thread = `${root}/${assistant.id}/projects/${projectId}`;
  const reply = (id: string, text: string) =>
    server.request(
      "POST",
      `${thread}/replies`,
      { grantId: assistant.grants[0]?.id, requestId: id, text },
      key(text.replaceAll(" ", "-")),
    );
  expect((await reply(localId, "Wrong thread")).status).toBe(404);
  for (const text of ["Today", "At noon"]) expect((await reply(requestId, text)).status).toBe(201);
  for (const path of ["/status", "/replies"]) {
    expect((await post(remote, path, localTarget, auth)).status).toBe(404);
    expect((await post(local, path, target)).status).toBe(404);
  }
  const answered = { status: 200, data: { requestId, status: "answered", reason: null } };
  expect(await submit(remote, auth)).toEqual(answered);
  expect(await post(remote, "/status", target, auth)).toEqual(answered);
  expect(await post(remote, "/replies", target, auth)).toMatchObject({
    status: 200,
    data: { replies: [{ text: "Today" }, { text: "At noon" }] },
  });
  await server.request("DELETE", `${root}/${assistant.id}`, undefined, key("revoke"));
  expect((await submit(remote, auth)).status).toBe(404);
  expect((await post(remote, "/replies", target, auth)).status).toBe(404);
  expect(await submit(local, {}, { from: "Changed" })).toMatchObject({
    status: 200,
    data: { requestId: localId, status: "delivered" },
  });
  expect(evidence.map((input) => JSON.parse(input).previous)).toEqual([
    [{ message: "Local only", reply: null }],
    [{ message: "Remote only", reply: null }],
  ]);
  expect(evidence.join("")).not.toContain("Unverified");
});

it("rejects desktop access, ambiguous headers, wrong peers and unsafe bodies without reflecting input", async () => {
  const { server, ports } = await start(both);
  const port = Number(ports.tailscale);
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
  const attempt = (port: number) => post(port, "/status", {}, { authorization: "" });
  const loopback = Number(ports.loopback);
  for (let i = 0; i < 120; i++) expect((await attempt(loopback)).status).toBe(400);
  expect((await attempt(loopback)).status).toBe(429);
  expect((await attempt(Number(ports.tailscale))).status).toBe(401);
  server.advance(60_000);
  expect((await attempt(loopback)).status).toBe(400);
});
