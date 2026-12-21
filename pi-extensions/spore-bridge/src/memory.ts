import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  BridgeMemoryReport,
  BridgeMemoryResult,
  MEMORY_GLOBAL_TEXT_LIMIT,
  MemoryId,
  MemoryList,
  MemoryNote,
} from "@pi-spore/shared";
import Type, { type Static } from "typebox";
import { Check } from "typebox/value";
import { StringEnum } from "./cards.js";
import type { BridgeClient, BridgeEnv } from "./client.js";

const strict = { additionalProperties: false } as const;
const Scope = StringEnum(["project", "global"], {
  description: "project: this project's notes; global: preferences for every project",
});
const Nonblank = Type.String({ pattern: "\\S" });
const Version = Type.String({ pattern: "^[0-9a-f]{64}$" });
const GlobalText = Type.String({
  pattern: "\\S",
  maxLength: MEMORY_GLOBAL_TEXT_LIMIT,
  description: "The exact trimmed, single-line user text, at most 500 UTF-16 units",
});
const LessonSource = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("report"),
      runId: MemoryId,
      turnId: MemoryId,
    },
    strict,
  ),
  Type.Object(
    {
      kind: Type.Literal("planner"),
      citation: Nonblank,
      explanation: Nonblank,
    },
    strict,
  ),
]);

const optionalFields = {
  title: Type.Optional(Nonblank),
  body: Type.Optional(Nonblank),
  conditions: Type.Optional(Type.String()),
};
const requestId = Type.Optional(MemoryId);

const ReadParams = Type.Object(
  {
    scope: Type.Optional(Scope),
    id: Type.Optional(MemoryId),
    runId: Type.Optional(MemoryId),
    turnId: Type.Optional(MemoryId),
  },
  strict,
);
const SaveParams = Type.Object(
  {
    scope: Scope,
    ...optionalFields,
    requestId,
    text: Type.Optional(GlobalText),
    source: Type.Optional(LessonSource),
  },
  strict,
);
const CorrectParams = Type.Object(
  {
    scope: Scope,
    id: MemoryId,
    version: Version,
    ...optionalFields,
    requestId,
    text: Type.Optional(GlobalText),
  },
  strict,
);
const ForgetParams = Type.Object(
  {
    scope: Scope,
    id: MemoryId,
    version: Version,
    requestId,
  },
  strict,
);

type ReadParams = Static<typeof ReadParams>;
type SaveParams = Static<typeof SaveParams>;
type CorrectParams = Static<typeof CorrectParams>;
type ForgetParams = Static<typeof ForgetParams>;
type WriteParams = SaveParams | CorrectParams | ForgetParams;
type Note = Static<typeof MemoryNote>;
type MemoryResult = Static<typeof BridgeMemoryResult>;

const text = (value: string) => [{ type: "text" as const, text: value }];
type ToolResult = { content: ReturnType<typeof text>; details: unknown; terminate?: boolean };

function assertId(value: unknown, label: string): string {
  if (typeof value !== "string" || !Check(MemoryId, value)) {
    throw new Error(`${label} must be a 26-character uppercase memory ID`);
  }
  return value;
}

function validateWriteIds(params: WriteParams): void {
  if (params.requestId !== undefined) assertId(params.requestId, "request ID");
  if ("id" in params && params.id !== undefined) assertId(params.id, "memory ID");
  if ("source" in params && params.source?.kind === "report") {
    assertId(params.source.runId, "run ID");
    assertId(params.source.turnId, "turn ID");
  }
}

function noteLine(note: Note): string {
  return `${note.owner.scope}  ${note.id}  ${note.status}  ${note.source.kind}: ${note.source.reference}`;
}

function writeSource(result: MemoryResult, params: WriteParams): string {
  if (!("receipt" in result)) return `approval ${result.approvalId}`;
  if (result.source === "request") {
    return `request ${assertId(params.requestId, "request ID")}`;
  }
  if ("source" in params && params.source?.kind === "report") {
    return `report run ${params.source.runId}, turn ${params.source.turnId}`;
  }
  if ("source" in params && params.source?.kind === "planner") {
    return `planner citation ${params.source.citation}`;
  }
  return result.source;
}

async function change(
  client: BridgeClient,
  toolCallId: string,
  action: "save" | "correct" | "forget",
  params: WriteParams,
  signal: AbortSignal | undefined,
): Promise<ToolResult> {
  validateWriteIds(params);
  const result = await client.call(BridgeMemoryResult, "memory", {
    body: { ...params, action },
    receipt: toolCallId,
    ...(signal ? { signal } : {}),
  });
  if (!("receipt" in result)) {
    return {
      content: text(
        `Memory ${action} ${params.scope}: approval required on Home (approval ${result.approvalId}); ` +
          "not saved by this call. Stop now. An identical replay can refer to an already decided approval.",
      ),
      details: { action, scope: params.scope, approvalId: result.approvalId },
      terminate: true,
    };
  }
  const source = writeSource(result, params);
  return {
    content: text(
      `Memory ${action} ${result.receipt.owner.scope}  ${result.receipt.id}  ${result.status}  ${source}`,
    ),
    details: {
      action,
      scope: result.receipt.owner.scope,
      id: result.receipt.id,
      status: result.status,
      source,
    },
  };
}

