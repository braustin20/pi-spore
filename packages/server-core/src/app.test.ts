import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError, bridgeCaller, type ServerModule } from "@pi-spore/module-api";
import { HealthResponse, parse, ValidationError } from "@pi-spore/shared";
import { afterEach, describe, expect, it } from "vitest";
import { AgentTokenStore } from "./agent-tokens.js";
import { CORE_MIGRATIONS, createApp } from "./app.js";
import { createJobService, realTimer } from "./jobs.js";
import { SqliteStore } from "./store.js";
import { createTestServer, silentLog, TEST_TOKEN, type TestServer } from "./testing.js";

const NO_REMOTE = { allowedHosts: [], allowedLogins: [] };
const LOOPBACK_PEER = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };

let server: TestServer | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});

/** A module whose routes count calls, so tests can see whether a handler ran again. */
function counterModule() {
  let calls = 0;
  const module: ServerModule = {
    id: "counter",
    requires: [],
    core: false,
    setup(host) {
      host.routes.get("/value", (c) => c.json({ calls }));
      host.routes.post("/bump", async (c) => {
        calls++;
        return c.json({ calls, body: await c.req.json() }, 201);
      });
      host.routes.post("/fail", () => {
        calls++;
        throw new Error("boom");
      });
      host.routes.get("/missing", () => {
        throw new ApiError(404, "no_such_thing", "There is no such thing");
      });
      host.routes.get("/invalid", () => {
        throw new ValidationError("Invalid request body: /name: required");
      });
    },
  };
  return { module, calls: () => calls };
}

describe("GET /api/health", () => {
  it("reports status, version, uptime, and modules without a token", async () => {
    const store = new SqliteStore(":memory:");
    store.migrate("core", CORE_MIGRATIONS);
    const app = createApp({
      version: "1.2.3",
      modules: [],
      startedAt: 1_000,
      now: () => 4_500,
      token: TEST_TOKEN,
      agentTokens: new AgentTokenStore(),
      store,
      jobs: createJobService({
        store,
        log: silentLog,
        now: () => 0,
        newId: () => "id",
        timer: realTimer,
      }),
      log: silentLog,
      remoteAccess: NO_REMOTE,
    });

    const response = await app.request(
      "/api/health",
      { headers: { host: "127.0.0.1:7420" } },
      LOOPBACK_PEER,
    );

    expect(response.status).toBe(200);
    expect(parse(HealthResponse, await response.json(), "health")).toEqual({
      status: "ok",
      version: "1.2.3",
      uptimeMs: 3_500,
      modules: [],
    });
    store.close();
  });
});

describe("request guards", () => {
  it("rejects a non-loopback Host header, even with the token", async () => {
    server = await createTestServer([]);
    const response = await server.request("GET", "/api/health", undefined, {
      host: "evil.example:7420",
    });
    expect(response.status).toBe(403);
  });

  it.each(["localhost:7420", "127.0.0.1", "[::1]:7420"])(
    "accepts the loopback host %s",
    async (host) => {
      server = await createTestServer([]);
      expect((await server.request("GET", "/api/health", undefined, { host })).status).toBe(200);
    },
  );

  it("rejects a non-loopback peer, even with a loopback Host, a listed login, and the token", async () => {
    server = await createTestServer([], { home: remoteHome() });
    const response = await server.request(
      "GET",
      "/api/health",
      undefined,
      { "tailscale-user-login": "me@example.com" },
      "100.64.0.5",
    );
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("bad_peer");
  });

  it("rejects API requests without the right token", async () => {
    server = await createTestServer([counterModule().module]);
    const wrong = await server.request(
      "POST",
      "/api/counter/bump",
      {},
      { "x-pi-spore-token": "nope" },
    );
    expect(wrong.status).toBe(401);
  });

  it("accepts the token as a bearer header", async () => {
    server = await createTestServer([counterModule().module]);
    const response = await server.request(
      "POST",
      "/api/counter/bump",
      {},
      { "x-pi-spore-token": "", authorization: `Bearer ${TEST_TOKEN}` },
    );
    expect(response.status).toBe(201);
  });

  it("answers unknown API routes with a JSON 404", async () => {
    server = await createTestServer([]);
    const response = await server.request("GET", "/api/nope");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: { code: "not_found", message: "No route /api/nope" },
    });
  });
});

