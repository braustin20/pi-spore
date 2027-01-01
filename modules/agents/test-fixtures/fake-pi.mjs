// A stand-in for `pi --mode rpc` in tests. It speaks the same JSONL protocol for the commands pi-spore uses, writes
// a session file in Pi's format, and answers prompts by echoing them. Special prompts:
//   "/dialog"      opens a confirm dialog and replies with the answer
//   "slow:<ms>"    streams the reply over <ms> milliseconds (for busy, steer, and abort)
//   "crash"        exits with code 3 after writing to stderr
//   "ask:<text>"   files <text> as a question through the bridge, as spore-bridge's request_human_input does, and
//                  ends the turn; the reply says the question id or the server's refusal
//   "tools"        replies with the tool allowlist it got (`--tools`), or Pi's default tools
//   "screenshot"   calls a `screenshot` tool whose result has an image block (FAKE_PNG in png.mjs)
//   "helper:<id>:<agent>:<state>[:<tool>]"  sets the `subagent-async` widget as pi-subagents does in RPC mode, with
//                  one run <id> that has one step on <agent>. The model is `fake/helper-model`. <tool> is the current
//                  tool of the run and its step. Several ids add up. A run with state "gone" leaves the snapshot. Send
//                  it as a prompt, or as one while streaming (it is a command).
//   "helper-clear" clears the widget, as pi-subagents does about 10 s after the last run ends
//   "helper-bad"   sets the widget to a payload of an unknown version
//   "router-status:<text>"  sets the router's `pi-spore-router` status, as its extension does while a local model is
//                  busy; "router-status-clear" clears it. Both run as commands, even while streaming
//   "bash:<command>"  writes an assistant message with a `bash` tool call, starts that tool with the command as its
//                  argument, and waits there until the `bash-done` prompt; then it ends the tool, writes its result,
//                  and gives the normal echo reply. Use it to watch a running tool. "bash-done" runs as a command,
//                  even while streaming
//   "agent-start-again"  writes a second `agent_start` in the open run, as Pi does when it retries or compacts and
//                  continues before `agent_settled`. Runs as a command, even while streaming
//   "turns:<n>"    answers in <n> turns of one run: each of the first n-1 writes its own assistant message and a
//                  `turn_end`, and the echo reply is the last turn with its own `turn_end`. The run then holds before
//                  `agent_end` / `agent_settled` while a `.fake-pi-hold-settle` file is in the workspace, so a test
//                  can read state mid-run. A `.fake-pi-step-turns` file in the workspace when the prompt arrives paces
//                  such a run between its turns: the fake writes that file again after a `turn_end` and waits for the
//                  test to remove it, so a test delivers one `turn_end` at a time.
//   "/subagents-inspect-rpc <request> <run> [child] --lines N"  answers with a `subagent-inspect` widget for a known
//                  run, or a not_found error reply, then clears the widget; runs as a command, even while streaming
// Stage agents (PI_SPORE_CHAT_KIND=stage) with FAKE_PI_SCRIPT=<file>: the file is JSON such as
//   { "worker": [...], "reviewer": [...], "adversarial-reviewer": [...] }
// Each prompt takes the next entry for the agent's PI_SPORE_STAGE_ROLE. A cursor file `<file>.<role>.cursor` keeps the
// position, so a new process (a fresh reviewer, or after a restart) continues the script. An entry is
//   "hang"    replies with plain text, sends no report, and keeps the run open (no agent_end, no agent_settled)
//             until an abort, which ends it as an aborted run (stopReason "aborted"). Follow-ups queue meanwhile.
//   "silent"  replies with plain text, ends the turn with stopReason "stop", and sends no report
//   "crash"   after Pi accepted the prompt, writes to stderr and exits with code 3, as the "crash" prompt does
//   { "error": "<text>" }  ends the turn as Pi does when the provider refused it: the last assistant message has
//             stopReason "error", errorMessage <text>, no text, and no streamed deltas. No report is sent. A field
//             `calls: [{ "name", "arguments" }]` first writes one tool-call assistant message per call, oldest first.
//   { "ask": "<text>" }  asks the run's asking chat, as ask_orchestrator does: the fake POSTs { question } to
//             /api/bridge/stage-questions with its token and a receipt, replies with the server's answer, and ends
//             the turn with stopReason "stop". No report is sent.
//   { "askCoordinator": "<text>" }  asks the lane's coordinator, as ask_coordinator does: the same, but it POSTs to
//             /api/bridge/coordinator/questions.
//   {...}     a report: the fake first writes an assistant message with a tool call, as Pi does before a tool runs, so
//             the session already records the model. An entry field `model: "<provider>/<id>"` switches the model
//             first, as `set_model` does; the field is not sent. A field `routing: { route, model, reasons }` is not
//             sent either: the fake appends it as a router record (kind "initial", its own PI_SPORE_AGENT_ID) to
//             `<FAKE_PI_HOME>/usage/routing.jsonl` first. A list appends its records in order; a record may set
//             `agentId` to play another agent. The fake reads the turn id from the prompt line `Turn: <id>`, POSTs { ...entry, turn } to /api/bridge/reports with its token and a receipt, and ends
//             the turn. The reply says the server's answer: on a refusal, its status, error code, and message.
// A script with no entry left writes an error to stderr and replies with text.
// A prompt sent while streaming with streamingBehavior "followUp" runs after the current run ends, as in Pi.
// Images given with a prompt go into the user message after its text, as Pi does; the reply counts them. A queued
// message with images shows as "<text> [<n> images]" in queue_update.
// `--fork <file>` copies that session into a new one in `--session-dir`, with `parentSession` in the header, and
// refuses to be combined with `--session`, as Pi does.
// Environment: FAKE_PI_HANG=1 never answers; FAKE_PI_RECORD=<file> appends {argv, env, cwd, pid} for assertions;
// FAKE_PI_MODELS=broken answers get_available_models with a payload that is not a model list;
// FAKE_PI_MODELS=<provider/id,...> answers it with exactly those models, as Pi lists only models with working auth.
// FAKE_PI_LAZY_SESSION=1 writes a new session file only at its first conversation entry, as Pi does.
// FAKE_PI_REFUSE_FILE=<file>: while the file exists, every prompt fails with the file's text, as Pi refuses a prompt
// for a provider with no API key. The process stays up and idle.
// FAKE_PI_HOLD_QUEUE_REPLIES=<file>: emits queued prompt updates, then holds their RPC replies until the file is removed.
// FAKE_PI_HOLD_PROMPT=<file>: holds the prompt whose text is the file's contents until the file is removed.
// FAKE_PI_COALESCE_START=<text>: writes that prompt's started response and agent_start in one stdout chunk.
// A `.fake-pi-hold-turn` file in the workspace holds accepted prompts before their first event until removed.
// Assistant messages stream as Pi's do: a run's final reply streams its text (after a thinking block with
//   FAKE_PI_CALL's `thinking`), and a tool-call message streams its call (`toolcall_start`, two `toolcall_delta`s with
//   the arguments as JSON, `toolcall_end`). A refused reply streams nothing. A `.fake-pi-hold-delta` file in the
//   workspace holds the first `*_delta` of a message until removed, so a test times the first token.
// Every assistant message has a `usage` as Pi writes one, all zeros. FAKE_PI_CALL=<file>: when the file exists at
//   a run's final reply, it holds JSON
//   { "timestamp"?, "durationMs"?, "thinkingLevel"?, "provider"?, "model"?, "thinking"?,
//     "usage"?: { input, output, cacheRead, cacheWrite, reasoning } }, and that reply takes those fields (its
//   `message_start` the timestamp too). `provider` and `model` play a router that answered on another model.
// FAKE_PI_STATS_GATE=<file>: while the file exists, every `get_session_stats` answer waits until it goes. Each
//   request appends a line to `<file>.requests`, so a test counts reads. The reply's tokens and percent grow with the
//   read count, so a test tells a new read from the start-up one.
// FAKE_PI_STATS_FAIL=<file>: while the file exists, every `get_session_stats` answer is an error, as Pi gives for a
//   session it cannot measure. Each request appends a line to `<file>.requests` too, and still counts.
import { appendFileSync, existsSync, mkdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FAKE_PNG } from "./png.mjs";

