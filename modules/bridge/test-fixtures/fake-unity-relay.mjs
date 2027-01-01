import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [file, ...args] = process.argv.slice(2);
const state = JSON.parse(readFileSync(file, "utf8"));
const [editor] = state.instances;
assert.deepEqual(args, [
  "--mcp",
  "--project-path",
  editor.projectPath,
  "--instance-id",
  String(editor.pid),
]);
const tool = "fixture_change_component";
for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id } = JSON.parse(line);
  let result;
  if (method === "initialize") {
    result = {
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "fixture", version: "1" },
    };
  } else if (method === "tools/list") {
    result = { tools: [{ name: tool, inputSchema: { type: "object" } }] };
  } else if (method === "tools/call") {
    assert.equal(params.name, tool);
    assert.deepEqual(params.arguments, { component: { enabled: false } });
    appendFileSync(`${file}.calls`, "called\n");
    if (existsSync(`${file}.replace`)) {
      editor.pid++;
      writeFileSync(file, JSON.stringify(state));
    }
    result = { content: [{ type: "text", text: `${"x".repeat(17000)}complete` }] };
  } else continue;
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
