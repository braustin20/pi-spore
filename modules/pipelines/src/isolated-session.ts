import { createHash } from "node:crypto";
import type { Actions } from "@pi-spore/mod-actions/server";
import {
  CodingReport,
  containsCredentialPattern,
  type PipelineStage,
  type TestProof,
  workspaceTool,
} from "@pi-spore/shared";
import Type from "typebox";
import { Check } from "typebox/value";
import { context7Docs } from "./context7.js";
import type { isolatedInput } from "./isolated-input.js";
import type { WorkerAttempt } from "./native-worker.js";

const refused = () => new Error("Invalid, unavailable or stale native stage operation");
const maxPage = 16384;
function page(value: string, start = 0) {
  if (start > value.length) throw refused();
  let end = start + maxPage;
  if (!value.slice(start, end).isWellFormed()) end--;
  return JSON.stringify({
    text: value.slice(start, end),
    ...(end < value.length && { next: end }),
  });
}

export function isolatedSession(
  input: Awaited<ReturnType<typeof isolatedInput>>,
  attempt: WorkerAttempt,
  stage: PipelineStage,
  actions: Actions,
  workspaceId: string,
  options: {
    turn: string;
    bugFix: boolean;
    ask(question: string): Promise<string>;
    check(): Promise<void>;
    saveProof(path: string, text: string): Promise<void>;
    settle(tests: TestProof[], summary: string): Promise<() => void>;
  },
) {
  const worker = stage.role === "worker";
  const schema = workspaceTool(worker, stage);
  let docs: string | undefined;
  const { files, edits, editor } = input;
  let busy = false,
    closed = false,
    calls = 0,
    output = 0,
    commands = 0,
    questions = 0;
  let failed: string | undefined;
  const check = async () => {
    attempt.current();
    await options.check();
    await input.revalidate();
    attempt.current();
  };
  async function run(name: string) {
    const definition = input.checks.find((item) => item.name === name);
    if (!worker || !definition || ++commands > 32) throw refused();
    if (editor?.active) {
      await editor.close();
      await check();
    }
    const started = await actions.start(workspaceId, name, "pipeline", {
      ...(!input.workspace && { isolated: input.actionFiles() }),
      ...(input.npmPin && { npmPin: input.npmPin }),
      expectedHash: definition.hash,
      signal: attempt.signal,
      requireCurrent: attempt.current,
      checkGate: check,
    });
    const result = await actions.wait(started.id);
    await check();
    if (
      result.exitCode === undefined ||
      result.error ||
      result.signal ||
      !["succeeded", "failed"].includes(result.status)
    )
      throw refused();
    const { text, start } = await actions.readLog(result.id, undefined);
    if (containsCredentialPattern(text)) throw refused();
    const tree = createHash("sha256")
      .update(input.workspace ? input.head : input.npmPin ? input.head + input.npmPin : "")
      .update(JSON.stringify([...files].sort(([a], [b]) => a.localeCompare(b))))
      .digest("hex");
    const log = `${name} ${result.id} (snapshot ${tree}) exit ${result.exitCode}\n${start ? "[tail]\n" : ""}${text}`;
    if (name === "test" && result.exitCode !== 0) failed = log;
    return { log, ok: result.exitCode === 0 };
  }
  const invoke = async (value: unknown) => {
    if (!Check(schema, value) || containsCredentialPattern(JSON.stringify(value))) throw refused();
    await check();
    const { op, path, offset, query } = value;
    switch (op) {
      case "unity_open":
      case "unity_close":
      case "unity_tools":
        if (!editor || Object.keys(value).length !== 1) throw refused();
        if (op === "unity_tools") return page(editor.save(await editor.tools()));
        if (op === "unity_open") await editor.start();
        else await editor.close();
        return op === "unity_open" ? "Worker editor open" : "Worker editor closed";
      case "unity_call":
        if (
          !editor ||
          typeof value.tool !== "string" ||
          (value.arguments !== undefined &&
            !Check(Type.Record(Type.String(), Type.Unknown()), value.arguments)) ||
          Object.keys(value).some((key) => !["op", "tool", "arguments"].includes(key))
        )
          throw refused();
        return page(editor.save(await editor.call(value.tool, value.arguments ?? {})));
      case "unity_result":
        if (!editor || Object.keys(value).some((key) => key !== "op" && key !== "offset"))
          throw refused();
        return page(editor.result(), offset);
      case "context7":
        if (
          !stage.context7 ||
          !input.workspace ||
          Object.keys(value).some((key) => key !== "op" && key !== "offset")
        )
          throw refused();
        docs ??= await context7Docs(stage.context7, attempt.signal);
        return page(docs, offset);
      case "list":
        return page(
          [...files.keys()]
            .filter((name) => name.startsWith(path ?? ""))
            .sort()
            .join("\n"),
          offset,
        );
      case "git":
        return page(JSON.stringify({ ...input.revision, proposed: [...edits] }), offset);
      case "read": {
        const text = path && files.get(path);
        if (text !== undefined) return page(text, offset);
        break;
      }
      case "search": {
        if (!query) throw refused();
        let results = "";
        for (const [name, text] of files) {
          if (path && !name.startsWith(path)) continue;
          let from = 0;
          while (true) {
            const at = text.indexOf(query, from);
            if (at < 0) break;
            results += `${name}:${at}: ${text.slice(at, at + 160)}\n`;
            if (results.length > 1048576) return page(`${results}[refine query]`, offset);
            from = at + query.length;
          }
        }
        return page(results, offset);
      }
      case "write":
      case "delete": {
        if (!path) throw refused();
        if (op === "delete") await input.edit(path);
        else if (typeof value.text === "string") await input.edit(path, value.text);
        else throw refused();
        return input.workspace ? "Updated assigned checkout" : "Updated isolated proposal";
      }
      case "ask":
        if (typeof value.question === "string" && ++questions <= 8)
          return options.ask(value.question);
        break;
      case "run":
        if (value.action === "check" || value.action === "test")
          return JSON.stringify(await run(value.action));
        break;
    }
    throw refused();
  };
  return {
    check,
    async operate(value: unknown) {
      if (closed || busy || ++calls > 512) throw refused();
      busy = true;
      try {
        const result = await invoke(value);
        await check();
        output += Buffer.byteLength(result);
        const vetted =
          input.npmPin && Check(schema, value) && (value.op === "read" || value.op === "search");
        if (output > 16 * 1024 * 1024 || (!vetted && containsCredentialPattern(result)))
          throw refused();
        return result;
      } catch (error) {
        closed = true;
        await editor?.close();
        if (editor) throw refused();
        throw error;
      } finally {
        busy = false;
      }
    },
    async prepare(report: CodingReport) {
      if (
        !worker ||
        closed ||
        busy ||
        !edits.size ||
        !Check(CodingReport, report) ||
        options.turn !== report.turn ||
        containsCredentialPattern(JSON.stringify(report))
      )
        throw refused();
      closed = true;
      const proof = report.tests.some((test) => test.regression);
      if ((proof && !failed) || (options.bugFix && !proof)) throw refused();
      await check();
      if (!(await run("check")).ok) throw refused();
      const final = await run("test");
      if (!final.ok) throw refused();
      const path = `pipelines/${attempt.runId}/regression-${report.turn}.md`;
      if (proof) {
        await options.saveProof(path, `Before\n${failed}\n\nAfter\n${final.log}`);
        await check();
      }
      return options.settle(
        report.tests.map(({ name, regression }) =>
          regression ? { name, regression, proof: path } : { name },
        ),
        report.summary,
      );
    },
  };
}