/** A temp home whose settings.json allows one tailnet host and one login. */
function remoteHome(server: Record<string, string[]> = REMOTE_SETTINGS): string {
  const home = mkdtempSync(join(tmpdir(), "pi-spore-remote-"));
  homes.push(home);
  writeFileSync(join(home, "settings.json"), JSON.stringify({ server }));
  return home;
}
const REMOTE_SETTINGS = { allowedHosts: ["box.tail.ts.net"], allowedLogins: ["me@example.com"] };
const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

async function errorCode(response: Response): Promise<string> {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

describe("remote access through tailscale serve", () => {
  const tailnet = (login?: string) => ({
    host: "box.tail.ts.net",
    ...(login === undefined ? {} : { "tailscale-user-login": login }),
  });

  it("accepts an allowed host with a listed login, and still needs the token", async () => {
    server = await createTestServer([counterModule().module], { home: remoteHome() });
    const login = tailnet("me@example.com");
    expect((await server.request("GET", "/api/health", undefined, login)).status).toBe(200);
    expect((await server.request("POST", "/api/counter/bump", {}, login)).status).toBe(201);
    const noToken = await server.request(
      "POST",
      "/api/counter/bump",
      {},
      { ...login, "x-pi-spore-token": "" },
    );
    expect(noToken.status).toBe(401);
  });

  it("matches the allowed host without its port and in any case", async () => {
    server = await createTestServer([], { home: remoteHome() });
    const response = await server.request("GET", "/api/health", undefined, {
      host: "BOX.tail.ts.net:443",
      "tailscale-user-login": "me@example.com",
    });
    expect(response.status).toBe(200);
  });

  it.each([
    ["another login", "you@example.com"],
    ["no login", undefined],
  ])("refuses an allowed host with %s", async (_name, login) => {
    server = await createTestServer([], { home: remoteHome() });
    const response = await server.request("GET", "/api/health", undefined, tailnet(login));
    expect(response.status).toBe(401);
    const body = await response.text();
    expect(body).toContain("identity_required");
    expect(body).toContain("server.allowedLogins");
    expect(body).not.toContain(TEST_TOKEN);
  });

  it("refuses a host that is not listed", async () => {
    server = await createTestServer([], { home: remoteHome() });
    const response = await server.request("GET", "/api/health", undefined, {
      host: "other.tail.ts.net",
      "tailscale-user-login": "me@example.com",
    });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("bad_host");
  });

  it("stops startup when hosts are allowed but no login is", async () => {
    const home = remoteHome({ allowedHosts: ["box.tail.ts.net"], allowedLogins: [] });
    const failed = createTestServer([], { home });
    await expect(failed).rejects.toThrow("server.allowedHosts");
    await expect(failed).rejects.toThrow("server.allowedLogins");
  });

  it("never serves the page with the token without a listed login", async () => {
    const dist = mkdtempSync(join(tmpdir(), "pi-spore-web-"));
    homes.push(dist);
    writeFileSync(join(dist, "index.html"), "<html><head></head><body></body></html>");
    const store = new SqliteStore(":memory:");
    store.migrate("core", CORE_MIGRATIONS);
    const app = createApp({
      version: "0",
      modules: [],
      startedAt: 0,
      now: () => 0,
      token: TEST_TOKEN,
      agentTokens: new AgentTokenStore(),
      store,
      jobs: createJobService({
        store,
        log: silentLog,
        now: () => 0,
        newId: () => "id",
        timer: realTimer,
      }),
      log: silentLog,
      webDist: dist,
      remoteAccess: REMOTE_SETTINGS,
    });
    const get = (headers: Record<string, string>) => app.request("/", { headers }, LOOPBACK_PEER);

    const refused = await get(tailnet());
    expect(refused.status).toBe(401);
    expect(await refused.text()).not.toContain(TEST_TOKEN);
    const served = await get(tailnet("me@example.com"));
    expect(served.status).toBe(200);
    expect(await served.text()).toContain(TEST_TOKEN);
    store.close();
  });
});

describe("idempotency keys", () => {
  it("rejects oversized memory writes after authentication but before consuming a key", async () => {
    server = await createTestServer([counterModule().module]);
    const headers = { "idempotency-key": "memory-key" };
    const body = { body: "é".repeat(33000) };
    const path = "/api/memory/projects/example";
    const denied = await server.request("POST", path, body, { ...headers, "x-pi-spore-token": "" });
    expect(denied.status).toBe(401);
    expect((await server.request("POST", path, body, headers)).status).toBe(413);
    expect((await server.request("POST", "/api/counter/bump", body, headers)).status).toBe(201);
  });

  it("replays the stored answer for a repeated key without running the handler again", async () => {
    const counter = counterModule();
    server = await createTestServer([counter.module]);
    const headers = { "idempotency-key": "k1" };

    const first = await server.request("POST", "/api/counter/bump", { n: 1 }, headers);
    const second = await server.request("POST", "/api/counter/bump", { n: 1 }, headers);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(await second.json()).toEqual({ calls: 1, body: { n: 1 } });
    expect(counter.calls()).toBe(1);
  });

  it("rejects a reused key with a different body", async () => {
    const counter = counterModule();
    server = await createTestServer([counter.module]);
    await server.request("POST", "/api/counter/bump", { n: 1 }, { "idempotency-key": "k1" });

    const reuse = await server.request(
      "POST",
      "/api/counter/bump",
      { n: 2 },
      { "idempotency-key": "k1" },
    );

    expect(reuse.status).toBe(422);
    expect(counter.calls()).toBe(1);
  });

  it("runs the handler each time without a key", async () => {
    const counter = counterModule();
    server = await createTestServer([counter.module]);
    await server.request("POST", "/api/counter/bump", {});
    await server.request("POST", "/api/counter/bump", {});
    expect(counter.calls()).toBe(2);
  });

  it("does not store server errors, so a retry runs again", async () => {
    const counter = counterModule();
    server = await createTestServer([counter.module]);
    const headers = { "idempotency-key": "k2" };

    expect((await server.request("POST", "/api/counter/fail", {}, headers)).status).toBe(500);
    expect((await server.request("POST", "/api/counter/fail", {}, headers)).status).toBe(500);
    expect(counter.calls()).toBe(2);
  });
});

/** A `bridge` module that echoes its caller and counts calls. */
function bridgeModule() {
  let calls = 0;
  const module: ServerModule = {
    id: "bridge",
    requires: [],
    core: false,
    setup(host) {
      host.routes.post("/echo", async (c) => {
        calls++;
        return c.json({ calls, caller: bridgeCaller(c), body: await c.req.json() });
      });
    },
  };
  return { module, calls: () => calls };
}

describe("agent tokens", () => {
  it("open bridge routes, name the caller, and stop working when revoked", async () => {
    const bridge = bridgeModule();
    server = await createTestServer([bridge.module]);
    const token = server.agentTokens.issue({ agentId: "a1", workspaceId: "w1" });
    const asAgent = { "x-pi-spore-token": "", authorization: `Bearer ${token}` };

    const ok = await server.request("POST", "/api/bridge/echo", {}, asAgent);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ caller: { agentId: "a1", workspaceId: "w1" } });

    server.agentTokens.revoke(token);
    expect((await server.request("POST", "/api/bridge/echo", {}, asAgent)).status).toBe(401);
  });

  it("are refused on other routes, and the user's token is refused on bridge routes", async () => {
    const counter = counterModule();
    server = await createTestServer([counter.module, bridgeModule().module]);
    const token = server.agentTokens.issue({ agentId: "a1", workspaceId: "w1" });

    const asAgent = await server.request(
      "POST",
      "/api/counter/bump",
      {},
      { "x-pi-spore-token": "", authorization: `Bearer ${token}` },
    );
    expect(asAgent.status).toBe(401);
    expect(counter.calls()).toBe(0);

    const asUser = await server.request("POST", "/api/bridge/echo", {});
    expect(asUser.status).toBe(401);
    const asUserBearer = await server.request(
      "POST",
      "/api/bridge/echo",
      {},
      { authorization: `Bearer ${TEST_TOKEN}` },
    );
    expect(asUserBearer.status).toBe(401);
  });

  it("scope receipts to the agent: a replayed tool call gets the first answer, another agent's runs", async () => {
    const bridge = bridgeModule();
    server = await createTestServer([bridge.module]);
    const as = (agentId: string) => ({
      "x-pi-spore-token": "",
      authorization: `Bearer ${server?.agentTokens.issue({ agentId, workspaceId: "w" })}`,
      "idempotency-key": "toolu_1",
    });

    const first = await server.request("POST", "/api/bridge/echo", { n: 1 }, as("a1"));
    // A new process of the same agent has a new token; the receipt still holds.
    const replay = await server.request("POST", "/api/bridge/echo", { n: 1 }, as("a1"));
    expect(await replay.json()).toEqual(await first.json());
    expect(bridge.calls()).toBe(1);

    const other = await server.request("POST", "/api/bridge/echo", { n: 1 }, as("a2"));
    expect(await other.json()).toMatchObject({ calls: 2, caller: { agentId: "a2" } });
  });

  it("allows readApi tokens on non-bridge GET routes only and refuses mutations", async () => {
    const counter = counterModule();
    const prStub: ServerModule = {
      id: "github-pr",
      requires: [],
      core: false,
      setup(host) {
        host.routes.get("/workspaces/:id", (c) => c.json({ ok: true }));
      },
    };
    const agentsStub: ServerModule = {
      id: "agents",
      requires: [],
      core: false,
      setup(host) {
        host.routes.get("/models", (c) => c.json({ ok: true }));
        host.routes.get("/:id", (c) => c.json({ ok: true }));
        host.routes.get("/:id/models", (c) => c.json({ ok: true }));
        host.routes.get("/:id/commands", (c) => c.json({ ok: true }));
        host.routes.get("/:id/children/:runId/transcript", (c) => c.json({ ok: true }));
      },
    };
    server = await createTestServer([counter.module, bridgeModule().module, prStub, agentsStub]);
    const reader = server.agentTokens.issue({ agentId: "p1", workspaceId: "w1", readApi: true });
    const plain = server.agentTokens.issue({ agentId: "a1", workspaceId: "w1" });

    const viaHeader = await server.request("GET", "/api/counter/value", undefined, {
      "x-pi-spore-token": reader,
    });
    expect(viaHeader.status).toBe(200);
    const viaBearer = await server.request("GET", "/api/counter/value", undefined, {
      "x-pi-spore-token": "",
      authorization: `Bearer ${reader}`,
    });
    expect(viaBearer.status).toBe(200);
    expect(
      (
        await server.request("GET", "/api/github-pr/workspaces/w1", undefined, {
          "x-pi-spore-token": reader,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await server.request("GET", "/api/agents/a1", undefined, {
          "x-pi-spore-token": reader,
        })
      ).status,
    ).toBe(200);
    const onBridge = await server.request(
      "POST",
      "/api/bridge/echo",
      {},
      { "x-pi-spore-token": "", authorization: `Bearer ${reader}` },
    );
    expect(onBridge.status).toBe(200);
    expect(await onBridge.json()).toMatchObject({ caller: { agentId: "p1", readApi: true } });

    for (const path of [
      "/api/github-pr/workspaces/w1?refresh=1",
      "/api/agents/models",
      "/api/agents/a1/models",
      "/api/agents/a1/commands",
      "/api/agents/a1/children/r1/transcript",
    ]) {
      expect(
        (await server.request("GET", path, undefined, { "x-pi-spore-token": reader })).status,
      ).toBe(401);
      expect((await server.request("GET", path)).status).toBe(200);
    }

    const mutated = await server.request(
      "POST",
      "/api/counter/bump",
      {},
      { "x-pi-spore-token": reader },
    );
    expect(mutated.status).toBe(401);
    expect(counter.calls()).toBe(0);

    const ordinaryGet = await server.request("GET", "/api/counter/value", undefined, {
      "x-pi-spore-token": plain,
    });
    expect(ordinaryGet.status).toBe(401);

    server.agentTokens.revoke(reader);
    const revoked = await server.request("GET", "/api/counter/value", undefined, {
      "x-pi-spore-token": reader,
    });
    expect(revoked.status).toBe(401);
  });
});

describe("errors", () => {
  it.each([
    ["an ApiError into its status and code", "GET", "/api/counter/missing", 404, "no_such_thing"],
    ["a ValidationError into a 400", "GET", "/api/counter/invalid", 400, "invalid_request"],
    [
      "any other error into a 500 that hides the cause",
      "POST",
      "/api/counter/fail",
      500,
      "internal",
    ],
  ])("turns %s", async (_name, method, path, status, code) => {
    server = await createTestServer([counterModule().module]);
    const response = await server.request(method, path, method === "POST" ? {} : undefined);
    expect(response.status).toBe(status);
    const body = JSON.stringify(await response.json());
    expect(body).toContain(code);
    expect(body).not.toContain("boom");
  });
});

describe("web app", () => {
  it("serves index.html with the token and refuses paths outside the build folder", async () => {
    const dist = mkdtempSync(join(tmpdir(), "pi-spore-web-"));
    mkdirSync(join(dist, "assets"));
    writeFileSync(
      join(dist, "index.html"),
      "<html><head><title>x</title></head><body></body></html>",
    );
    writeFileSync(join(dist, "assets", "app.js"), "console.log(1)");
    writeFileSync(join(dist, "manifest.webmanifest"), "{}");
    const store = new SqliteStore(":memory:");
    store.migrate("core", CORE_MIGRATIONS);
    const app = createApp({
      version: "0",
      modules: [],
      startedAt: 0,
      now: () => 0,
      token: TEST_TOKEN,
      agentTokens: new AgentTokenStore(),
      store,
      jobs: createJobService({
        store,
        log: silentLog,
        now: () => 0,
        newId: () => "id",
        timer: realTimer,
      }),
      log: silentLog,
      webDist: dist,
      remoteAccess: NO_REMOTE,
    });
    const get = (path: string) =>
      app.request(path, { headers: { host: "127.0.0.1:7420" } }, LOOPBACK_PEER);

    const index = await get("/");
    expect(index.headers.get("content-type")).toContain("text/html");
    expect(await index.text()).toContain(`<meta name="pi-spore-token" content="${TEST_TOKEN}" />`);
    expect(await (await get("/assets/app.js")).text()).toBe("console.log(1)");
    expect((await get("/manifest.webmanifest")).headers.get("content-type")).toBe(
      "application/manifest+json",
    );
    expect((await get("/../../etc/passwd")).status).toBe(404);
    expect((await get("/assets/%2e%2e/%2e%2e/etc/passwd")).status).toBe(404);

    store.close();
    rmSync(dist, { recursive: true, force: true });
  });
});