const argv = process.argv.slice(2);
const arg = (name) => {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
};
const recordLaunch = arg("--record-launch") ?? process.env.FAKE_PI_RECORD;
if (recordLaunch) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(PI_SPORE_|PI_SUBAGENT_|ORCA_|HERDR_)/.test(key),
    ),
  );
  appendFileSync(
    recordLaunch,
    `${JSON.stringify({ argv, env, cwd: process.cwd(), pid: process.pid })}\n`,
  );
}

/** Parses JSON or reports where it was bad, so a broken test input fails with a readable message. */
const parseJson = (text, where) => {
  try {
    return JSON.parse(text);
  } catch {
    return { parseError: `fake-pi: invalid JSON in ${where}: ${text.slice(0, 120)}` };
  }
};

let sessionFile = arg("--session");
let stagePin;
let lastEntryId = null;
let entryCount = 0;
/** With FAKE_PI_LAZY_SESSION=1, the lines of a new session that Pi has not written yet. */
let unwritten = null;
const forkSource = arg("--fork");
if (forkSource && sessionFile) {
  process.stderr.write("Error: --fork cannot be combined with --session\n");
  process.exit(1);
}
if (forkSource) {
  const dir = arg("--session-dir");
  mkdirSync(dir, { recursive: true });
  const copied = readFileSync(forkSource, "utf8")
    .split("\n")
    .filter(Boolean)
    .filter((line) => parseJson(line, forkSource).type !== "session");
  sessionFile = join(dir, `${Date.now()}_fork.jsonl`);
  const header = {
    type: "session",
    version: 3,
    id: "f",
    cwd: process.cwd(),
    parentSession: forkSource,
  };
  writeFileSync(sessionFile, `${[JSON.stringify(header), ...copied].join("\n")}\n`);
  lastEntryId = copied.length > 0 ? parseJson(copied.at(-1), forkSource).id : null;
  entryCount = copied.length + 1;
} else if (sessionFile) {
  const lines = readFileSync(sessionFile, "utf8").split("\n").filter(Boolean);
  stagePin = parseJson(lines[0], sessionFile).stagePin;
  if (stagePin?.provider === "spore" && stagePin.id === "auto") {
    const physical = lines
      .map((line) => parseJson(line, sessionFile))
      .findLast((entry) => entry.type === "model_change");
    if (physical)
      stagePin = { provider: physical.provider, id: physical.modelId, thinking: physical.thinking };
  }
  const last = parseJson(lines.at(-1) ?? "", sessionFile);
  if (last.parseError) {
    process.stderr.write(`${last.parseError}\n`);
    process.exit(2);
  }
  lastEntryId = last.id ?? null;
  entryCount = lines.length;
} else if (!argv.includes("--no-session")) {
  const dir = arg("--session-dir");
  mkdirSync(dir, { recursive: true });
  // The pid keeps two agents that start in the same millisecond (a parallel review group) apart, as Pi's uuid does.
  sessionFile = join(dir, `${Date.now()}_${process.pid}_fake.jsonl`);
  if (process.env.PI_SPORE_CHAT_KIND === "stage")
    stagePin = { provider: arg("--provider"), id: arg("--model"), thinking: arg("--thinking") };
  const header = `${JSON.stringify({ type: "session", version: 3, id: "s", cwd: process.cwd(), stagePin })}\n`;
  if (process.env.FAKE_PI_LAZY_SESSION === "1") unwritten = header;
  else writeFileSync(sessionFile, header);
}

