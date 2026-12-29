import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { setImmediate } from "node:timers/promises";

const [scenario, sync, command, ...args] = process.argv.slice(2);
const isolated = scenario === "isolated";
if (scenario === "holder") {
  while (existsSync(sync)) {
    try {
      process.kill(Number(command), 0);
    } catch (error) {
      assert.equal(error.code, "ESRCH");
      const socket = connect(`${sync}/holder`);
      await once(socket.resume(), "end");
      break;
    }
    await setImmediate();
  }
  process.exit(0);
}
assert.deepEqual(readdirSync("."), isolated && command !== "--version" ? ["skills"] : []);
assert.equal(process.env.PI_SPORE_TOKEN, undefined);
assert.equal(process.env.HOME, undefined);
if (isolated) writeFileSync(`${sync}/launches`, `${command}\n`, { flag: "a" });
if (command === "--version") {
  console.log(`codex-cli ${scenario === "codex-version" ? "0.178.0" : "0.179.0"}`);
  process.exit(0);
}
assert.equal(command, "app-server");
assert.deepEqual(args.slice(0, 2), ["--stdio", "--strict-config"]);
for (const feature of [
  "shell_tool",
  "unified_exec",
  "view_image",
  "plugins",
  "apps",
  "multi_agent",
  "hooks",
])
  assert.equal(args[args.indexOf(feature) - 1], "--disable");
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const next = async (method) => {
  const message = JSON.parse((await lines.next()).value);
  assert.equal(message.method, method);
  assert.equal(message.jsonrpc, undefined);
  return message;
};
const send = (message) => console.log(JSON.stringify(message));
const notify = (method, params) => send({ method, params, emittedAtMs: 1 });
if (scenario === "codex-size") {
  for await (const line of lines) send(Buffer.byteLength(line) + 1);
  process.exit(0);
}
const init = await next("initialize");
assert.equal(init.params.capabilities.experimentalApi, isolated);
const bubblewrap = {
  details: null,
  summary:
    "Codex could not find bubblewrap on PATH. Install bubblewrap with your OS package manager. See the sandbox prerequisites: https://developers.openai.com/codex/concepts/sandboxing#prerequisites. Codex will use the bundled bubblewrap in the meantime.",
};
const initReply = {
  id: init.id,
  result: {
    userAgent: "fixture/0.179.0",
    platformOs: "linux",
    platformFamily: "unix",
    codexHome: "/home/stage/.codex",
  },
};
if (scenario === "worker-codex-pi") {
  const warning = { method: "configWarning", params: bubblewrap, emittedAtMs: 1 };
  process.stdout.write(`${JSON.stringify(initReply)}\n${JSON.stringify(warning)}\n`);
} else send(initReply);
await next("initialized");
const account = await next("account/read");
assert.deepEqual(account.params, { refreshToken: false });
if (scenario === "worker-codex-revise") notify("configWarning", bubblewrap);
if (scenario === "codex-warning")
  notify("configWarning", { details: null, summary: "Unrelated configuration warning" });
