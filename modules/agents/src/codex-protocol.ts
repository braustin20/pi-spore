import { isDeepStrictEqual } from "node:util";
import type { NativeEffort } from "@pi-spore/shared";
import Type, { type Static, type TSchema } from "typebox";
import { Check } from "typebox/value";
import { version } from "./codex-process.js";
import type { Emit } from "./runtime.js";

export class ProtocolError extends Error {}
export function expect<S extends TSchema>(
  schema: S,
  value: unknown,
  reason = "Unexpected Codex protocol message",
): Static<S> {
  if (!Check(schema, value)) throw new ProtocolError(reason);
  return value;
}
export const key = Type.String({ minLength: 1, maxLength: 256 });
const object = Type.Record(Type.String(), Type.Unknown());
const empty = Type.Array(Type.Unknown(), { maxItems: 0 });
export const envelope = Type.Object(
  {
    id: Type.Optional(
      Type.Union([key, Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })]),
    ),
    method: Type.Optional(key),
    params: Type.Optional(object),
    result: Type.Optional(Type.Unknown()),
    error: Type.Optional(Type.Object({ code: Type.Integer(), message: Type.String() })),
    emittedAtMs: Type.Optional(Type.Integer()),
  },
  { additionalProperties: false },
);
export const catalog = Type.Object({
  data: Type.Array(
    Type.Object({
      id: key,
      model: key,
      hidden: Type.Boolean(),
      supportedReasoningEfforts: Type.Array(Type.Object({ reasoningEffort: key })),
    }),
    { maxItems: 256 },
  ),
  nextCursor: Type.Optional(
    Type.Union([Type.Null(), Type.String({ minLength: 1, maxLength: 4096 })]),
  ),
});
export const policy = {
  cwd: "/review",
  modelProvider: "openai",
  approvalPolicy: "never",
  approvalsReviewer: "user",
};
const settings = {
  cwd: Type.Literal("/review"),
  modelProvider: Type.Literal("openai"),
  model: key,
  approvalPolicy: Type.Literal("never"),
  approvalsReviewer: Type.Literal("user"),
  serviceTier: Type.Optional(Type.Union([Type.Null(), Type.Literal("default")])),
};
const sandbox = Type.Object(
  { type: Type.Literal("readOnly"), networkAccess: Type.Optional(Type.Literal(false)) },
  { additionalProperties: false },
);
const status = Type.Object({
  type: Type.String({ enum: ["idle", "active", "notLoaded"] }),
  activeFlags: Type.Optional(empty),
});
const thread = Type.Object({
  status,
  id: key,
  sessionId: key,
  cliVersion: Type.Literal(version),
  ephemeral: Type.Literal(true),
  cwd: settings.cwd,
  modelProvider: settings.modelProvider,
  model: Type.Optional(Type.Union([key, Type.Null()])),
  reasoningEffort: Type.Optional(Type.Union([key, Type.Null()])),
  forkedFromId: Type.Optional(Type.Null()),
  parentThreadId: Type.Optional(Type.Null()),
  turns: empty,
});
const started = Type.Object({
  ...settings,
  reasoningEffort: key,
  sandbox,
  thread,
  instructionSources: Type.Optional(empty),
});
const item = Type.Object({
  id: key,
  type: Type.Union([
    Type.Literal("agentMessage"),
    Type.Literal("reasoning"),
    Type.Literal("userMessage"),
    Type.Literal("dynamicToolCall"),
  ]),
});
const turn = Type.Object({
  id: key,
  status: key,
  error: Type.Optional(Type.Null()),
  items: Type.Array(item, { maxItems: 256 }),
});
const answer = Type.Object({
  text: Type.String({ maxLength: 512 * 1024 }),
  phase: Type.Optional(
    Type.Union([
      Type.Null(),
      Type.Literal("commentary"),
      Type.Literal("partial_answer"),
      Type.Literal("final_answer"),
    ]),
  ),
  delivery: Type.Optional(Type.Null()),
  questions: Type.Optional(Type.Union([Type.Null(), empty])),
});