const appendEntry = (entry) => {
  if (!sessionFile) return;
  const id = `e${++entryCount}`;
  const line = `${JSON.stringify({ ...entry, id, parentId: lastEntryId })}\n`;
  lastEntryId = id;
  if (unwritten === null) return appendFileSync(sessionFile, line);
  unwritten += line;
  if (entry.type === "message" && ["user", "assistant"].includes(entry.message.role)) {
    writeFileSync(sessionFile, unwritten);
    unwritten = null;
  }
};
const appendMessage = (message) => appendEntry({ type: "message", message });

let model = {
  provider: stagePin?.provider ?? arg("--provider") ?? "fake",
  id: stagePin?.id ?? arg("--model") ?? "fake-1",
  name: "Fake",
  contextWindow: 100000,
  reasoning: true,
  input: ["text", "image"],
};
let thinkingLevel = stagePin?.thinking ?? arg("--thinking") ?? "medium";
const catalogPath = join(process.env.PI_SPORE_HOME ?? ".", "model-servers.json");
const catalog = () =>
  existsSync(catalogPath)
    ? JSON.parse(readFileSync(catalogPath, "utf8"))
    : { generation: 0, servers: [] };
const managed = (data) =>
  data.servers.flatMap(({ config, failure, lastSuccess }) =>
    (failure ? [] : (lastSuccess?.ids ?? [])).map((id) => ({
      provider: config.name,
      id,
      name: id,
      api: "spore-catalog",
      reasoning: false,
      input: ["text"],
    })),
  );
let registered = managed(catalog());
/** The `usage` field of an assistant message, as Pi writes it. */
const usage = () => ({
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { total: 0 },
  },
});
/** The `get_session_stats` reads taken so far, so every reply names a different usage. */
let statsReads = 0;
let streaming = false;
let abortRun = null;
/** Set while a `bash:<command>` run waits for its `bash-done` command. */
let bashDone = null;
const steering = [];
const followUps = [];
const publishQueue = () =>
  write({ type: "queue_update", steering, followUp: followUps.map((entry) => entry.label) });
const queueReplyGate = process.env.FAKE_PI_HOLD_QUEUE_REPLIES;
const promptGate = process.env.FAKE_PI_HOLD_PROMPT;
const heldPrompt =
  promptGate && existsSync(promptGate) ? readFileSync(promptGate, "utf8") : undefined;
const coalesceStart = process.env.FAKE_PI_COALESCE_START;
// Real time, like Pi: a resumed session must not reuse the first process's message timestamps.
let clock = Date.now();
const dialogs = new Map();

const helpers = new Map();
const INSPECT_PREFIX = "PI_SUBAGENT_INSPECT_JSON:";

const writeWidget = (widgetKey, widgetLines) =>
  write({
    type: "extension_ui_request",
    id: `w${Date.now()}${Math.random()}`,
    method: "setWidget",
    widgetKey,
    ...(widgetLines === undefined ? {} : { widgetLines }),
  });

/** The snapshot pi-subagents sends: runs with steps as children. */
function publishHelpers() {
  const runs = [...helpers].map(([id, helper]) => ({
    id,
    kind: "subagent",
    label: helper.agent,
    state: helper.state,
    startedAt: 1000,
    updatedAt: Date.now(),
    activity: {
      lastActivityAt: Date.now(),
      ...(helper.tool ? { currentTool: helper.tool } : {}),
    },
    children: [
      {
        id: "step:0",
        kind: "step",
        label: helper.agent,
        state: helper.state,
        ...(helper.tool ? { activity: { currentTool: helper.tool } } : {}),
        agent: helper.agent,
        model: "fake/helper-model",
        thinking: "low",
      },
    ],
  }));
  const snapshot = {
    kind: "pi-subagents.async-status-snapshot",
    version: 1,
    generatedAt: Date.now(),
    runs,
  };
  writeWidget("subagent-async", [`PI_SUBAGENT_ASYNC_JSON:${JSON.stringify(snapshot)}`]);
}

