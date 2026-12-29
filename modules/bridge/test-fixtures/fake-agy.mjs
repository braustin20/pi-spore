import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync, readdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const [scenario, sync, ...flags] = argv[0] === "acp" ? ["sandbox", "", ...argv] : argv;
const isolated = scenario === "isolated";
if (isolated) writeFileSync(`${sync}/launches`, "agy\n", { flag: "a" });
const ambient = [];
if (scenario === "sandbox") {
  for (const root of ["/lib", "/lib64", "/usr/lib", "/usr/lib64"]) {
    for (const tool of ["git-core/git", "systemd/systemd", "openssh/ssh-keysign"]) {
      const path = `${root}/${tool}`;
      if (lstatSync(path, { throwIfNoEntry: false })) ambient.push(path);
    }
  }
  assert.equal(process.cwd(), "/review");
  assert.equal(process.env.HOME, "/home/reviewer");
  const auth = "/home/reviewer/auth.json";
  const { host, checkout } = JSON.parse(readFileSync(auth, "utf8"));
  for (const path of [host, checkout, "/bin/sh", "/bin/bash", "/usr/bin/git"])
    assert.equal(existsSync(path), false);
  assert.throws(() => writeFileSync("forbidden", "no"), { code: "EROFS" });
  writeFileSync(auth, "overlay");
  assert.equal(readFileSync(auth, "utf8"), "overlay");
}
assert.deepEqual(flags, [
  "acp",
  "--sandbox",
  "--process-per-session",
  "--include-default-customizations=false",
  "--disable-telemetry",
]);
assert.deepEqual(readdirSync("."), isolated ? ["skills"] : []);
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
const env = Object.fromEntries(server.env.map(({ name, value }) => [name, value]));
if (scenario === "sandbox") {
  assert.equal(server.command, "/bin/node");
  assert.equal(env.SPORE_SOCKET, "/broker");
  assert.ok(env.SPORE_NONCE?.length === 64);
}
if (scenario === "wrong-nonce") env.SPORE_NONCE = "other";
const relay = spawn(server.command, server.args, { env });
const response = read(relay.stdout);
const mcp = (id, method, params) => send({ id, method, params }, relay.stdin);
mcp(1, "initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "fake", version: "1" },
});
const rules = (await response()).result.instructions;
mcp(undefined, "notifications/initialized", {});
mcp(2, "tools/list", {});
const tools = (await response()).result.tools;
assert.deepEqual(
  tools.map((t) => t.name),
  isolated ? ["workspace", "report"] : ["report"],
);
const sessionId = "local";
send({ id: session.id, result: { sessionId } });
const settings = {
  model: "other",
  thought_level: "high",
  mode: scenario === "mode" ? "other" : "default",
};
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
const worker = text.includes("Worker packet (JSON):\n");
const packet = JSON.parse(
  text.split(worker ? "Worker packet (JSON):\n" : "Review packet (JSON):\n")[1],
);
if (!isolated) {
  const context = Object.fromEntries(
    [packet.instructions].flat().map(({ name, text }) => [name, text]),
  );
  assert.match(context["AGENTS.md"], /Review the boundary/);
  if (scenario === "context") writeFileSync(`${sync}/context`, JSON.stringify(context));
  if (scenario === "policy")
    writeFileSync(
      `${sync}/policy`,
      JSON.stringify({
        piOnly:
          /ask_orchestrator|ask_coordinator|artifacts_read|read and search|workspace artifact/i.test(
            [rules, tools[0].description, text].join("\n"),
          ),
        inline: /inline review packet/i.test(rules) && /only tool is report/i.test(rules),
        consistent: text.includes(rules),
      }),
    );
  assert.equal(packet.brief, "Build the thing");
  if (worker) {
    assert.ok(text.includes(rules));
    assert.match(rules, /replacement text/);
    assert.equal(packet.path, "a.txt");
    assert.equal(packet.text, "bad change\n");
    assert.equal(tools[0].inputSchema.properties.verdict, undefined);
    assert.match(packet.head, /^[0-9a-f]{40}$/);
  } else {
    assert.match(
      packet.diff,
      ["worker-native", "task-worker"].includes(scenario) ? /\+fixed change/ : /\+bad change/,
    );
    assert.match(packet.revision.to, /^[0-9a-f]{40}$/);
    if (scenario === "worker-native") writeFileSync(`${sync}/reviewed`, packet.revision.to);
  }
}
const turn = text.match(/Turn: (\S+)/)[1];
let serial = 100;
const workspace = async (args) => {
  const id = ++serial;
  const rawInput = { ServerName: "spore", ToolName: "workspace", Arguments: args };
  const toolCallId = `call-${id}`;
  update({
    sessionUpdate: "tool_call",
    toolCallId,
    kind: "execute",
    status: "in_progress",
    rawInput,
  });
  send({
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: { toolCallId, rawInput },
      options: [{ kind: "allow_once", optionId: "once" }],
    },
  });
  assert.equal((await next()).result.outcome.optionId, "once");
  mcp(id, "tools/call", { name: "workspace", arguments: args });
  const result = (await response()).result;
  update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
  return result.content[0].text;
};
const update = (update) => send({ method: "session/update", params: { sessionId, update } });
if (isolated) {
  const path = "/review/skills/project-wiki/SKILL.md";
  assert.ok(text.includes(path));
  const toolCallId = "skill";
  const rawInput = {
    TargetFile: existsSync(`${sync}/unauthorized`) ? "/home/reviewer/auth.json" : path,
  };
  update({ sessionUpdate: "tool_call", toolCallId, kind: "read", status: "in_progress", rawInput });
  send({
    id: ++serial,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: { toolCallId, rawInput },
      options: [{ kind: "allow_once", optionId: "once" }],
    },
  });
  assert.equal((await next()).result.outcome.optionId, "once");
  assert.match(readFileSync(path.slice("/review/".length), "utf8"), /name: project-wiki/);
  update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
  writeFileSync(`${sync}/skill`, path);
}
const args = isolated
  ? await (await import("../../../test-fixtures/isolated-stage.mjs")).exercise(
      { sync, worker, packet, text, turn, schema: tools[0].inputSchema },
      workspace,
    )
  : worker
    ? {
        turn,
        path: scenario === "worker-path" ? "../escape.txt" : packet.path,
        text: "fixed change\n",
        summary: "Replaced the line",
        tests: [],
        ...(scenario === "worker-verdict" && { verdict: "approve" }),
      }
    : {
        turn,
        summary: ambient.length
          ? `Unexpected ambient tools: ${ambient.join(", ")}`
          : "Checked the patch",
        verdict: "approve",
        findings: [],
      };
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
if (scenario === "read-permission") {
  send({
    id: prompt.id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: { toolCallId: "schema", rawInput: { TargetFile: "/tmp/tools/spore/report.json" } },
      options: [{ kind: "allow_once", optionId: "this-one" }],
    },
  });
  await next();
}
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
      ...(scenario === "always-only" ? [] : [{ kind: "allow_once", optionId: "this-one" }]),
    ],
  },
});
assert.deepEqual((await next()).result.outcome, { outcome: "selected", optionId: "this-one" });
if (scenario === "changed-args") args.summary = "substitution";
mcp(3, "tools/call", { name: "report", arguments: args });
assert.ok((await response()).result.content);
update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
if (scenario === "crash" || scenario === "worker-crash") process.exit(2);
if (scenario === "fresh" && !existsSync(`${sync}/first`)) {
  writeFileSync(`${sync}/first`, "");
  process.exit(2);
}
if (scenario === "abnormal") {
  send({ id: prompt.id, result: { stopReason: "cancelled" } });
  await next();
}
if (scenario === "duplicate") {
  mcp(4, "tools/call", { name: "report", arguments: args });
  await response();
}
if (
  !isolated &&
  scenario !== "after-end" &&
  scenario !== "sandbox" &&
  !scenario.startsWith("task-") &&
  (worker || scenario !== "worker-native")
) {
  const release = new Promise((resolve) => {
    const watcher = watch(sync, (_, name) => {
      if (name === "release") {
        watcher.close();
        resolve();
      }
    });
  });
  writeFileSync(`${sync}/receipt`, worker ? packet.head : packet.revision.to);
  await release;
}
async function crashRelay() {
  const gone = once(relay, "close");
  assert.ok(relay.kill("SIGKILL"));
  await gone;
}
if (scenario === "relay-crash") await crashRelay();
finish();
const close = await next();
assert.equal(close.method, "session/close");
if (scenario === "close-relay-crash") await crashRelay();
else {
  relay.stdin.end();
  if (scenario === "success") await once(relay, "close");
}
send({ id: close.id, result: scenario === "bad-close" ? { closed: false } : {} });
if (scenario === "after-end") process.exitCode = 3;
