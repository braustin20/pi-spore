import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync, watch, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [scenario, sync, ...flags] = process.argv.slice(2);
assert.deepEqual(flags, [
  "acp",
  "--sandbox",
  "--process-per-session",
  "--include-default-customizations=false",
  "--disable-telemetry",
]);
assert.deepEqual(readdirSync("."), []);
assert.equal(process.env.PI_SPORE_TOKEN, undefined);
const send = (data, stream = process.stdout) =>
  stream.write(`${JSON.stringify({ jsonrpc: "2.0", ...data })}\n`);
const read = (stream) => {
  const lines = createInterface({ input: stream })[Symbol.asyncIterator]();
  return async () => JSON.parse((await lines.next()).value);
};
const next = read(process.stdin);
const init = await next();
assert.deepEqual(init.params, { protocolVersion: 1, clientCapabilities: {} });
send({ id: init.id, result: { protocolVersion: 1 } });
const session = await next();
assert.equal(session.method, "session/new");
assert.equal(session.params.cwd, process.cwd());
if (scenario === "login") {
  send({ id: session.id, error: { code: -32000, message: "expired private message" } });
  await next();
}
const [server] = session.params.mcpServers;
assert.equal(session.params.mcpServers.length, 1);
const relay = spawn(server.command, server.args, {
  env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
});
const response = read(relay.stdout);
const mcp = (id, method, params) => send({ id, method, params }, relay.stdin);
mcp(1, "initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "fake", version: "1" },
});
assert.ok((await response()).result);
mcp(undefined, "notifications/initialized", {});
mcp(2, "tools/list", {});
assert.deepEqual(
  (await response()).result.tools.map((t) => t.name),
  ["report"],
);
const sessionId = "local";
send({ id: session.id, result: { sessionId } });
const settings = { model: "other", thought_level: "high", mode: "default" };
for (const [configId, value] of [
  ["model", "gemini-helium"],
  ["thought_level", "low"],
]) {
  const set = await next();
  assert.equal(set.method, "session/set_config_option");
  assert.deepEqual(set.params, { sessionId, configId, value });
  if (scenario !== configId) settings[configId] = value;
  send({
    id: set.id,
    result: {
      configOptions: Object.entries(settings).map(([id, currentValue]) => ({ id, currentValue })),
    },
  });
}
const prompt = await next();
assert.equal(prompt.method, "session/prompt");
const text = prompt.params.prompt[0].text;
const packet = JSON.parse(text.split("Review packet (JSON):\n")[1]);
assert.equal(packet.instructions.text, "Review the boundary");
assert.equal(packet.brief, "Build the thing");
assert.match(packet.diff, /\+bad change/);
assert.match(packet.revision.to, /^[0-9a-f]{40}$/);
const args = {
  turn: text.match(/Turn: (\S+)/)[1],
  summary: "Checked the patch",
  verdict: "approve",
  findings: [],
};
const update = (update) => send({ method: "session/update", params: { sessionId, update } });
update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Approved" } });
const finish = () => send({ id: prompt.id, result: { stopReason: "end_turn" } });
if (scenario === "prose") {
  finish();
  await next();
}
update({
  sessionUpdate: "tool_call",
  toolCallId: "schema",
  kind: "read",
  status: "in_progress",
  rawInput: { TargetFile: "/tmp/tools/spore/report.json" },
});
update({ sessionUpdate: "tool_call_update", toolCallId: "schema", status: "completed" });
const toolCallId = "tool-9";
const rawInput = {
  ServerName: scenario === "wrong-server" ? "other" : server.name,
  ToolName: "report",
  Arguments: args,
};
if (scenario !== "no-call")
  update({
    sessionUpdate: "tool_call",
    toolCallId,
    kind: "execute",
    status: "in_progress",
    rawInput,
  });
send({
  id: prompt.id,
  method: "session/request_permission",
  params: {
    sessionId: scenario === "different-session" ? "other" : sessionId,
    toolCall: { toolCallId, rawInput, title: "report" },
    options: [
      { kind: "allow_always", optionId: "allow_once" },
      { kind: "allow_once", optionId: "this-one" },
    ],
  },
});
assert.deepEqual((await next()).result.outcome, { outcome: "selected", optionId: "this-one" });
if (scenario === "changed-args") args.summary = "substitution";
mcp(3, "tools/call", { name: "report", arguments: args });
assert.ok((await response()).result.content);
update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
if (scenario === "crash") process.exit(2);
if (scenario === "abnormal") {
  send({ id: prompt.id, result: { stopReason: "cancelled" } });
  await next();
}
if (scenario === "duplicate") {
  mcp(4, "tools/call", { name: "report", arguments: args });
  await response();
}
if (scenario !== "after-end") {
  const release = new Promise((resolve) => {
    const watcher = watch(sync, (_, name) => {
      if (name === "release") {
        watcher.close();
        resolve();
      }
    });
  });
  writeFileSync(`${sync}/receipt`, packet.revision.to);
  await release;
}
finish();
const close = await next();
assert.equal(close.method, "session/close");
relay.stdin.end();
send({ id: close.id, result: {} });
if (scenario === "after-end") process.exitCode = 3;
