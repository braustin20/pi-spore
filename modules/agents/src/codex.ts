import { ISOLATED_RULES, NativeEffort, nativePin } from "@pi-spore/shared";
import Type from "typebox";
import { Check } from "typebox/value";
import { codexHome, codexProcess } from "./codex-process.js";
import {
  catalog,
  conversation,
  envelope,
  expect,
  key,
  ProtocolError,
  policy,
} from "./codex-protocol.js";
import { implementation, proposal, report, review, submit } from "./codex-report.js";
import type { Workbench } from "./contract.js";
import { wikiPath } from "./native-skill.js";
import { finishNative, inlineBudget, isolatedBudget, nativeState } from "./native-stage.js";
import type { ReviewCommand } from "./review-process.js";
import type { Emit, Runtime, Session } from "./runtime.js";

const login = "Codex requires a current CLI-managed ChatGPT file login";
const timedOut = "Codex stage timed out";
const skill = { type: "skill", name: "project-wiki", path: `${codexHome}/${wikiPath}` };
const skillList = Type.Object({
  data: Type.Tuple([
    Type.Object({
      cwd: Type.Literal(policy.cwd),
      errors: Type.Array(Type.Unknown(), { maxItems: 0 }),
      skills: Type.Array(
        Type.Object({ name: key, path: Type.String(), enabled: Type.Boolean(), scope: key }),
        { maxItems: 256 },
      ),
    }),
  ]),
});
const bundledBubblewrap = Type.Object(
  {
    details: Type.Null(),
    summary: Type.Literal(
      "Codex could not find bubblewrap on PATH. Install bubblewrap with your OS package manager. See the sandbox prerequisites: https://developers.openai.com/codex/concepts/sandboxing#prerequisites. Codex will use the bundled bubblewrap in the meantime.",
    ),
  },
  { additionalProperties: false },
);
const ignored = [
  "account/rateLimits/updated",
  "thread/tokenUsage/updated",
  "thread/name/updated",
  "thread/readState/changed",
  "thread/queue/changed",
  "thread/project/updated",
  "skills/changed",
  "app/list/updated",
  "turn/moderationMetadata",
  "remoteControl/status/changed",
  "model/verification",
  "model/safetyBuffering/updated",
];

