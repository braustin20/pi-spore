import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { containsCredentialPattern, type PipelineStage } from "@pi-spore/shared";
import Type from "typebox";
import { Check } from "typebox/value";

const endpoint = "https://mcp.context7.com/mcp";
const text = Type.Array(Type.Object({ type: Type.Literal("text"), text: Type.String() }), {
  minItems: 1,
});

export async function context7Docs(
  query: NonNullable<PipelineStage["context7"]>,
  attempt: AbortSignal,
) {
  const signal = AbortSignal.any([attempt, AbortSignal.timeout(15000)]);
  const client = new Client({ name: "spore", version: "1" });
  const denied = new Error("Context7 did not return public documentation for this stage");
  let remaining = 512 * 1024;
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    async fetch(url, init) {
      signal.throwIfAborted();
      if (String(url) !== endpoint) throw denied;
      // No persistent server event stream or discovery requests.
      if (init?.method === "GET") return new Response(null, { status: 405 });
      if (init?.method !== "POST") throw denied;
      const response = await fetch(endpoint, {
        ...init,
        redirect: "error",
        credentials: "omit",
        signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw denied;
      }
      const bounded = response.body?.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            remaining -= chunk.byteLength;
            if (remaining < 0) throw denied;
            controller.enqueue(chunk);
          },
        }),
      );
      return new Response(bounded, { status: response.status, headers: response.headers });
    },
  });
  try {
    await client.connect(transport, { signal });
    signal.throwIfAborted();
    const result = await client.callTool(
      { name: "query-docs", arguments: { libraryId: query.libraryId, query: query.query } },
      { signal },
    );
    if (result.isError || !Check(text, result.content)) throw denied;
    const docs = result.content.map((block) => block.text).join("\n");
    if (!docs.trim() || containsCredentialPattern(docs)) throw denied;
    return docs;
  } catch {
    throw denied;
  } finally {
    await client.close();
  }
}