const writeGuidelines = [
  "Use the exact server-issued Memory request JSON for a direct instruction; the request ID is one-use and bound to this chat and operation.",
  "The tool call ID is the Idempotency-Key. Surface failures and never retry with a fresh key or bypass consent.",
  "A new Home proposal requires approval and saves nothing; stop the turn after that result.",
];

export function registerMemoryTools(pi: ExtensionAPI, client: BridgeClient, env: BridgeEnv): void {
  if (env.chatKind !== "planner" || env.helper) return;

  pi.registerTool({
    name: "memory_list",
    label: "List memory",
    description:
      "List this project's private memory notes and global preferences with their scope, ID, status, and title. " +
      "Use memory_read for a note's source and body or a targeted worker report.",
    promptSnippet: "List this project's private memory notes and global preferences",
    parameters: Type.Object({}, strict),
    async execute(_toolCallId, _params, signal) {
      const list = await client.call(MemoryList, "memory", {
        ...(signal ? { signal } : {}),
      });
      const lines = list.notes.map(
        (note) => `${note.owner.scope}  ${note.id}  ${note.status}  ${note.title}`,
      );
      if (lines.length === 0) lines.push("No memory notes.");
      for (const error of list.errors) {
        lines.push(
          `error  ${error.owner.scope}  ${error.id ?? "unknown"}  ${error.path}: ${error.problem}`,
        );
      }
      return {
        content: text(lines.join("\n")),
        details: { count: list.notes.length, errors: list.errors.length },
      };
    },
  });

  pi.registerTool({
    name: "memory_read",
    label: "Read memory",
    description:
      "Read one memory note by scope and ID, or one completed worker report by runId and optional turnId. " +
      "Supply either { scope, id } or { runId, turnId? }, never both. No file path is accepted.",
    promptSnippet: "Read a memory note or a targeted completed worker report",
    parameters: ReadParams,
    async execute(_toolCallId, params: ReadParams, signal): Promise<ToolResult> {
      const noteSelected = params.scope !== undefined || params.id !== undefined;
      const reportSelected = params.runId !== undefined || params.turnId !== undefined;
      if (noteSelected === reportSelected) {
        throw new Error("Choose either a memory note { scope, id } or a report { runId, turnId? }");
      }
      if (reportSelected) {
        const runId = assertId(params.runId, "run ID");
        const query =
          params.turnId === undefined
            ? ""
            : `?turnId=${encodeURIComponent(assertId(params.turnId, "turn ID"))}`;
        const report = await client.call(
          BridgeMemoryReport,
          `memory/reports/${encodeURIComponent(runId)}${query}`,
          { ...(signal ? { signal } : {}) },
        );
        return {
          content: text(`Worker report  ${report.runId}  ${report.turnId}\n\n${report.summary}`),
          details: { runId: report.runId, turnId: report.turnId },
        };
      }
      if (params.scope === undefined || params.id === undefined) {
        throw new Error("A memory note read needs both scope and id");
      }
      if (params.scope !== "project" && params.scope !== "global") {
        throw new Error("Memory scope must be project or global");
      }
      const id = assertId(params.id, "memory ID");
      const note = await client.call(
        MemoryNote,
        `memory/${encodeURIComponent(params.scope)}/${encodeURIComponent(id)}`,
        { ...(signal ? { signal } : {}) },
      );
      return {
        content: text(`${noteLine(note)}\n\n${note.body}`),
        details: {
          scope: note.owner.scope,
          id: note.id,
          status: note.status,
          source: note.source.reference,
        },
      };
    },
  });

  pi.registerTool({
    name: "memory_save",
    label: "Save memory",
    description:
      "Request one memory save. Use the server-issued requestId for a direct instruction, exact text for a direct " +
      "global preference, or a project report/planner source for a durable lesson. With neither requestId nor source, " +
      "this files a Home approval and ends the turn; nothing is saved until the user approves.",
    promptSnippet: "Request a memory save or a Home approval",
    promptGuidelines: writeGuidelines,
    parameters: SaveParams,
    async execute(toolCallId, params: SaveParams, signal) {
      return change(client, toolCallId, "save", params, signal);
    },
  });

  pi.registerTool({
    name: "memory_correct",
    label: "Correct memory",
    description:
      "Request correction of one existing note with its current ID and version. Use a direct requestId, or exact " +
      "single-line text for a direct global correction. Without a requestId this files a Home approval and ends the turn.",
    promptSnippet: "Request a version-checked memory correction or Home approval",
    promptGuidelines: writeGuidelines,
    parameters: CorrectParams,
    async execute(toolCallId, params: CorrectParams, signal) {
      return change(client, toolCallId, "correct", params, signal);
    },
  });

  pi.registerTool({
    name: "memory_forget",
    label: "Forget memory",
    description:
      "Request deletion of one existing note with its current ID and version. Use a direct requestId or omit it to " +
      "file a Home approval and end the turn. A declined proposal changes nothing.",
    promptSnippet: "Request a version-checked memory deletion or Home approval",
    promptGuidelines: writeGuidelines,
    parameters: ForgetParams,
    async execute(toolCallId, params: ForgetParams, signal) {
      return change(client, toolCallId, "forget", params, signal);
    },
  });
}
