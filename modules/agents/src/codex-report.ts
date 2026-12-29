import {
  CodingReport,
  containsCredentialPattern,
  NativeReviewReport,
  NativeWorkerReport,
} from "@pi-spore/shared";
import Type from "typebox";
import { Check } from "typebox/value";
import type { Workbench } from "./contract.js";

// The structured-output subset needs closed objects, all properties required and no string bounds.
const closed = { additionalProperties: false };
const text = Type.String();
const header = { turn: text, summary: text };
export const implementation = Type.Object(
  { ...header, tests: Type.Array(Type.Object({ name: text, regression: Type.Boolean() }, closed)) },
  closed,
);
export const proposal = Type.Object(
  {
    ...header,
    path: text,
    text,
    tests: Type.Array(Type.Object({ name: text }, closed)),
  },
  closed,
);
export const review = Type.Object(
  {
    ...header,
    verdict: Type.String({ enum: ["approve", "revise"] }),
    findings: Type.Array(
      Type.Object(
        {
          severity: Type.String({ enum: ["blocking", "important", "minor"] }),
          title: text,
          detail: text,
          file: Type.Union([text, Type.Null()]),
          line: Type.Union([Type.Integer(), Type.Null()]),
        },
        closed,
      ),
    ),
  },
  closed,
);

export function report(text: string, scope: NonNullable<Workbench["submission"]>) {
  const value: unknown = JSON.parse(text);
  if (containsCredentialPattern(JSON.stringify(value))) throw new Error();
  if (scope.isolated?.worker) {
    if (!Check(CodingReport, value) || value.turn !== scope.turn) throw new Error();
    return value;
  }
  if (scope.workerFile) {
    if (
      !Check(NativeWorkerReport, value) ||
      value.turn !== scope.turn ||
      value.path !== scope.workerFile ||
      !value.text.isWellFormed() ||
      !value.text.trim() ||
      Buffer.byteLength(value.text) > 65536
    )
      throw new Error();
    return value;
  }
  if (!Check(review, value)) throw new Error();
  const args = {
    ...value,
    findings: value.findings.map(({ file, line, ...finding }) => ({
      ...finding,
      ...(file !== null && { file }),
      ...(line !== null && { line }),
    })),
  };
  if (!Check(NativeReviewReport, args) || args.turn !== scope.turn) throw new Error();
  return args;
}

// The adapter, not the CLI, is the client on this in-process connection.
export async function submit(wire: Workbench, args: ReturnType<typeof report>) {
  const call = async (id: number | undefined, method: string, params: object) => {
    const response = await wire(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    if (id === undefined) return;
    const receipt = Type.Object(
      {
        jsonrpc: Type.Literal("2.0"),
        id: Type.Literal(id),
        result: Type.Object({ isError: Type.Optional(Type.Literal(false)) }),
      },
      closed,
    );
    if (!Check(receipt, JSON.parse(response ?? ""))) throw new Error();
  };
  await call(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "spore", version: "1" },
  });
  await call(undefined, "notifications/initialized", {});
  await call(2, "tools/call", { name: "report", arguments: args });
}
