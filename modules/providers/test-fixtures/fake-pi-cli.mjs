#!/usr/bin/env node
// A FAKE `pi` CLI for the providers tests. It is not Pi and proves nothing about a real Pi.
//
// It does the two things pi-spore's apply check runs:
// - `--list-models <search>`: reads $PI_CODING_AGENT_DIR/models.json for real and prints Pi's table, one row per
//   model whose id holds the search text.
// - `--mode json --model <provider>/<model> <prompt>`: prints Pi's JSONL events (docs/json.md): a text_delta, then
//   one `read` tool call of probe.txt, which it reads from its cwd.
//
// Knobs, from the environment:
// - FAKE_PI: `no-model` (list nothing), `no-tool` (no read call), `no-text` (no text), `exit-1` (quote models.json
//   to stderr and exit 1, as a Pi that echoes its config would), `run-exit-1` (list well, then the JSON run quotes
//   models.json to stderr and exits 1), `read-error` (the read call ends with an error), `read-retry` (a failed read,
//   then a good one), `edit-during` (list nothing, after it changed models.json, as another editor might), `lock-dir` (list nothing, after
//   it made the agent folder read-only, so no file there can be replaced), `lock-file` (list nothing, after it made
//   models.json unreadable).
// - FAKE_PI_RECORD: a file it appends its argv, cwd, and agent dir to, one JSON line per run.
// - FAKE_PI_EXTRA_ROWS: a JSON array of [provider, model] pairs it lists as well, for a model Pi has from its own
//   model list and the file does not name.
// - FAKE_PI_RELEASE: a file `--list-models` waits for (up to 10 s) before it answers, so a test can look at an apply
//   while its checks run.
import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const mode = process.env.FAKE_PI ?? "";
const agentDir = process.env.PI_CODING_AGENT_DIR ?? "";

if (process.env.FAKE_PI_RECORD) {
  appendFileSync(
    process.env.FAKE_PI_RECORD,
    `${JSON.stringify({ args, cwd: process.cwd(), agentDir })}\n`,
  );
}

const valueAfter = (flag) => {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
};

function readModels() {
  try {
    return readFileSync(join(agentDir, "models.json"), "utf8");
  } catch {
    return "{}";
  }
}

if (mode === "exit-1") {
  process.stderr.write(`Failed to load models.json: ${readModels()}\n`);
  process.exit(1);
}

const providers = JSON.parse(readModels()).providers ?? {};
const rows = [];
for (const [provider, entry] of Object.entries(providers)) {
  for (const model of entry.models ?? []) rows.push({ provider, model });
}
for (const [provider, id] of JSON.parse(process.env.FAKE_PI_EXTRA_ROWS ?? "[]")) {
  rows.push({ provider, model: { id, contextWindow: 1000, maxTokens: 100 } });
}

if (args.includes("--list-models")) {
  const release = process.env.FAKE_PI_RELEASE;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let waited = 0; release && !existsSync(release) && waited < 10_000; waited += 10) {
    Atomics.wait(pause, 0, 0, 10);
  }
  const search = valueAfter("--list-models") ?? "";
  if (mode === "edit-during") writeFileSync(join(agentDir, "models.json"), `${readModels()} `);
  if (mode === "lock-dir") chmodSync(agentDir, 0o500);
  if (mode === "lock-file") chmodSync(join(agentDir, "models.json"), 0o000);
  const listed =
    mode === "no-model" || mode === "edit-during" || mode === "lock-dir" || mode === "lock-file"
      ? []
      : rows.filter((row) => row.model.id.includes(search));
  const table = [
    ["provider", "model", "context", "max-out", "thinking", "images"],
    ...listed.map(({ provider, model }) => [
      provider,
      model.id,
      `${(model.contextWindow / 1000).toFixed(1)}K`,
      `${(model.maxTokens / 1000).toFixed(1)}K`,
      model.reasoning ? "yes" : "no",
      (model.input ?? []).includes("image") ? "yes" : "no",
    ]),
  ];
  const widths = table[0].map((_, column) => Math.max(...table.map((row) => row[column].length)));
  for (const row of table) {
    process.stdout.write(`${row.map((cell, column) => cell.padEnd(widths[column])).join("  ")}\n`);
  }
  process.exit(0);
}

if (valueAfter("--mode") === "json") {
  if (mode === "run-exit-1") {
    process.stderr.write(`Provider error with config ${readModels()}\n`);
    process.exit(1);
  }
  const wanted = valueAfter("--model") ?? "";
  if (!rows.some(({ provider, model }) => `${provider}/${model.id}` === wanted)) {
    process.stderr.write(`Model "${wanted}" not found\n`);
    process.exit(1);
  }
  const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
  emit({
    type: "session",
    version: 3,
    id: "fake",
    timestamp: "2026-11-29T00:00:00.000Z",
    cwd: process.cwd(),
  });
  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  const read = (toolCallId, path) => {
    let text = "";
    let isError = false;
    try {
      text = readFileSync(join(process.cwd(), path), "utf8");
    } catch {
      isError = true;
    }
    emit({ type: "tool_execution_start", toolCallId, toolName: "read", args: { path } });
    emit({
      type: "tool_execution_end",
      toolCallId,
      toolName: "read",
      result: { content: [{ type: "text", text }], details: {} },
      isError,
    });
  };
  if (mode === "read-error" || mode === "read-retry") read("call_0", "missing/probe.txt");
  if (mode !== "no-tool" && mode !== "read-error") read("call_1", "probe.txt");
  if (mode !== "no-text") {
    emit({
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "probe.txt holds a check line.",
      },
    });
  }
  emit({ type: "agent_end", messages: [], willRetry: false });
  emit({ type: "agent_settled", aborted: false });
  process.exit(0);
}

process.stderr.write(`fake pi: unknown arguments ${JSON.stringify(args)}\n`);
process.exit(2);