function inspect(command) {
  const [requestId, runId, child] = command
    .slice("/subagents-inspect-rpc ".length)
    .split(" --lines")[0]
    .split(" ");
  const helper = helpers.get(runId);
  const reply = helper
    ? {
        kind: "pi-subagents.inspect-reply",
        version: 1,
        requestId,
        asyncId: runId,
        ...(child ? { childId: child } : {}),
        status: helper.state,
        label: helper.agent,
        task: `task of ${runId}`,
        messages: [{ role: "assistant", kind: "text", text: `${helper.agent} says hello` }],
        finalOutput: "all done",
        resolvedModel: { provider: "fake", model: "helper-model" },
      }
    : {
        kind: "pi-subagents.inspect-reply",
        version: 1,
        requestId,
        error: { code: "not_found", message: `No run ${runId}` },
      };
  writeWidget("subagent-inspect", [`${INSPECT_PREFIX}${JSON.stringify(reply)}`]);
  writeWidget("subagent-inspect");
}

const write = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
const respond = (id, command, data) =>
  write({ id, type: "response", command, success: true, ...(data === undefined ? {} : { data }) });
const fail = (id, command, error) =>
  write({ id, type: "response", command, success: false, error });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves once <file> is gone. It watches the folder, so a test's rmSync releases the wait at once. */
const waitUntilGone = (file) =>
  new Promise((resolve) => {
    const released = () => {
      if (!existsSync(file)) {
        watcher.close();
        resolve();
      }
    };
    const watcher = watch(dirname(file), released);
    released();
  });

/** Pi's ImageContent check: refuses what Pi would refuse. */
const badImages = (images) =>
  images !== undefined &&
  (!Array.isArray(images) ||
    images.some(
      (image) =>
        image?.type !== "image" ||
        typeof image.data !== "string" ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data) ||
        typeof image.mimeType !== "string",
    ));

/** An assistant text message, as Pi writes one: `message_start`, `message_end`, then the session file. */
function assistantTextMessage(text) {
  const message = {
    role: "assistant",
    content: [{ type: "text", text }],
    provider: model.provider,
    model: model.id,
    ...usage(),
    stopReason: "stop",
    timestamp: ++clock,
  };
  write({ type: "message_start", message });
  write({ type: "message_end", message });
  appendMessage(message);
  return message;
}

/** Waits while the gate file <name> is in the workspace. */
const hold = async (name) => {
  const file = join(process.cwd(), name);
  if (existsSync(file)) await waitUntilGone(file);
};

/** Streams one message's `message_update` events, held at the gate of the header before its first delta. */
const streamer = () => {
  let held = false;
  return async (event) => {
    if (!held && event.type.endsWith("_delta")) {
      held = true;
      await hold(".fake-pi-hold-delta");
    }
    write({ type: "message_update", assistantMessageEvent: event });
  };
};

/** The assistant message that holds a tool call, written before the tool runs. */
async function toolCallMessage(call) {
  const timestamp = ++clock;
  write({
    type: "message_start",
    message: { role: "assistant", content: [], stopReason: "pending", timestamp },
  });
  const update = streamer();
  await update({ type: "toolcall_start", contentIndex: 0, id: call.id, toolName: call.name });
  const args = JSON.stringify(call.arguments ?? {});
  for (const delta of [args.slice(0, 1), args.slice(1)])
    await update({ type: "toolcall_delta", contentIndex: 0, delta });
  await update({ type: "toolcall_end", contentIndex: 0, toolCall: call });
  const assistant = {
    role: "assistant",
    content: [call],
    provider: model.provider,
    model: model.id,
    ...usage(),
    stopReason: "toolUse",
    timestamp,
  };
  write({ type: "message_end", message: assistant });
  appendMessage(assistant);
}

async function screenshot() {
  const call = { type: "toolCall", id: "call-shot", name: "screenshot", arguments: {} };
  await toolCallMessage(call);
  write({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: {} });
  const content = [
    { type: "text", text: "Captured" },
    { type: "image", data: FAKE_PNG, mimeType: "image/png" },
  ];
  write({
    type: "tool_execution_end",
    toolCallId: call.id,
    toolName: call.name,
    result: { content },
    isError: false,
  });
  const result = {
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content,
    isError: false,
    timestamp: ++clock,
  };
  write({ type: "message_start", message: result });
  write({ type: "message_end", message: result });
  appendMessage(result);
}

/** A `bash` tool that runs and waits, so a test can read the state while the tool is in flight. */
async function runBashTool(command) {
  const call = { type: "toolCall", id: "call-bash", name: "bash", arguments: { command } };
  await toolCallMessage(call);
  write({
    type: "tool_execution_start",
    toolCallId: call.id,
    toolName: call.name,
    args: { command },
  });
  await new Promise((resolve) => {
    bashDone = resolve;
  });
  bashDone = null;
  const content = [{ type: "text", text: `ran: ${command}` }];
  write({
    type: "tool_execution_end",
    toolCallId: call.id,
    toolName: call.name,
    result: { content },
    isError: false,
  });
  const result = {
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content,
    isError: false,
    timestamp: ++clock,
  };
  write({ type: "message_start", message: result });
  write({ type: "message_end", message: result });
  appendMessage(result);
}

