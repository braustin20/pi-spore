import { isDeepStrictEqual } from "node:util";
import {
  CodingReport,
  containsCredentialPattern,
  NativeReviewReport,
  NativeWorkerReport,
} from "@pi-spore/shared";
import Type, { type Static, type TSchema } from "typebox";
import { Check } from "typebox/value";
import type { Workbench } from "./contract.js";
import { wikiPath } from "./native-skill.js";
import { finishNative, inlineBudget, isolatedBudget, nativeState } from "./native-stage.js";
import { type ReviewCommand, reviewProcess } from "./review-process.js";
import type { Emit, Runtime, Session } from "./runtime.js";

export type { ReviewCommand };

const reference = /^antigravity:([a-z0-9-]+):low(?::([a-f0-9]{64}):([a-f0-9]{64}))?$/;

const skill = `/review/${wikiPath}`;
const skillRead = Type.Object({ TargetFile: Type.Literal(skill) }, { additionalProperties: false });
const object = Type.Record(Type.String(), Type.Unknown());
const key = Type.String({ minLength: 1, maxLength: 256 });
const id = Type.Union([key, Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })]);
const envelope = Type.Object(
  {
    jsonrpc: Type.Literal("2.0"),
    id: Type.Optional(id),
    method: Type.Optional(key),
    params: Type.Optional(object),
    result: Type.Optional(Type.Unknown()),
    error: Type.Optional(Type.Object({ code: Type.Integer(), message: Type.String() })),
  },
  { additionalProperties: false },
);
const config = Type.Object({
  configOptions: Type.Array(Type.Object({ id: key, currentValue: Type.Unknown() })),
});
const update = Type.Object({
  sessionId: key,
  update: Type.Object({
    sessionUpdate: key,
    toolCallId: Type.Optional(key),
    kind: Type.Optional(key),
    status: Type.Optional(
      Type.Union([
        Type.Literal("pending"),
        Type.Literal("in_progress"),
        Type.Literal("completed"),
        Type.Literal("failed"),
      ]),
    ),
    rawInput: Type.Optional(Type.Unknown()),
  }),
});
const permission = Type.Object({
  sessionId: key,
  toolCall: Type.Object({ toolCallId: key, rawInput: object, kind: Type.Optional(key) }),
  options: Type.Array(Type.Object({ kind: key, optionId: key })),
});
const operation = Type.Object(
  {
    ServerName: Type.Literal("spore"),
    ToolName: Type.Union([Type.Literal("report"), Type.Literal("workspace")]),
    Arguments: Type.Union([object, Type.String()]),
  },
  { additionalProperties: false },
);
const call = Type.Object({ name: operation.properties.ToolName, arguments: object });

function requireValue<S extends TSchema>(
  schema: S,
  value: unknown,
  reason = "Unexpected Antigravity ACP message",
): Static<S> {
  if (!Check(schema, value)) throw new Error(reason);
  return value;
}
function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Invalid Antigravity JSON");
  }
}
function verify(values: unknown, expected: Record<string, string>) {
  const { configOptions } = requireValue(config, values, "Missing Antigravity configuration");
  for (const [name, value] of Object.entries(expected)) {
    const found = configOptions.filter((option) => option.id === name);
    if (found.length !== 1 || found[0]?.currentValue !== value)
      throw new Error(`Antigravity did not confirm ${name}=${value}`);
  }
}