// Responses and notifications can interleave, including in the same stdout chunk.
export function conversation(model: string, effort: NativeEffort, emit: Emit) {
  let threadId: string | undefined;
  let sessionId: string | undefined;
  let turnId: string | undefined;
  let threadStarted = false;
  let turnStarted = false;
  let completed = false;
  let final: { id: string; text: string } | undefined;
  const items = new Map<string, { type: string; done: boolean }>();
  const dynamic = Type.Object({
    namespace: Type.Null(),
    tool: Type.Literal("workspace"),
    arguments: object,
  });
  let active: { id: string; args: unknown; state: "new" | "running" | "sent" } | undefined;
  let isolated = false;
  const done = Promise.withResolvers<string>();
  const mismatch = "Codex did not confirm the pinned model, effort or isolation settings";
  function bindThread(value: Static<typeof thread>) {
    if (
      (threadId && value.id !== threadId) ||
      (sessionId && value.sessionId !== sessionId) ||
      (value.model != null && value.model !== model) ||
      (value.reasoningEffort != null && value.reasoningEffort !== effort)
    )
      throw new ProtocolError(mismatch);
    threadId = value.id;
    sessionId = value.sessionId;
  }
  function bindTurn(value: Static<typeof turn>) {
    if ((turnId && value.id !== turnId) || value.status !== "inProgress" || value.items.length)
      throw new ProtocolError("Invalid Codex turn start");
    turnId = value.id;
  }
  function notify(method: string, params: unknown, starting: boolean, prompted: boolean) {
    if (method === "account/updated") {
      expect(
        Type.Object({ authMode: Type.Literal("chatgpt") }),
        params,
        "Codex login changed or expired",
      );
      return;
    }
    if (method === "thread/started" && starting && !threadStarted && !turnStarted) {
      bindThread(expect(Type.Object({ thread }), params).thread);
      threadStarted = true;
      return;
    }
    if (method === "model/rerouted") throw new ProtocolError(mismatch);
    if (!threadId || expect(Type.Object({ threadId: key }), params).threadId !== threadId)
      throw new ProtocolError("Unsupported Codex notification or wrong thread");
    if (method === "thread/settings/updated") {
      const { threadSettings: current } = expect(
        Type.Object({
          threadSettings: Type.Object({
            ...settings,
            effort: key,
            sandboxPolicy: sandbox,
          }),
        }),
        params,
        mismatch,
      );
      if (current.model !== model || current.effort !== effort) throw new ProtocolError(mismatch);
      return;
    }
    if (method === "thread/status/changed") {
      expect(Type.Object({ status }), params);
      return;
    }
    if (!prompted || completed) throw new ProtocolError("Unexpected or late Codex event");
    if (method === "turn/started" && !turnStarted) {
      bindTurn(expect(Type.Object({ turn }), params).turn);
      turnStarted = true;
      return;
    }
    if (!turnStarted || !turnId) throw new ProtocolError("Missing Codex turn start");
    if (method === "turn/completed") {
      const result = expect(Type.Object({ turn }), params).turn;
      if (
        result.id !== turnId ||
        result.status !== "completed" ||
        !final ||
        active ||
        [...items.values()].some((v) => !v.done)
      )
        throw new ProtocolError("Codex did not complete with one final report");
      // The completion normally carries no items. Reject any conflicting snapshot.
      const seen = new Set<string>();
      for (const entry of result.items) {
        if (
          seen.has(entry.id) ||
          items.get(entry.id)?.type !== entry.type ||
          (entry.type === "agentMessage" &&
            (entry.id !== final.id || expect(answer, entry).text !== final.text))
        )
          throw new ProtocolError("Inconsistent Codex turn items");
        seen.add(entry.id);
      }
      completed = true;
      done.resolve(final.text);
      return;
    }
    if (expect(Type.Object({ turnId: key }), params).turnId !== turnId || final)
      throw new ProtocolError("Wrong or finished Codex turn");
    if (method === "item/started" || method === "item/completed") {
      const value = expect(Type.Object({ item }), params, "Unsupported Codex tool or item").item;
      const prior = items.get(value.id);
      if (method === "item/started") {
        if (prior || items.size >= 256)
          throw new ProtocolError("Duplicate or excessive Codex item");
        if (value.type === "dynamicToolCall") {
          if (!isolated || active) throw new ProtocolError("Unsupported Codex tool or item");
          const call = expect(dynamic, value);
          expect(Type.Object({ status: Type.Literal("inProgress") }), value);
          active = { id: value.id, args: call.arguments, state: "new" };
        }
        items.set(value.id, { type: value.type, done: false });
        return;
      }
      if (!prior || prior.type !== value.type || prior.done)
        throw new ProtocolError("Unexpected Codex item completion");
      if (value.type === "dynamicToolCall") {
        const call = expect(dynamic, value);
        expect(
          Type.Object({ status: Type.Literal("completed"), success: Type.Literal(true) }),
          value,
        );
        if (
          active?.state !== "sent" ||
          active.id !== value.id ||
          !isDeepStrictEqual(active.args, call.arguments)
        )
          throw new ProtocolError("Uncorrelated Codex workspace completion");
        active = undefined;
      }
      prior.done = true;
      if (value.type === "agentMessage") {
        const message = expect(answer, value);
        if (message.phase == null || message.phase === "final_answer")
          final = { id: value.id, text: message.text };
      }
      return;
    }
    const { itemId } = expect(Type.Object({ itemId: key }), params);
    const current = items.get(itemId);
    if (!current || current.done) throw new ProtocolError("Unexpected Codex delta");
    if (method === "item/agentMessage/delta" && current.type === "agentMessage") {
      expect(Type.Object({ delta: Type.String() }), params);
      emit({ kind: "text", chunk: "·" });
      return;
    }
    if (current.type === "reasoning") {
      if (method === "item/reasoning/summaryPartAdded") {
        expect(Type.Object({ summaryIndex: Type.Integer() }), params);
        return;
      }
      if (method === "item/reasoning/textDelta" || method === "item/reasoning/summaryTextDelta") {
        expect(Type.Object({ delta: Type.String() }), params);
        return;
      }
    }
    throw new ProtocolError("Unsupported Codex operation");
  }
  return {
    notify,
    enableWorkspace() {
      isolated = true;
    },
    workspace(params: unknown) {
      const call = expect(
        Type.Object(
          { ...dynamic.properties, threadId: key, turnId: key, callId: key },
          { additionalProperties: false },
        ),
        params,
      );
      if (
        !isolated ||
        final ||
        completed ||
        !turnStarted ||
        !threadId ||
        call.threadId !== threadId ||
        call.turnId !== turnId ||
        active?.id !== call.callId ||
        active.state !== "new" ||
        !isDeepStrictEqual(active.args, call.arguments)
      )
        throw new ProtocolError("Unexpected Codex workspace request");
      active.state = "running";
      const item = active;
      return {
        args: call.arguments,
        sent() {
          item.state = "sent";
        },
      };
    },
    result: done.promise,
    confirmThread(value: unknown) {
      const response = expect(started, value, mismatch);
      if (response.model !== model || response.reasoningEffort !== effort)
        throw new ProtocolError(mismatch);
      bindThread(response.thread);
      return response.thread;
    },
    confirmTurn(value: unknown) {
      bindTurn(expect(Type.Object({ turn }), value).turn);
    },
    interrupt() {
      return !completed && threadId && turnId ? { threadId, turnId } : undefined;
    },
  };
}