/** What spore-bridge's request_human_input sends: the agent token, and the tool call id as the receipt. */
async function ask(question, toolCallId) {
  try {
    const response = await fetch(`${process.env.PI_SPORE_URL}/api/bridge/questions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${process.env.PI_SPORE_TOKEN}`,
        "content-type": "application/json",
        "idempotency-key": toolCallId,
      },
      body: JSON.stringify({ question }),
    });
    const body = await response.json();
    return response.ok
      ? `asked: ${body.question.id}`
      : `ask failed: ${response.status} ${body.error?.code}`;
  } catch (error) {
    return `ask failed: ${error.message}`;
  }
}

/** What spore-bridge's ask_orchestrator and ask_coordinator send: the agent token, and the tool call id as the receipt. */
async function askStage(route, question, receipt) {
  try {
    const response = await fetch(`${process.env.PI_SPORE_URL}/api/bridge/${route}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${process.env.PI_SPORE_TOKEN}`,
        "content-type": "application/json",
        "idempotency-key": receipt,
      },
      body: JSON.stringify({ question }),
    });
    const body = await response.json();
    return response.ok
      ? `asked: ${body.question.id}`
      : `ask failed: ${response.status} ${body.error?.code}`;
  } catch (error) {
    return `ask failed: ${error.message}`;
  }
}