send({
  id: account.id,
  result: {
    requiresOpenaiAuth: true,
    account:
      scenario === "codex-login"
        ? null
        : { type: "chatgpt", email: "private message", planType: "plus" },
  },
});
const model = "gpt-5.4";
const effort = "high";
const entry = {
  id: model,
  model,
  displayName: model,
  description: "Fixture",
  defaultReasoningEffort: "low",
  isDefault: false,
  hidden: false,
  supportedReasoningEfforts: [
    { reasoningEffort: scenario === "codex-effort" ? "low" : effort, description: "Fixture" },
  ],
};
const list = await next("model/list");
send({
  id: list.id,
  result: { data: scenario === "codex-ambiguous" ? [entry] : [], nextCursor: "page2" },
});
const page = await next("model/list");
assert.equal(page.params.cursor, "page2");
send({
  id: page.id,
  result: {
    data: scenario === "codex-unavailable" ? [] : [entry],
    nextCursor: null,
  },
});
const skill = {
  type: "skill",
  name: "project-wiki",
  path: "/home/stage/.codex/skills/project-wiki/SKILL.md",
};
if (isolated) {
  const list = await next("skills/list");
  assert.deepEqual(list.params, { cwds: ["/review"], forceReload: true });
  const path = existsSync(`${sync}/unauthorized`) ? "/review/wrong/SKILL.md" : skill.path;
  send({
    id: list.id,
    result: {
      data: [
        {
          cwd: "/review",
          errors: [],
          skills: [{ name: skill.name, path, scope: "user", enabled: true }],
        },
      ],
    },
  });
}
const start = await next("thread/start");
const { baseInstructions, developerInstructions } = start.params;
if (isolated) {
  if (![baseInstructions, developerInstructions].every((s) => typeof s === "string" && s.trim())) {
    send({
      id: start.id,
      error: {
        code: -32600,
        message:
          "isolated dynamic tools require explicit baseInstructions and developerInstructions",
      },
    });
    process.exit(0);
  }
  const ops = start.params.dynamicTools[0].inputSchema.properties.op.enum;
  assert.match(baseInstructions, ops.includes("write") ? /worker/i : /read-only reviewer/i);
  assert.match(baseInstructions, /workspace/);
  assert.match(developerInstructions, /only workspace/);
} else assert.match(developerInstructions, /Do not use any tools/);
assert.match(developerInstructions, /final JSON/);
assert.match(developerInstructions, /secrets/);
const policy = {
  model,
  modelProvider: "openai",
  approvalPolicy: "never",
  approvalsReviewer: "user",
  cwd: "/review",
};
assert.deepEqual(start.params, {
  ...policy,
  ephemeral: true,
  sandbox: "read-only",
  config: { model_reasoning_effort: effort, web_search: "disabled" },
  developerInstructions,
  ...(isolated && {
    baseInstructions,
    environments: [],
    isolatedDynamicTools: true,
    dynamicTools: [
      {
        type: "function",
        name: "workspace",
        description: start.params.dynamicTools[0].description,
        inputSchema: start.params.dynamicTools[0].inputSchema,
      },
    ],
  }),
});
const threadId = "thread";
const thread = {
  id: threadId,
  sessionId: "session",
  status: { type: "idle" },
  source: "appServer",
  createdAt: 1,
  updatedAt: 1,
  preview: "",
  projectId: null,
  ephemeral: true,
  turns: [],
  modelProvider: "openai",
  model,
  reasoningEffort: effort,
  cwd: "/review",
  cliVersion: "0.179.0",
};
notify("thread/started", { thread });
send({
  id: start.id,
  result: {
    thread,
    ...policy,
    reasoningEffort: scenario === "codex-substitute" ? "medium" : effort,
    sandbox: { type: "readOnly", networkAccess: false },
    instructionSources: [],
  },
});
const prompt = await next("turn/start");
const { input, outputSchema } = prompt.params;
assert.deepEqual(prompt.params, { threadId, model, effort, input, outputSchema });
const [{ text }] = input;
assert.deepEqual(input, [{ type: "text", text, text_elements: [] }, ...(isolated ? [skill] : [])]);
if (isolated) {
  assert.match(
    readFileSync(skill.path.slice("/home/stage/.codex/".length), "utf8"),
    /name: project-wiki/,
  );
  writeFileSync(`${sync}/skill`, skill.path);
}
const worker = text.includes("Worker packet (JSON):\n");
assert.equal(outputSchema.additionalProperties, false);
assert.equal(!!outputSchema.properties.verdict, !worker);
assert.equal(!!outputSchema.properties.path, worker && !isolated);
const packet = JSON.parse(
  text.split(worker ? "Worker packet (JSON):\n" : "Review packet (JSON):\n")[1],
);
const turnId = "turn";
const turn = { id: turnId, status: "inProgress", error: null, items: [] };
const ids = { threadId, turnId };
send({ id: prompt.id, result: { turn } });
notify("turn/started", { threadId, turn });
const user = { type: "userMessage", id: "input", clientId: null, content: input };
notify("item/started", { ...ids, item: user, startedAtMs: 1 });
notify("item/completed", { ...ids, item: user, completedAtMs: 2 });
const base = {
  turn: text.match(/Turn: (\S+)/)[1],
  summary: worker ? "Replaced the line" : "Checked the patch",
};
let result;
if (isolated) {
  let serial = 100;
  result = await (await import("../../../test-fixtures/isolated-stage.mjs")).exercise(
    {
      sync,
      worker,
      packet,
      text,
      turn: base.turn,
      schema: start.params.dynamicTools[0].inputSchema,
    },
    async (args) => {
      const id = ++serial;
      const callId = `call-${id}`;
      const input = { namespace: null, tool: "workspace", arguments: args };
      const item = {
        type: "dynamicToolCall",
        id: callId,
        ...input,
        status: "inProgress",
        contentItems: null,
        success: null,
      };
      notify("item/started", { ...ids, item });
      send({ method: "item/tool/call", id, params: { ...ids, callId, ...input } });
      const reply = await next(undefined);
      assert.equal(reply.id, id);
      assert.equal(reply.result.success, true);
      notify("item/completed", { ...ids, item: { ...item, status: "completed", ...reply.result } });
      return reply.result.contentItems[0].text;
    },
  );
} else if (worker) {
  assert.equal(packet.path, "a.txt");
  const correction = packet.text === "fixed change\n";
  if (correction) assert.match(text, /Correction context .*Try again/);
  result = {
    ...base,
    tests: [],
    path: scenario === "worker-codex-path" ? "b.txt" : packet.path,
    text: correction ? "revised change\n" : "fixed change\n",
  };
} else {
  assert.match(packet.diff, /\+(bad|fixed|revised) change/);
  writeFileSync(`${sync}/reviewed`, packet.revision.to);
  const revise = scenario === "worker-codex-revise" && packet.diff.includes("+fixed change");
  result = {
    ...base,
    verdict: revise ? "revise" : "approve",
    findings: revise
      ? [{ severity: "blocking", title: "Try again", detail: "Not fixed", file: "a.txt", line: 1 }]
      : [],
  };
}
if (scenario.startsWith("codex-deny")) {
  const methods = {
    "codex-deny": "item/commandExecution/requestApproval",
    "codex-deny-file": "item/fileChange/requestApproval",
    "codex-deny-permissions": "item/permissions/requestApproval",
    "codex-deny-unknown": "unknown/request",
  };
  const params = { ...ids, itemId: "x", startedAtMs: 3 };
  if (scenario === "codex-deny") params.command = "private message";
  if (scenario === "codex-deny-permissions") params.permissions = { network: { enabled: true } };
  send({ method: methods[scenario], id: 75, params });
  const denial =
    scenario === "codex-deny-unknown"
      ? { error: { code: -32601, message: "Unsupported request" } }
      : scenario === "codex-deny-permissions"
        ? { result: { permissions: {}, scope: "turn" } }
        : { result: { decision: "decline" } };
  assert.deepEqual(JSON.parse((await lines.next()).value), { id: 75, ...denial });
  writeFileSync(`${sync}/denied`, "");
}
if (scenario === "codex-cross") result.turn = "other";
const item = {
  type: "agentMessage",
  id: "answer",
  phase: "final_answer",
  text: JSON.stringify(result),
};
notify("item/started", { ...ids, item: { ...item, text: "" }, startedAtMs: 3 });
notify("item/agentMessage/delta", { ...ids, itemId: item.id, delta: "private message" });
const answer = () => notify("item/completed", { ...ids, item, completedAtMs: 4 });
answer();
if (
  [
    "codex-cancel",
    "codex-restart",
    "codex-stale",
    "codex-timeout",
    "worker-codex-pi",
    "worker-codex-revise",
  ].includes(scenario) &&
  !existsSync(`${sync}/release`)
) {
  const released = Promise.withResolvers();
  const watcher = watch(sync, () => {
    if (existsSync(`${sync}/release`)) released.resolve();
  });
  writeFileSync(`${sync}/receipt`, "");
  if (scenario === "codex-cancel" || scenario === "codex-restart") {
    assert.deepEqual((await next("turn/interrupt")).params, ids);
    writeFileSync(`${sync}/interrupted`, "");
    process.exit(0);
  }
  await released.promise;
  watcher.close();
}
if (scenario === "codex-duplicate") answer();
if (scenario === "codex-reroute")
  notify("model/rerouted", {
    ...ids,
    fromModel: model,
    toModel: "substitute",
    reason: "highRiskCyberActivity",
  });
notify("turn/completed", {
  threadId,
  turn: { ...turn, status: "completed", id: scenario === "codex-wrong" ? "wrong" : turnId },
});
assert.equal((await lines.next()).done, true);
if (scenario === "codex-late") answer();
if (scenario === "codex-crash") process.exit(2);
if (scenario === "codex-descendant") {
  // Keep stdout open across the leader's exit. Losing the test socket also releases the holder.
  const holder = spawn(process.execPath, [process.argv[1], "holder", sync, String(process.pid)], {
    stdio: ["ignore", "inherit", "ignore"],
  });
  holder.unref();
}