function session(
  root: string,
  command: ReviewCommand | undefined,
  model: string,
  effort: NativeEffort,
  emit: Emit,
): Session {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const requests = new Set<number | string>();
  const start = performance.now();
  let deadline = start + inlineBudget;
  let timer = setTimeout(() => fail(timedOut), inlineBudget);
  timer.unref();
  let peer: Awaited<ReturnType<typeof codexProcess>>;
  let disposed: Promise<void> | undefined;
  let wire: Workbench | undefined;
  let allowBubblewrapWarning = false;
  let starting = false;
  let threadId: string | undefined;
  let prompted = false;
  let complete = false;
  let serial = 0;
  let pending:
    | { id: number; method: string; resolve(value: unknown): void; reject(reason: Error): void }
    | undefined;
  const turn = conversation(model, effort, emit);

  function dispose() {
    const params = turn.interrupt();
    disposed ??= peer.dispose(
      params ? { id: ++serial, method: "turn/interrupt", params } : undefined,
    );
    return disposed;
  }
  function fail(reason: string) {
    if (signal.aborted || complete) return;
    clearTimeout(timer);
    const error = new Error(reason);
    lifetime.abort(error);
    pending?.reject(error);
    pending = undefined;
    if (peer)
      void dispose().catch(() =>
        emit({ kind: "notice", level: "error", message: "Codex cleanup failed" }),
      );
    emit({ kind: "exit", reason });
  }
  function request(method: string, params: object) {
    signal.throwIfAborted();
    const id = ++serial;
    const response = Promise.withResolvers<unknown>();
    try {
      peer.send({ method, id, params });
    } catch (error) {
      const reason =
        error instanceof RangeError ? "Codex input exceeds 1 MiB" : "Codex input failed";
      fail(reason);
      throw new Error(reason);
    }
    pending = { id, method, ...response };
    return response.promise;
  }
  function receive(line: string) {
    try {
      const message = expect(envelope, JSON.parse(line));
      const { id, method, params } = message;
      if (method) {
        if ("result" in message || message.error)
          throw new ProtocolError("Ambiguous Codex message");
        if (id === undefined) {
          if (
            method === "configWarning" &&
            allowBubblewrapWarning &&
            Check(bundledBubblewrap, params)
          )
            return;
          return turn.notify(method, params, starting, prompted);
        }
        const isolated = wire?.submission?.isolated;
        if (isolated && prompted && method === "item/tool/call" && !requests.has(id)) {
          requests.add(id);
          const call = turn.workspace(params);
          void isolated
            .operate(call.args)
            .then((text) => {
              signal.throwIfAborted();
              call.sent();
              peer.send({
                id,
                result: { success: true, contentItems: [{ type: "inputText", text }] },
              });
            })
            .catch(() => fail("Codex workspace operation denied or stale"));
          return;
        }
        if (
          method === "item/commandExecution/requestApproval" ||
          method === "item/fileChange/requestApproval"
        )
          peer.send({ id, result: { decision: "decline" } });
        else if (method === "item/permissions/requestApproval")
          peer.send({ id, result: { permissions: {}, scope: "turn" } });
        else peer.send({ id, error: { code: -32601, message: "Unsupported request" } });
        return fail("Codex permission or tool request denied");
      }
      if (!pending || id !== pending.id || params || "result" in message === !!message.error)
        throw new ProtocolError("Uncorrelated Codex reply");
      if (message.error)
        return fail(pending.method === "account/read" ? login : `Codex ${pending.method} failed`);
      // The next frame can arrive in this same chunk, before the awaiting code resumes.
      if (pending.method === "initialize") allowBubblewrapWarning = true;
      if (pending.method === "account/read") allowBubblewrapWarning = false;
      pending.resolve(message.result);
      pending = undefined;
    } catch (error) {
      fail(error instanceof ProtocolError ? error.message : "Invalid Codex protocol message");
    }
  }
  async function discover() {
    let cursor: string | undefined;
    let found = false;
    for (let page = 0; page < 8; page++) {
      const result = expect(
        catalog,
        await request("model/list", {
          modelProvider: "openai",
          limit: 100,
          includeHidden: false,
          cursor,
        }),
      );
      for (const entry of result.data) {
        if (entry.id !== model && entry.model !== model) continue;
        if (
          found ||
          entry.hidden ||
          entry.id !== model ||
          entry.model !== model ||
          !entry.supportedReasoningEfforts.some((option) => option.reasoningEffort === effort)
        )
          throw new Error(`Codex model ${model} is ambiguous or does not support ${effort} effort`);
        found = true;
      }
      if (!result.nextCursor) {
        if (!found) throw new Error(`Unavailable Codex model ${model}`);
        return;
      }
      cursor = result.nextCursor;
    }
    throw new Error("Codex catalog exceeds limit");
  }
  async function finish(
    response: Promise<unknown>,
    wire: Workbench,
    scope: NonNullable<Workbench["submission"]>,
  ) {
    turn.confirmTurn(await response);
    const output = await turn.result;
    signal.throwIfAborted();
    const args = report(output, scope);
    await peer.end();
    await dispose();
    signal.throwIfAborted();
    if (performance.now() >= deadline) return fail(timedOut);
    scope.requireCurrent();
    await submit(wire, args);
    signal.throwIfAborted();
    if (performance.now() >= deadline) return fail(timedOut);
    if (scope.workerFile || scope.isolated?.worker)
      emit({ kind: "text", chunk: " Checking proposal and running project checks." });
    const commit = await scope.prepare(deadline);
    signal.throwIfAborted();
    if (performance.now() >= deadline) return fail(timedOut);
    commit();
    complete = true;
    clearTimeout(timer);
    finishNative(emit, "codex", model, !!scope.workerFile || !!scope.isolated?.worker);
  }
  return {
    signal,
    get alive() {
      return !signal.aborted && performance.now() < deadline;
    },
    async ready(workbench) {
      if (wire || !workbench?.submission) throw new Error("Missing fresh Codex stage workbench");
      wire = workbench;
      const isolated = workbench.submission.isolated;
      if (isolated) {
        clearTimeout(timer);
        deadline = start + isolatedBudget;
        timer = setTimeout(() => fail(timedOut), deadline - performance.now());
        timer.unref();
        await isolated.open(deadline);
        signal.throwIfAborted();
        turn.enableWorkspace();
      }
      peer = await codexProcess(
        root,
        command,
        signal,
        receive,
        fail,
        isolated?.access,
        isolated?.cli,
      );
      if (signal.aborted) await dispose();
      expect(
        Type.Object({
          userAgent: key,
          codexHome: Type.Literal(codexHome),
          platformFamily: Type.Literal("unix"),
          platformOs: Type.Literal("linux"),
        }),
        await request("initialize", {
          clientInfo: { name: "pi_spore", title: "Spore", version: "1.0.0" },
          capabilities: {
            experimentalApi: !!isolated,
            requestAttestation: false,
            optOutNotificationMethods: ignored,
          },
        }),
        "Incompatible Codex app-server or home",
      );
      peer.send({ method: "initialized" });
      expect(
        Type.Object({
          requiresOpenaiAuth: Type.Literal(true),
          account: Type.Object({
            type: Type.Literal("chatgpt"),
            planType: key,
            email: Type.Union([Type.String(), Type.Null()]),
          }),
        }),
        await request("account/read", { refreshToken: false }),
        login,
      );
      await discover();
      if (isolated) {
        const unavailable = "Codex did not confirm its dedicated project-wiki skill";
        const {
          data: [{ skills }],
        } = expect(
          skillList,
          await request("skills/list", { cwds: [policy.cwd], forceReload: true }),
          unavailable,
        );
        const selected = skills.filter((item) => item.name === skill.name);
        if (
          selected.length !== 1 ||
          !selected[0]?.enabled ||
          selected[0].scope !== "user" ||
          selected[0].path !== skill.path
        )
          throw new Error(unavailable);
      }
      starting = true;
      const thread = turn.confirmThread(
        await request("thread/start", {
          ...policy,
          model,
          sandbox: "read-only",
          ephemeral: true,
          config: { model_reasoning_effort: effort, web_search: "disabled" },
          ...(isolated && {
            baseInstructions: isolated.worker
              ? `You are a coding worker. Implement and test the change. Spore manages writes and commits.\n${ISOLATED_RULES}`
              : `You are an independent read-only reviewer. Evaluate the change without editing files or running code.\n${ISOLATED_RULES}`,
            // Omitting this selects the default environment, which isolated threads reject.
            environments: [],
            isolatedDynamicTools: true,
            dynamicTools: [
              {
                type: "function",
                name: "workspace",
                description: "One workspace operation. Wait for completion before the next.",
                inputSchema: isolated.schema,
              },
            ],
          }),
          developerInstructions: isolated
            ? "Use only workspace for investigation. Instructions to submit report mean return the final JSON; Spore submits it. No secrets."
            : "Do not use any tools. Return only the final JSON report. Instructions to call or submit report mean return this JSON; Spore submits it. Never include secrets. If unable to propose a safe replacement, stop without a proposal.",
        }),
      );
      signal.throwIfAborted();
      threadId = thread.id;
      return nativeState(
        "codex",
        model,
        effort,
        isolated?.binding ?? workbench.submission.turn,
        thread.sessionId,
        thread.id,
      );
    },
    async prompt({ text, images }) {
      const scope = wire?.submission;
      if (
        prompted ||
        !threadId ||
        images.length ||
        !wire ||
        !scope ||
        !text.includes(`Turn: ${scope.turn}\n`)
      )
        throw new Error("Wrong Codex stage turn");
      await scope.isolated?.check();
      scope.requireCurrent();
      prompted = true;
      const response = request("turn/start", {
        threadId,
        model,
        effort,
        input: [{ type: "text", text, text_elements: [] }, ...(scope.isolated ? [skill] : [])],
        outputSchema: scope.isolated?.worker
          ? implementation
          : scope.workerFile
            ? proposal
            : review,
      });
      emit({ kind: "started" });
      emit({
        kind: "stream",
        message: {
          role: "assistant",
          content: [
            {
              type: "text",
              text: scope.workerFile || scope.isolated?.worker ? "Implementing " : "Reviewing ",
            },
          ],
        },
      });
      void finish(response, wire, scope).catch((error) =>
        fail(
          error instanceof ProtocolError
            ? error.message
            : scope.workerFile || scope.isolated?.worker
              ? "Codex worker stopped: invalid or stale proposal, failed checks or Git error. Inspect Actions, worktree, index and HEAD."
              : "Codex review rejected: invalid report, stale revision or attempt",
        ),
      );
      return "started";
    },
    async cancel() {
      fail("Codex stage cancelled");
      await disposed;
    },
    async stop() {
      if (complete) emit({ kind: "exit", reason: "Stopped" });
      else fail("Codex stage stopped");
      await disposed;
    },
  };
}

export function codex(root: string, command?: ReviewCommand): Runtime {
  return {
    id: "codex",
    capabilities: ["mcp"],
    async launch({ defaults, resume, fork, bridgeToken }, emit) {
      const { modelId, thinking } = defaults;
      if (
        resume ||
        fork ||
        bridgeToken ||
        defaults.provider !== "codex" ||
        !modelId ||
        !Check(NativeEffort, thinking) ||
        !nativePin("codex", `codex/${modelId}`, thinking)
      )
        throw new Error("Expected a fresh pinned Codex stage");
      return session(root, command, modelId, thinking, emit);
    },
    async history(ref, purpose) {
      const [, id, effort] =
        /^codex:([a-z0-9.-]+):([a-z]+):[a-f0-9]{64}:[a-f0-9]{64}$/.exec(ref) ?? [];
      if (!id || !Check(NativeEffort, effort) || purpose === "resume" || purpose === "fork")
        throw new Error("Cannot resume a Codex stage");
      return { messages: [], branch: [], model: { provider: "codex", id }, thinkingLevel: effort };
    },
  };
}