/** The next scripted answer for this stage agent's role; see the header. */
async function scripted(text) {
  const file = process.env.FAKE_PI_SCRIPT;
  const role = process.env.PI_SPORE_STAGE_ROLE;
  const script = parseJson(readFileSync(file, "utf8"), file);
  if (script.parseError) {
    process.stderr.write(`${script.parseError}\n`);
    return "script is not valid JSON";
  }
  const cursorFile = `${file}.${role}.cursor`;
  let position = 0;
  try {
    position = Number(readFileSync(cursorFile, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (process.env.PI_SPORE_LOCAL_PIN && model.provider === "spore" && model.id === "auto") {
    const pin = JSON.parse(process.env.PI_SPORE_LOCAL_PIN);
    const slash = pin.model.indexOf("/");
    model = { ...model, provider: pin.model.slice(0, slash), id: pin.model.slice(slash + 1) };
    thinkingLevel = pin.thinking;
    appendEntry({
      type: "model_change",
      provider: model.provider,
      modelId: model.id,
      thinking: thinkingLevel,
    });
  }
  const entry = script[role]?.[position];
  if (entry === undefined) {
    process.stderr.write(`fake-pi: the script has no entry ${position} for ${role}\n`);
    return `script exhausted for ${role}`;
  }
  writeFileSync(cursorFile, String(position + 1));
  if (entry === "hang") return { hang: `waiting (${role} ${position})` };
  if (entry === "silent") return `waiting (${role} ${position})`;
  if (entry === "crash") {
    process.stderr.write("boom: the fake agent crashed\n");
    process.exit(3);
  }
  if (entry.error !== undefined) {
    for (const [index, call] of (entry.calls ?? []).entries()) {
      await toolCallMessage({ type: "toolCall", id: `call-${role}-${position}-${index}`, ...call });
    }
    return { error: entry.error };
  }
  if (entry.ask !== undefined || entry.askCoordinator !== undefined) {
    const lane = entry.askCoordinator !== undefined;
    const question = lane ? entry.askCoordinator : entry.ask;
    const receipt = `ask_${role}_${position}`;
    await toolCallMessage({
      type: "toolCall",
      id: receipt,
      name: lane ? "ask_coordinator" : "ask_orchestrator",
      arguments: { question },
    });
    return askStage(lane ? "coordinator/questions" : "stage-questions", question, receipt);
  }
  const turn = /^Turn: (\S+)$/m.exec(text)?.[1];
  if (!turn) return "no turn id in the prompt";
  const { model: switchTo, routing, ...fields } = entry;
  if (fields.inspectedOmissions === true) {
    const path = text.match(/pipelines\/[^/\s]+\/omitted\.json/)?.[0];
    const response = await fetch(
      `${process.env.PI_SPORE_URL}/api/bridge/artifacts/file?scope=workspace&path=${path}`,
      {
        headers: { authorization: `Bearer ${process.env.PI_SPORE_TOKEN}` },
      },
    );
    fields.inspectedOmissions = JSON.parse((await response.json()).content).digest;
  }
  if (routing) {
    const usage = join(process.env.FAKE_PI_HOME, "usage");
    mkdirSync(usage, { recursive: true });
    for (const decision of [routing].flat()) {
      const record = {
        at: Date.now(),
        kind: "initial",
        agentId: process.env.PI_SPORE_AGENT_ID,
        ...decision,
      };
      appendFileSync(join(usage, "routing.jsonl"), `${JSON.stringify(record)}\n`);
    }
  }
  if (switchTo) {
    const slash = switchTo.indexOf("/");
    model = { ...model, provider: switchTo.slice(0, slash), id: switchTo.slice(slash + 1) };
    appendEntry({ type: "model_change", provider: model.provider, modelId: model.id });
  }
  await toolCallMessage({
    type: "toolCall",
    id: `call-report-${position}`,
    name: "report",
    arguments: {},
  });
  try {
    const response = await fetch(`${process.env.PI_SPORE_URL}/api/bridge/reports`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${process.env.PI_SPORE_TOKEN}`,
        "content-type": "application/json",
        "idempotency-key": `report_${role}_${position}`,
      },
      body: JSON.stringify({ ...fields, turn }),
    });
    const body = await response.json();
    return response.ok
      ? `reported: ${turn}`
      : `report failed: ${response.status} ${body.error?.code}: ${body.error?.message}`;
  } catch (error) {
    return `report failed: ${error.message}`;
  }
}

async function run(text, images = [], emitStart = true, startResponse) {
  streaming = true;
  let aborted = false;
  abortRun = () => {
    aborted = true;
  };
  const gate = join(process.cwd(), ".fake-pi-hold-turn");
  if (existsSync(gate)) await waitUntilGone(gate);
  if (emitStart) {
    if (startResponse)
      process.stdout.write(
        `${JSON.stringify(startResponse)}\n${JSON.stringify({ type: "agent_start" })}\n`,
      );
    else write({ type: "agent_start" });
  } else publishQueue();
  const user = {
    role: "user",
    content: images.length > 0 ? [{ type: "text", text }, ...images] : text,
    timestamp: ++clock,
  };
  write({ type: "message_start", message: user });
  write({ type: "message_end", message: user });
  appendMessage(user);

  // A `turns:<n>` run answers in <n> turns, each ending with a `turn_end`. The echo reply below is the last turn.
  const turns = text.startsWith("turns:") ? Number(text.slice("turns:".length)) : 0;
  // A `.fake-pi-step-turns` file with the prompt paces the run between its turns: the fake writes that file again
  // after a turn and waits for the test to remove it, so a test delivers one `turn_end` at a time and can read state
  // between the turns. The last turn ends the run, so only the settle gate holds it.
  const step = join(process.cwd(), ".fake-pi-step-turns");
  const paced = turns > 0 && existsSync(step);
  const pace = async () => {
    if (!paced) return;
    writeFileSync(step, "");
    await waitUntilGone(step);
  };
  for (let turn = 1; turn < turns; turn++) {
    write({
      type: "turn_end",
      message: assistantTextMessage(`turn ${turn} of ${turns}`),
      toolResults: [],
    });
    await pace();
  }

  let reply = images.length > 0 ? `echo: ${text} [${images.length} images]` : `echo: ${text}`;
  const question = arg("--record-question");
  if (question && argv.includes("--no-session")) {
    const { HOME, USERPROFILE, PI_CODING_AGENT_DIR } = process.env;
    const privateHome = HOME === PI_CODING_AGENT_DIR && USERPROFILE === PI_CODING_AGENT_DIR;
    appendFileSync(
      question,
      `${JSON.stringify({ argv, env: Object.keys(process.env), privateHome, cwd: process.cwd(), model, thinkingLevel, text })}\n`,
    );
    if (argv.includes("--exit-on-question")) process.exit(3);
    reply = JSON.stringify({ status: "answered", text: "Use the release branch." });
  }
  if (text === "screenshot") {
    await screenshot();
    reply = "Here is the screenshot.";
  }
  if (text === "bash-execution") {
    const message = {
      role: "bashExecution",
      command: "echo ready",
      output: "ready\n",
      exitCode: 0,
      cancelled: false,
      truncated: false,
      timestamp: ++clock,
    };
    write({ type: "message_end", message });
    appendMessage(message);
  }
  if (text.startsWith("bash:")) await runBashTool(text.slice("bash:".length));
  if (text === "tools") reply = `tools: ${arg("--tools") ?? "read,bash,edit,write"}`;
  if (text.startsWith("ask:")) reply = await ask(text.slice(4), `toolu_${entryCount}`);
  let refusal;
  let hang = false;
  if (process.env.FAKE_PI_SCRIPT && process.env.PI_SPORE_CHAT_KIND === "stage") {
    const scriptedReply = await scripted(text);
    if (typeof scriptedReply === "string") reply = scriptedReply;
    else if (scriptedReply.hang !== undefined) {
      hang = true;
      reply = scriptedReply.hang;
    } else {
      refusal = scriptedReply.error;
      reply = "";
    }
  }
  if (text === "/dialog") {
    const answer = await new Promise((resolve) => {
      dialogs.set("dlg-1", resolve);
      write({
        type: "extension_ui_request",
        id: "dlg-1",
        method: "confirm",
        title: "Proceed?",
        message: "Fake dialog",
      });
    });
    reply = `confirmed: ${answer.confirmed === true}`;
  }
  const total = text.startsWith("slow:") ? Number(text.slice(5)) : 0;
  const callFile = process.env.FAKE_PI_CALL;
  const call =
    callFile && existsSync(callFile) ? parseJson(readFileSync(callFile, "utf8"), callFile) : {};
  const timestamp = call.timestamp ?? ++clock;
  write({
    type: "message_start",
    message: { role: "assistant", content: [], stopReason: "pending", timestamp },
  });
  const thinking = refusal === undefined && call.thinking ? [call.thinking] : [];
  // A refused request streams nothing.
  if (refusal === undefined) {
    const update = streamer();
    for (const text of thinking) {
      await update({ type: "thinking_start", contentIndex: 0 });
      await update({ type: "thinking_delta", contentIndex: 0, delta: text });
      await update({ type: "thinking_end", contentIndex: 0, content: text });
    }
    const contentIndex = thinking.length;
    await update({ type: "text_start", contentIndex });
    const parts = [reply.slice(0, 3), reply.slice(3)];
    for (const part of parts) {
      if (total > 0) await sleep(total / parts.length);
      if (aborted) break;
      await update({ type: "text_delta", contentIndex, delta: part });
    }
  }
  const final = {
    role: "assistant",
    content:
      refusal === undefined
        ? [
            ...thinking.map((text) => ({ type: "thinking", thinking: text })),
            { type: "text", text: aborted ? reply.slice(0, 3) : reply },
          ]
        : [],
    provider: call.provider ?? model.provider,
    model: call.model ?? model.id,
    ...usage(),
    ...(call.usage ? { usage: { totalTokens: 0, cost: { total: 0 }, ...call.usage } } : {}),
    ...(call.thinkingLevel ? { thinkingLevel: call.thinkingLevel } : {}),
    ...(call.durationMs === undefined ? {} : { durationMs: call.durationMs }),
    stopReason: refusal === undefined ? (aborted ? "aborted" : "stop") : "error",
    ...(refusal === undefined ? {} : { errorMessage: refusal }),
    timestamp,
  };
  write({ type: "message_end", message: final });
  appendMessage(final);
  if (hang) {
    // The reply is written, but the run stays open, as when a tool never returns, until an abort.
    if (!aborted) await new Promise((resolve) => (abortRun = resolve));
    aborted = true;
    const stopped = {
      role: "assistant",
      content: [],
      provider: model.provider,
      model: model.id,
      ...usage(),
      stopReason: "aborted",
      timestamp: ++clock,
    };
    write({ type: "message_start", message: stopped });
    write({ type: "message_end", message: stopped });
    appendMessage(stopped);
  }
  if (!aborted && !hang) write({ type: "turn_end", message: final, toolResults: [] });
  if (turns > 0 && !aborted) {
    // Hold the run here, so a test reads what the turns produced while it is still open.
    await waitUntilGone(join(process.cwd(), ".fake-pi-hold-settle"));
  }
  streaming = false;
  abortRun = null;
  if (!aborted && steering.length) {
    steering.length = 0;
    publishQueue();
  }
  const next = followUps.shift();
  if (next) {
    void run(next.message, next.images, false);
    return;
  }
  write({ type: "agent_end", messages: [] });
  write({ type: "agent_settled", aborted });
}

const handle = async (command) => {
  const { id, type } = command;
  switch (type) {
    case "get_state":
      return respond(id, type, {
        model: { ...model, api: model.api ?? "fake" },
        thinkingLevel,
        autoCompactionEnabled: false,
        isStreaming: streaming,
        sessionFile,
        sessionId: "s",
        messageCount: entryCount,
      });
    case "prompt":
      if (heldPrompt === command.message && promptGate && existsSync(promptGate)) {
        writeFileSync(`${promptGate}.sent`, "");
        await waitUntilGone(promptGate);
      }
      if (process.env.FAKE_PI_REFUSE_FILE && existsSync(process.env.FAKE_PI_REFUSE_FILE))
        return fail(id, type, readFileSync(process.env.FAKE_PI_REFUSE_FILE, "utf8"));
      if (command.message === "compact-before-turn") {
        write({ type: "compaction_start", reason: "threshold" });
        return respond(id, type, { disposition: "handled" });
      }
      if (command.message === "during-compaction") {
        if (command.streamingBehavior !== "followUp") return fail(id, type, "Expected followUp");
        write({ type: "compaction_end", aborted: false });
      }
      if (command.message === "crash") {
        process.stderr.write("boom: the fake agent crashed\n");
        process.exit(3);
      }
      if (command.message.startsWith("/spore-catalog ")) {
        const [, request, action, name] = command.message.split(" ");
        const data = catalog();
        if (action === "sync") registered = managed(data);
        const status = name === "hidden" ? "conflict" : "ok";
        writeWidget("spore-catalog", [
          JSON.stringify({ request, generation: data.generation, status }),
        ]);
        return respond(id, type, { disposition: "handled" });
      }
      if (command.message.startsWith("/subagents-inspect-rpc ")) {
        inspect(command.message);
        return respond(id, type, { disposition: "handled" });
      }
      if (command.message.startsWith("helper:")) {
        const [, runId, agent, state, tool] = command.message.split(":");
        if (state === "gone") helpers.delete(runId);
        else helpers.set(runId, { agent, state, tool });
        publishHelpers();
        return respond(id, type, { disposition: "handled" });
      }
      if (command.message === "agent-start-again") {
        write({ type: "agent_start" });
        return respond(id, type, { disposition: "handled" });
      }
      if (command.message === "bash-done") {
        const done = bashDone;
        bashDone = null;
        done?.();
        return respond(id, type, { disposition: "handled" });
      }
      if (command.message.startsWith("router-status")) {
        const text = command.message.slice("router-status:".length);
        write({
          type: "extension_ui_request",
          id: `s${Date.now()}${Math.random()}`,
          method: "setStatus",
          statusKey: "pi-spore-router",
          ...(command.message === "router-status-clear" ? {} : { statusText: text }),
        });
        return respond(id, type, { disposition: "handled" });
      }
      if (command.message === "helper-clear" || command.message === "helper-bad") {
        helpers.clear();
        if (command.message === "helper-clear") writeWidget("subagent-async");
        else writeWidget("subagent-async", ['PI_SUBAGENT_ASYNC_JSON:{"kind":"x","version":9}']);
        return respond(id, type, { disposition: "handled" });
      }
      if (badImages(command.images)) return fail(id, type, "images must be ImageContent blocks");
      if (streaming) {
        const behavior = command.streamingBehavior;
        if (!behavior) return fail(id, type, "Agent is streaming; set streamingBehavior");
        const queued = command.images
          ? `${command.message} [${command.images.length} images]`
          : command.message;
        if (behavior === "followUp")
          followUps.push({ message: command.message, images: command.images, label: queued });
        else steering.push(queued);
        publishQueue();
        if (queueReplyGate && existsSync(queueReplyGate)) await waitUntilGone(queueReplyGate);
        return respond(id, type, { disposition: "queued" });
      }
      if (coalesceStart === command.message) {
        const startResponse = {
          id,
          type: "response",
          command: type,
          success: true,
          data: { disposition: "started" },
        };
        return void run(command.message, command.images, true, startResponse);
      }
      respond(id, type, { disposition: "started" });
      return void run(command.message, command.images);
    case "abort":
      abortRun?.();
      return setTimeout(() => respond(id, type), 5);
    case "set_model":
      model = registered.find(
        (m) => m.provider === command.provider && m.id === command.modelId,
      ) ?? {
        ...model,
        api: undefined,
        provider: command.provider,
        id: command.modelId,
        name: command.modelId,
      };
      appendEntry({ type: "model_change", provider: command.provider, modelId: command.modelId });
      return respond(id, type, model);
    case "set_thinking_level":
      thinkingLevel = command.level;
      appendEntry({ type: "thinking_level_change", thinkingLevel: command.level });
      write({ type: "thinking_level_changed", level: command.level });
      return respond(id, type);
    case "get_available_models":
      if (process.env.FAKE_PI_MODELS_GATE && existsSync(process.env.FAKE_PI_MODELS_GATE)) {
        writeFileSync(`${process.env.FAKE_PI_MODELS_GATE}.started`, "");
        await waitUntilGone(process.env.FAKE_PI_MODELS_GATE);
      }
      if (process.env.FAKE_PI_MODELS === "broken") return respond(id, type, { models: "none" });
      if (process.env.FAKE_PI_MODELS) {
        const models = process.env.FAKE_PI_MODELS.split(",").map((ref) => {
          const slash = ref.indexOf("/");
          return {
            ...model,
            api: undefined,
            provider: ref.slice(0, slash),
            id: ref.slice(slash + 1),
            name: ref,
          };
        });
        return respond(id, type, { models: [...models, ...registered] });
      }
      return respond(id, type, {
        models: [
          ...registered,
          { ...model, thinkingLevelMap: { minimal: null, xhigh: "extra" } },
          {
            provider: "fake",
            id: "fake-2",
            name: "Fake 2",
            contextWindow: 50000,
            reasoning: false,
            input: ["text"],
          },
        ],
      });
    case "get_available_thinking_levels":
      return respond(id, type, { levels: ["off", "low", "medium", "high"] });
    case "get_session_stats": {
      statsReads++;
      // A test counts the reads from the sibling file of the gate or the fail file it set.
      const record = process.env.FAKE_PI_STATS_GATE ?? process.env.FAKE_PI_STATS_FAIL;
      if (record)
        appendFileSync(`${record}.requests`, `${JSON.stringify({ reads: statsReads })}\n`);
      const failFile = process.env.FAKE_PI_STATS_FAIL;
      if (failFile && existsSync(failFile)) return fail(id, type, "no session to measure");
      const gate = process.env.FAKE_PI_STATS_GATE;
      if (gate) await waitUntilGone(gate);
      // Tokens and percent grow with the read, so a test tells a new read from an old one.
      return respond(id, type, {
        sessionFile,
        contextUsage: {
          tokens: 1000 * statsReads,
          contextWindow: model.contextWindow,
          percent: statsReads,
        },
      });
    }
    case "get_commands":
      return respond(id, type, {
        commands: [
          { name: "review", description: "Review the diff", source: "prompt" },
          ...(process.env.FAKE_PI_NO_CATALOG
            ? []
            : [
                {
                  name: "spore-catalog",
                  source: "extension",
                  sourceInfo: {
                    path: fileURLToPath(
                      new URL("../../../pi-extensions/catalog/src/index.ts", import.meta.url),
                    ),
                  },
                },
              ]),
        ],
      });
    case "compact":
      return respond(id, type, { summary: "compacted" });
    case "extension_ui_response": {
      const resolve = dialogs.get(command.id);
      dialogs.delete(command.id);
      return resolve?.(command);
    }
    default:
      return fail(id, type, `fake-pi does not know ${type}`);
  }
};

if (process.env.FAKE_PI_HANG === "1") {
  // Stay alive without ever answering, like a Pi stuck at startup.
  setInterval(() => {}, 1_000);
} else {
  let buffer = "";
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const command = line.trim() ? parseJson(line, "stdin") : undefined;
      if (command?.parseError)
        write({ type: "response", success: false, error: command.parseError });
      else if (command) void handle(command);
      newline = buffer.indexOf("\n");
    }
  });
}
process.stdin.on("end", () => process.exit(0));
