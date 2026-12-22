import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { ApiError, type ServerHost } from "@pi-spore/module-api";
import {
  LocalMessagingSubmit,
  MessagingReplies,
  MessagingStatus,
  MessagingSubmit,
  parseJsonBody,
  ValidationError,
} from "@pi-spore/shared";
import Type from "typebox";
import { LOOPBACK_SOURCE, type setupConversations } from "./conversations.js";

type ListenerPeer = ReturnType<typeof setupConversations>;

const LOOPBACK = "127.0.0.1";
const MAX_BYTES = 64 * 1024;
type Transport = "loopback" | "tailscale";

/** Tests bind ephemeral loopback ports and own the servers for teardown. */
export interface ListenerTestOptions {
  lookup(): "127.0.0.1" | undefined;
  listening(transport: Transport, server: Server): void;
}

function tailscaleIP(address: string) {
  const [a, b] = address.split(".").map(Number);
  return isIPv4(address) && a === 100 && b !== undefined && b >= 64 && b <= 127;
}

function findTailscale() {
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    if (!/^(tailscale|utun)\d+$/.test(name)) continue;
    const entry = entries?.find((item) => item.family === "IPv4" && tailscaleIP(item.address));
    if (entry) return entry.address;
  }
}

async function readBody(request: IncomingMessage) {
  if (Number(request.headers["content-length"]) > MAX_BYTES) return;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BYTES) return;
    chunks.push(chunk);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new ValidationError("Invalid UTF-8");
  }
}

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

function refuse(response: ServerResponse, status: number, code: string) {
  response.setHeader("connection", "close");
  send(response, status, { error: { code } });
}

function listener(
  host: ServerHost,
  peer: ListenerPeer,
  transport: Transport,
  address: string,
  enabled: () => Promise<boolean>,
) {
  let start = host.now();
  let count = 0;
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const now = host.now();
    if (now - start >= 60_000) {
      start = now;
      count = 0;
    }
    if (++count > 120) return refuse(res, 429, "rate_limited");
    const remote = req.socket.remoteAddress ?? "";
    if (address === LOOPBACK ? remote !== LOOPBACK : !tailscaleIP(remote))
      return refuse(res, 403, "bad_peer");
    if (Object.values(req.headersDistinct).some((values) => values && values.length > 1))
      return refuse(res, 400, "ambiguous_headers");
    if (req.headers.host !== `${address}:${req.socket.localPort}`)
      return refuse(res, 403, "bad_host");
    if (req.headers.origin !== undefined) return refuse(res, 403, "bad_origin");
    const path = req.url;
    if (path !== "/submit" && path !== "/status" && path !== "/replies")
      return refuse(res, 404, "not_found");
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      return refuse(res, 405, "bad_method");
    }
    let source: string | typeof LOOPBACK_SOURCE;
    if (transport === "loopback") {
      if (req.headers.authorization !== undefined)
        return refuse(res, 400, "unexpected_authorization");
      source = LOOPBACK_SOURCE;
    } else {
      const bearer = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/)?.[1];
      if (!bearer) {
        res.setHeader("www-authenticate", "Bearer");
        return refuse(res, 401, "unauthorized");
      }
      source = bearer;
    }
    if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? ""))
      return refuse(res, 415, "bad_content_type");
    const body = await readBody(req);
    if (body === undefined) {
      res.once("finish", () => req.destroy());
      return refuse(res, 413, "body_too_large");
    }
    if (req.rawTrailers.length) return refuse(res, 400, "ambiguous_headers");
    if (!(await enabled())) return refuse(res, 503, "listener_off");
    switch (path) {
      case "/submit": {
        const key = req.headersDistinct["idempotency-key"]?.[0];
        if (!key) return refuse(res, 400, "missing_key");
        const schema = transport === "loopback" ? LocalMessagingSubmit : MessagingSubmit;
        return send(
          res,
          200,
          await peer.submit(source, key, parseJsonBody(schema, body, "message")),
        );
      }
      case "/status":
        return send(
          res,
          200,
          await peer.status(source, parseJsonBody(MessagingStatus, body, "status")),
        );
      case "/replies":
        return send(
          res,
          200,
          await peer.replies(source, parseJsonBody(MessagingReplies, body, "replies")),
        );
    }
  }

  return createServer({ requireHostHeader: false }, (req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (error instanceof ValidationError) return refuse(res, 400, "bad_request");
      if (error instanceof ApiError) {
        if (error.code === "message_not_found") return refuse(res, 404, "message_not_found");
        if (error.code === "idempotency_mismatch") return refuse(res, 422, "idempotency_mismatch");
        if (error.code === "project_unavailable") return refuse(res, 503, "project_unavailable");
      }
      refuse(res, 500, "internal");
    });
  });
}

export function setupListeners(host: ServerHost, peer: ListenerPeer, test?: ListenerTestOptions) {
  function declare(name: Transport, port: number) {
    return {
      name,
      enabled: host.settings.declare({
        key: `messaging.${name}.enabled`,
        schema: Type.Boolean({
          title: `Messaging over ${name}`,
          description:
            name === "loopback"
              ? "Any local client can ask paid questions, read shared replies for every project and refresh trusted model servers. Restart to apply."
              : "Requires a messaging credential and project access. Restart to apply.",
        }),
        default: false,
        scope: "global",
      }),
      port: host.settings.declare({
        key: `messaging.${name}.port`,
        schema: Type.Integer({
          minimum: 1,
          maximum: 65_535,
          title: `Messaging port for ${name}`,
          description: "Use a separate port. Restart to apply.",
        }),
        default: port,
        scope: "global",
      }),
    };
  }
  const loopback = declare("loopback", 7431);
  const tailscale = declare("tailscale", 7432);
  host.onStarted(async () => {
    const settings = await host.settings.resolve();
    const active = [loopback, tailscale].filter((item) => settings.get(item.enabled).value);
    if (
      active.length === 2 &&
      settings.get(loopback.port).value === settings.get(tailscale.port).value
    ) {
      host.log.error("Messaging listeners need distinct loopback and Tailscale ports");
      return;
    }
    for (const { name, enabled, port } of active) {
      const number = settings.get(port).value;
      if (number === Number(new URL(host.url).port || 80)) {
        host.log.error(`Messaging ${name} cannot use the desktop port`);
        continue;
      }
      try {
        const address = name === "loopback" ? LOOPBACK : test ? test.lookup() : findTailscale();
        if (!address || (test && address !== LOOPBACK)) {
          host.log.error(
            "Messaging needs a local Tailscale IPv4 address on a tailscale or utun interface",
          );
          continue;
        }
        const server = listener(
          host,
          peer,
          name,
          address,
          async () => (await host.settings.resolve()).get(enabled).value,
        );
        server.listen(test ? 0 : number, address);
        await once(server, "listening");
        server.unref();
        test?.listening(name, server);
      } catch {
        host.log.error(
          `Could not start messaging ${name} on port ${number}; check the interface and port availability`,
        );
      }
    }
  });
}