function session(
  model: string,
  root: string,
  command: ReviewCommand | undefined,
  emit: Emit,
): Session {
  let peer: Awaited<ReturnType<typeof reviewProcess>>;
  let wire: Workbench;
  let sessionId: string;
  let serial = 0;
  let pending:
    | { id: number; method: string; resolve(value: unknown): void; reject(error: Error): void }
    | undefined;
  let settingEffort = false;
  let confirmed = false;
  let approved: { name: string; args: unknown; id: string } | undefined;
  let executing = false;
  let invoked = false;
  const permissions = new Set<string | number>();
  const permittedReads = new Set<string>();
  let worker = false;
  let workerFile: string | undefined;
  let prompted = false;
  let submitted = false;
  let received = false;
  let closing = false;
  let completed = false;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let failure: Error | undefined;
  let disposed: Promise<void> | undefined;
  const exited = Promise.withResolvers<void>();
  const calls = new Map<string, { kind: string; raw?: unknown; done: boolean }>();
  const expected = { model, thought_level: "low", mode: "default" };
  const start = performance.now();
  let deadline = start + inlineBudget;
  const timeout = () => (worker ? "Antigravity worker timed out" : "Antigravity review timed out");
  let timer = setTimeout(() => fail(timeout()), inlineBudget);
  timer.unref();
  function dispose() {
    disposed ??= peer.dispose();
    return disposed;
  }
  function bounded<T>(work: Promise<T>) {
    const aborted = new Promise<never>((_, reject) => {
      signal.throwIfAborted();
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return Promise.race([work, aborted]);
  }
  function fail(reason: string) {
    if (failure || completed) return;
    clearTimeout(timer);
    failure = new Error(reason);
    lifetime.abort(failure);
    pending?.reject(failure);
    pending = undefined;
    exited.resolve();
    if (peer)
      void dispose().catch(() =>
        emit({ kind: "notice", level: "error", message: "Antigravity cleanup failed" }),
      );
    emit({ kind: "exit", reason });
  }
  function request(method: string, params: unknown) {
    if (failure) throw failure;
    const id = ++serial;
    const response = Promise.withResolvers<unknown>();
    pending = { id, method, ...response };
    peer.send({ jsonrpc: "2.0", id, method, params });
    return response.promise;
  }
  function grant(requestId: string | number, params: unknown) {
    const denied = wire.submission?.isolated
      ? "Antigravity permission denied: expected a scoped workspace operation or report"
      : "Antigravity permission denied: expected one scoped report";
    const { sessionId: owner, toolCall, options } = requireValue(permission, params, denied);
    const preceding = calls.get(toolCall.toolCallId);
    const once = options.filter((option) => option.kind === "allow_once");
    const choice = once[0];
    if (
      approved ||
      submitted ||
      executing ||
      permissions.has(requestId) ||
      owner !== sessionId ||
      pending?.method !== "session/prompt" ||
      !preceding ||
      preceding.done ||
      !choice ||
      once.length !== 1 ||
      new Set(options.map((option) => option.optionId)).size !== options.length
    )
      throw new Error(denied);
    if (preceding.kind === "read") {
      if (
        !wire.submission?.isolated ||
        (toolCall.kind !== undefined && toolCall.kind !== "read") ||
        permittedReads.has(toolCall.toolCallId) ||
        !Check(skillRead, toolCall.rawInput) ||
        !isDeepStrictEqual(preceding.raw, toolCall.rawInput)
      )
        throw new Error(denied);
      wire.submission.requireCurrent();
      permissions.add(requestId);
      permittedReads.add(toolCall.toolCallId);
      peer.send({
        jsonrpc: "2.0",
        id: requestId,
        result: { outcome: { outcome: "selected", optionId: choice.optionId } },
      });
      return;
    }
    if (preceding.kind !== "execute") throw new Error(denied);
    const { Arguments, ToolName: name } = requireValue(operation, toolCall.rawInput, denied);
    const value = typeof Arguments === "string" ? parse(Arguments) : Arguments;
    const isolated = wire.submission?.isolated;
    if (isolated && (preceding.raw == null || containsCredentialPattern(JSON.stringify(value))))
      throw new Error(denied);
    if (name === "workspace" && (!isolated || !Check(isolated.schema, value)))
      throw new Error(denied);
    const args =
      name === "workspace"
        ? requireValue(object, value, denied)
        : isolated?.worker
          ? requireValue(CodingReport, value, denied)
          : workerFile
            ? requireValue(NativeWorkerReport, value, denied)
            : requireValue(NativeReviewReport, value, denied);
    if (
      workerFile &&
      Check(NativeWorkerReport, args) &&
      (preceding.raw == null ||
        args.path !== workerFile ||
        !args.text.isWellFormed() ||
        !args.text.trim() ||
        Buffer.byteLength(args.text) > 65536 ||
        containsCredentialPattern(JSON.stringify(args)))
    )
      throw new Error(denied);
    if (preceding.raw != null && !isDeepStrictEqual(preceding.raw, toolCall.rawInput))
      throw new Error(denied);
    if (
      !wire.submission ||
      (name === "report" && args.turn !== wire.submission.turn) ||
      peer.containsCredential(JSON.stringify(args))
    )
      throw new Error(denied);
    wire.submission.requireCurrent();
    permissions.add(requestId);
    invoked = false;
    approved = { args, name, id: toolCall.toolCallId };
    preceding.raw = toolCall.rawInput;
    emit({
      kind: "text",
      chunk: name === "report" ? " Submitting report." : " Workspace operation.",
    });
    peer.send({
      jsonrpc: "2.0",
      id: requestId,
      result: { outcome: { outcome: "selected", optionId: choice.optionId } },
    });
  }
  function progress(params: unknown) {
    const { sessionId: owner, update: event } = requireValue(update, params);
    if (owner !== sessionId) throw new Error("Wrong Antigravity session");
    const type = event.sessionUpdate;
    if (type === "config_option_update") {
      if (confirmed || (settingEffort && !pending)) verify(event, expected);
      return;
    }
    if (type === "current_mode_update") {
      requireValue(Type.Object({ currentModeId: Type.Literal("default") }), event);
      return;
    }
    if (type === "tool_call" || type === "tool_call_update") {
      const callId = event.toolCallId;
      if (!callId || pending?.method !== "session/prompt" || event.status === "failed")
        throw new Error("Unexpected or failed Antigravity tool");
      const prior = calls.get(callId);
      const kind = event.kind ?? prior?.kind;
      if (
        (type === "tool_call") === !!prior ||
        prior?.done ||
        (prior && prior.kind !== kind) ||
        (kind !== "read" && kind !== "execute")
      )
        throw new Error("Unexpected Antigravity tool");
      if (
        prior?.raw != null &&
        event.rawInput != null &&
        !isDeepStrictEqual(prior.raw, event.rawInput)
      )
        throw new Error("Ambiguous Antigravity tool input");
      if (
        kind === "execute" &&
        ((!prior &&
          (submitted ||
            [...calls.values()].some((item) => item.kind === "execute" && !item.done))) ||
          (event.status === "completed" &&
            (!invoked ||
              approved?.id !== callId ||
              executing ||
              (!received && approved.name !== "workspace"))))
      )
        throw new Error("Unauthorized Antigravity execution");
      if (kind === "execute" && event.status === "completed") approved = undefined;
      const raw = event.rawInput ?? prior?.raw;
      // Schema discovery can appear as an unprompted read, but only the skill can get permission.
      if (
        kind === "read" &&
        event.status === "completed" &&
        !(wire.submission?.isolated && Check(skillRead, raw))
      ) {
        const input = requireValue(object, raw, "Unidentified Antigravity read");
        const paths = Object.values(input).filter((value) => typeof value === "string");
        if (
          paths.length !== 1 ||
          !(
            wire.submission?.isolated
              ? /(^|[/_.-])(report|workspace)\.json$/i
              : /(^|[/_.-])report\.json$/i
          ).test(paths[0] ?? "")
        )
          throw new Error("Unexpected Antigravity read");
      }
      calls.set(callId, {
        kind,
        raw,
        done: event.status === "completed",
      });
      return;
    }
    if (type === "agent_message_chunk" && pending?.method === "session/prompt")
      emit({ kind: "text", chunk: "·" });
  }
  function acp(line: string) {
    if (failure) return;
    try {
      const message = requireValue(envelope, parse(line));
      if (message.method) {
        if ("result" in message || message.error) throw new Error("Ambiguous Antigravity request");
        if (message.method === "session/request_permission" && message.id !== undefined)
          return grant(message.id, message.params);
        if (message.method === "session/update" && message.id === undefined)
          return progress(message.params);
        throw new Error("Unsupported Antigravity request");
      }
      if (
        !pending ||
        message.id !== pending.id ||
        message.params ||
        "result" in message === !!message.error
      )
        throw new Error("Uncorrelated Antigravity reply");
      if (message.error)
        throw new Error(
          message.error.code === -32000 || /auth|login|sign.in|expired/i.test(message.error.message)
            ? "Antigravity login required or expired"
            : `Antigravity ${pending.method} failed (${message.error.code})`,
        );
      pending.resolve(message.result);
      pending = undefined;
    } catch (error) {
      fail((error as Error).message);
    }
  }
  async function mcp(line: string) {
    const message = requireValue(envelope, parse(line));
    if (failure || !message.method || submitted || peer.containsCredential(JSON.stringify(message)))
      throw new Error();
    if (message.method === "tools/call") {
      const params = requireValue(call, message.params);
      if (
        pending?.method !== "session/prompt" ||
        message.id === undefined ||
        !approved ||
        invoked ||
        executing ||
        approved.name !== params.name ||
        !isDeepStrictEqual(approved.args, params.arguments)
      )
        throw new Error();
      invoked = true;
      executing = true;
      submitted = params.name === "report";
    }
    const response = await wire(line);
    if (message.id !== undefined) {
      const receipt = requireValue(envelope, parse(response ?? ""));
      if (
        receipt.id !== message.id ||
        receipt.error ||
        !Check(object, receipt.result) ||
        receipt.result.isError
      )
        throw new Error();
      if (message.method === "tools/call") executing = false;
      if (message.method === "tools/call" && submitted) {
        received = true;
        emit({ kind: "text", chunk: " Report received. Waiting for completion." });
      }
    }
    return response;
  }
  async function finish(response: Promise<unknown>) {
    requireValue(
      Type.Object({ stopReason: Type.Literal("end_turn") }),
      await response,
      "Antigravity did not finish normally",
    );
    if (!received || !wire.submission) throw new Error("Antigravity ended without a scoped report");
    if ([...calls.values()].some((call) => !call.done))
      throw new Error("Antigravity ended with an unfinished tool");
    await bounded(peer.beginClose());
    requireValue(
      Type.Object({}, { additionalProperties: false }),
      await request("session/close", { sessionId }),
      "Unexpected Antigravity session/close response",
    );
    closing = true;
    await bounded(peer.end());
    await exited.promise;
    await dispose();
    if (failure) throw failure;
    try {
      if (worker) emit({ kind: "text", chunk: " Checking proposal and running project checks." });
      const commit = await bounded(wire.submission.prepare(deadline));
      signal.throwIfAborted();
      if (performance.now() >= deadline) throw new Error(timeout());
      // No await between recording the report and ending this attempt.
      commit();
      completed = true;
    } catch {
      if (performance.now() >= deadline) throw new Error(timeout());
      throw new Error(
        worker
          ? "Antigravity worker stopped: unsafe or stale proposal, failed check/test or Git error. Inspect Actions and the working tree, index and HEAD."
          : "Antigravity review rejected: stale revision, attempt or report",
      );
    }
    clearTimeout(timer);
    finishNative(emit, "antigravity", model, worker);
  }
  return {
    signal,
    get alive() {
      return !failure && performance.now() < deadline;
    },
    async ready(workbench) {
      if (!workbench?.submission) throw new Error("Missing scoped native workbench");
      wire = workbench;
      workerFile = workbench.submission.workerFile;
      const isolated = workbench.submission.isolated;
      worker = !!workerFile || !!isolated?.worker;
      if (isolated) {
        clearTimeout(timer);
        deadline = start + isolatedBudget;
        timer = setTimeout(() => fail(timeout()), deadline - performance.now());
        timer.unref();
        await bounded(isolated.open(deadline));
      }
      const startup = reviewProcess(
        root,
        command,
        {
          acp,
          mcp,
          fail,
          exit(success) {
            if (!closing || !success)
              fail(
                "Antigravity exited unexpectedly. Check the agy installation, sandbox and login.",
              );
            exited.resolve();
          },
        },
        signal,
        isolated?.access,
        isolated?.cli,
      ).then(async (process) => {
        peer = process;
        if (signal.aborted) await dispose();
      });
      await bounded(startup);
      signal.throwIfAborted();
      requireValue(
        Type.Object({ protocolVersion: Type.Literal(1) }),
        await request("initialize", { protocolVersion: 1, clientCapabilities: {} }),
      );
      const created = requireValue(
        Type.Object({ sessionId: key }),
        await request("session/new", {
          cwd: command ? peer.cwd : "/review",
          mcpServers: [peer.mcpServer],
        }),
      );
      sessionId = created.sessionId;
      const set = (configId: string, value: string) =>
        request("session/set_config_option", { sessionId, configId, value });
      verify(await set("model", model), { model });
      settingEffort = true;
      verify(await set("thought_level", expected.thought_level), expected);
      confirmed = true;
      return nativeState(
        "antigravity",
        model,
        "low",
        isolated?.binding ?? workbench.submission.turn,
        sessionId,
      );
    },
    async prompt({ text }) {
      if (
        prompted ||
        !confirmed ||
        !wire.submission ||
        !text.includes(`Turn: ${wire.submission.turn}\n`)
      )
        throw new Error("Wrong Antigravity stage turn");
      await wire.submission.isolated?.check();
      wire.submission.requireCurrent();
      prompted = true;
      emit({ kind: "started" });
      emit({
        kind: "stream",
        message: {
          role: "assistant",
          content: [{ type: "text", text: worker ? "Implementing " : "Reviewing " }],
        },
      });
      if (wire.submission.isolated) text = `Read the project-wiki skill at ${skill}.\n${text}`;
      void finish(request("session/prompt", { sessionId, prompt: [{ type: "text", text }] })).catch(
        (error) => fail((error as Error).message),
      );
      return "started";
    },
    async cancel() {
      fail("Antigravity stage cancelled");
      await disposed;
    },
    async stop() {
      clearTimeout(timer);
      if (!completed) fail("Antigravity stage stopped");
      await disposed;
      if (!failure) emit({ kind: "exit", reason: "Stopped" });
    },
  };
}

export function antigravity(root: string, command?: ReviewCommand): Runtime {
  return {
    id: "antigravity",
    capabilities: ["mcp"],
    async launch({ defaults }, emit) {
      if (defaults.provider !== "antigravity" || !defaults.modelId || defaults.thinking !== "low")
        throw new Error("Expected a pinned Antigravity model and low effort");
      return session(defaults.modelId, root, command, emit);
    },
    async history(ref, purpose) {
      const id = reference.exec(ref)?.[1];
      if (!id || purpose === "resume" || purpose === "fork")
        throw new Error("Cannot resume an Antigravity stage");
      return {
        messages: [],
        branch: [],
        model: { provider: "antigravity", id },
        thinkingLevel: "low",
      };
    },
  };
}
