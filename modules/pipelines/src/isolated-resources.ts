import { closeSync, constants, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { containsCredentialPattern, type PipelineStage } from "@pi-spore/shared";
import { parse as toml } from "smol-toml";
import Type from "typebox";
import { Check } from "typebox/value";

const endpoint = "https://mcp.context7.com/mcp";
const exact = { additionalProperties: false };
const remote = Type.Literal(endpoint);
const codex = Type.Object(
  { mcp_servers: Type.Object({ context7: Type.Object({ url: remote }, exact) }, exact) },
  exact,
);
const agy = Type.Object(
  { mcpServers: Type.Object({ context7: Type.Object({ serverUrl: remote }, exact) }, exact) },
  exact,
);
const unavailable = () =>
  new Error(
    "Context7 requires the dedicated runtime's single HTTPS Context7 entry and a public, pinned query. No headers, secrets or custom servers.",
  );

function resource(path: string) {
  const stat = lstatSync(path);
  if (realpathSync(path) !== path || !stat.isFile() || stat.nlink !== 1 || stat.size > 65536)
    throw unavailable();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}
export function isolatedResources(root: string, stage: PipelineStage) {
  const dir = join(
    root,
    stage.runtime === "codex" ? "codex-stage" : "antigravity-review",
    "isolated",
  );
  let skill: string;
  try {
    skill = resource(join(dir, "skills/project-wiki/SKILL.md"));
    if (
      skill !==
      readFileSync(new URL("../../../pi-skills/project-wiki/SKILL.md", import.meta.url), "utf8")
    )
      throw unavailable();
  } catch {
    throw new Error(
      `Install the canonical project-wiki SKILL.md in ${stage.runtime} isolated/skills/project-wiki before starting`,
    );
  }
  if (stage.context7) {
    try {
      const valid =
        stage.runtime === "codex"
          ? Check(codex, toml(resource(join(dir, "config.toml"))))
          : Check(agy, JSON.parse(resource(join(dir, "mcp_config.json"))));
      if (!valid || containsCredentialPattern(JSON.stringify(stage.context7))) throw unavailable();
    } catch {
      throw unavailable();
    }
  }
  return skill;
}

// Only the literal user-provisioned query goes on the wire. Never forward model input or project data.
export async function contextDocs(
  query: NonNullable<PipelineStage["context7"]>,
  parent: AbortSignal,
) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(30000)]);
  const request = async (id: number | undefined, method: string, params: unknown) => {
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    if (!response.ok || response.headers.has("mcp-session-id")) throw unavailable();
    if (id === undefined) {
      await response.body?.cancel();
      return;
    }
    const reader = response.body?.getReader();
    if (!reader) throw unavailable();
    const data = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 262144) throw unavailable();
        data.push(value);
      }
    } finally {
      await reader.cancel();
    }
    const text = Buffer.concat(data).toString("utf8");
    const reply: unknown = JSON.parse(
      response.headers.get("content-type")?.startsWith("text/event-stream")
        ? text
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5))
            .join("")
        : text,
    );
    if (
      !Check(
        Type.Object(
          { jsonrpc: Type.Literal("2.0"), id: Type.Literal(id), result: Type.Unknown() },
          exact,
        ),
        reply,
      )
    )
      throw unavailable();
    return reply.result;
  };
  try {
    const init = await request(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "spore", version: "1" },
    });
    if (
      !Check(
        Type.Object({
          protocolVersion: Type.Literal("2025-06-18"),
          capabilities: Type.Object({ tools: Type.Object({}) }),
        }),
        init,
      )
    )
      throw unavailable();
    await request(undefined, "notifications/initialized", {});
    const answer = await request(2, "tools/call", { name: "query-docs", arguments: query });
    if (
      !Check(
        Type.Object({
          isError: Type.Optional(Type.Literal(false)),
          content: Type.Array(Type.Object({ type: Type.Literal("text"), text: Type.String() }), {
            minItems: 1,
          }),
        }),
        answer,
      )
    )
      throw unavailable();
    const docs = answer.content.map((item) => item.text).join("\n");
    if (!docs.trim() || containsCredentialPattern(docs)) throw unavailable();
    return docs;
  } catch {
    throw new Error(
      "Required Context7 query-docs failed. Check public access and stateless MCP 2025-06-18 support.",
    );
  }
}
