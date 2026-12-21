import { readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import {
  CATALOG_API,
  type CatalogReply,
  catalogModels,
  ModelServerSnapshot,
  type ModelServerState,
  modelServerView,
  TrustedModelServer,
} from "@pi-spore/shared";
import { Check } from "typebox/value";

function snapshot(home: string): ModelServerSnapshot {
  try {
    const raw: unknown = JSON.parse(readFileSync(join(home, "model-servers.json"), "utf8"));
    if (Check(ModelServerSnapshot, raw)) return raw;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { version: 1, generation: 0, servers: [] };
  }
  throw new Error("Cannot read a valid model-servers.json");
}

function current(home: string, config: TrustedModelServer) {
  const entry = snapshot(home).servers.find((s) => s.config.name === config.name);
  if (entry && !isDeepStrictEqual(entry.config, config))
    throw new Error("Model server changed. Relaunch Pi.");
  return entry;
}

// The SDK sees only a placeholder. Even its retries must pass the destination check before reading a key.
export function inferenceFetch(home: string, config: TrustedModelServer): typeof fetch {
  const url = new URL(`${config.endpoint.replace(/\/+$/, "")}/chat/completions`).href;
  return async (input, init) => {
    if (String(input) !== url || init?.method?.toUpperCase() !== "POST")
      throw new Error("Unexpected model server destination");
    if (!current(home, config)) throw new Error("Model server removed");
    const headers = new Headers({
      "content-type": "application/json",
      accept: "text/event-stream",
    });
    if (config.secretRef && config.secretRef !== "none") {
      try {
        const key = readFileSync(
          join(home, "providers", basename(config.secretRef)),
          "utf8",
        ).trim();
        if (!/^[ -~]+$/.test(key)) throw new Error();
        headers.set("authorization", `Bearer ${key}`);
      } catch {
        throw new Error("Cannot read a valid model server key");
      }
    }
    const response = await fetch(url, {
      method: "POST",
      headers,
      ...(init.body && { body: init.body }),
      signal: init.signal ?? null,
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      return new Response("Model server refused the request", { status: response.status });
    }
    return response;
  };
}

function provider(home: string, server: ModelServerState): ProviderConfig {
  const { config } = server;
  const baseUrl = config.endpoint.replace(/\/+$/, "");
  const apiKey = "spore-catalog-placeholder";
  const send = inferenceFetch(home, config);
  return {
    api: CATALOG_API,
    baseUrl,
    apiKey,
    models: catalogModels(modelServerView(server, Date.now())),
    refreshModels: async () => {
      const entry = current(home, config);
      return entry ? catalogModels(modelServerView(entry, Date.now())) : [];
    },
    streamSimple: (model, context, options) =>
      streamSimple({ ...model, api: "openai-completions", baseUrl }, context, {
        ...options,
        apiKey,
        fetch: send,
      }),
  };
}

export default function catalog(pi: ExtensionAPI) {
  const home = process.env.PI_SPORE_HOME;
  if (!home) throw new Error("Missing PI_SPORE_HOME");
  const registered = new Map<string, object>();
  // Registry refresh reloads models.json and composes it over extensions. Recheck ownership in a fresh Pi instead.
  const stamp = () =>
    statSync(join(getAgentDir(), "models.json"), { throwIfNoEntry: false })?.ctimeMs;
  const initial = stamp();

  const seed = (ctx: ExtensionContext, data: ModelServerSnapshot) => {
    const registry = ctx.modelRegistry;
    if (registry.getError() || stamp() !== initial) return "reload";
    for (const [name, own] of registered) {
      if (
        registry.getRegisteredProviderConfig(name) !== own ||
        registry.getRegisteredNativeProvider(name)
      )
        return "conflict";
    }
    for (const server of data.servers) {
      const { name } = server.config;
      if (registered.has(name)) continue;
      if (registry.getProvider(name)) return "conflict";
      pi.registerProvider(name, provider(home, server));
      const own = registry.getRegisteredProviderConfig(name);
      if (!own) return "reload";
      registered.set(name, own);
    }
    return "ok";
  };

  pi.on("session_start", (_event, ctx) => {
    const data = snapshot(home);
    if (!data.servers.length) return;
    const result = seed(ctx, data);
    if (result !== "ok")
      ctx.ui.notify(
        "Model server conflict or invalid Pi settings. Check providers and relaunch Pi.",
        "error",
      );
  });

  const sync = async (
    ctx: ExtensionContext,
    data: ModelServerSnapshot,
  ): Promise<CatalogReply["status"]> => {
    const status = seed(ctx, data);
    if (status !== "ok" || !registered.size) return status;
    const result = await ctx.modelRegistry.refresh({
      providers: [...registered.keys()],
      allowNetwork: false,
      force: true,
    });
    if (
      result.aborted ||
      result.errors.size ||
      ctx.modelRegistry.getError() ||
      stamp() !== initial ||
      snapshot(home).generation !== data.generation
    )
      return "reload";
    return "ok";
  };

  pi.registerCommand(CATALOG_API, {
    description: "Sync desktop model servers",
    async handler(args, ctx) {
      const [request, candidate] = args.split(" ");
      if (!request || !/^r\d+$/.test(request)) return;
      const reply: CatalogReply = { request, generation: 0, status: "reload" };
      try {
        const data = snapshot(home);
        reply.generation = data.generation;
        if (!ctx.isIdle()) reply.status = "busy";
        else if (!candidate) reply.status = await sync(ctx, data);
        else if (Check(TrustedModelServer.properties.name, candidate)) {
          if (ctx.modelRegistry.getProvider(candidate)) reply.status = "conflict";
          else if (!ctx.modelRegistry.getError() && stamp() === initial) reply.status = "ok";
        }
      } catch {
        reply.status = "reload";
      }
      ctx.ui.setWidget(CATALOG_API, [JSON.stringify(reply)]);
    },
  });
}
