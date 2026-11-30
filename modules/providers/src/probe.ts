import type { ProviderCheck, ProviderManifest } from "@pi-spore/shared";

/** Enough room for text from a model that reasons first: a tight cap is spent entirely on thinking, so the stream
 * carries no text and the check fails by chance. Matches check 3 of the runbook. */
const STREAM_MAX_TOKENS = 1024;
/** Enough room for one tool call from a model that reasons first: a reasoning model spends a tight cap on thinking
 * and stops with `finish_reason: length` before it emits the call. Matches check 4 of the runbook. */
const TOOL_MAX_TOKENS = 1024;
const TOOL_NAME = "add_numbers";
const TOOL_PROMPT = "Use the add_numbers tool to add 2 and 3. Do not answer in words.";

const TOOL_PARAMETERS = {
  type: "object",
  properties: { a: { type: "integer" }, b: { type: "integer" } },
  required: ["a", "b"],
  additionalProperties: false,
};

export interface ProbeOptions {
  /** The key `secretRef` names, or undefined for `none`. */
  key: string | undefined;
  /** How long one request may wait, headers and body together. */
  timeoutMs: number;
  /** The module clock, for each check's times. */
  now: () => number;
}

export interface ProbeOutcome {
  ok: boolean;
  checks: ProviderCheck[];
}

interface CheckResult {
  ok: boolean;
  detail: string;
}

const pass = (detail: string): CheckResult => ({ ok: true, detail });
const fail = (detail: string): CheckResult => ({ ok: false, detail });

/** Paths go under `endpoint` the way Pi uses `baseUrl`. */
const pathOf = (manifest: ProviderManifest, path: string) =>
  `${manifest.endpoint.replace(/\/+$/, "")}${path}`;

/** No key means no `Authorization` header at all (ADR 0204, decision 3). */
const authHeaders = (key: string | undefined): Record<string, string> =>
  key === undefined ? {} : { authorization: `Bearer ${key}` };

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

const numberOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const firstItem = (value: unknown): Record<string, unknown> =>
  asRecord(Array.isArray(value) ? value[0] : undefined);

const parseJson = (text: string): unknown | undefined => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The largest answer body a check reads. A bigger one fails the check instead of filling memory. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;

/**
 * Why a request did not answer, in pi-spore's own words, with its errno when there is one. Never the error's own
 * text: a header the runtime refused to send comes back quoted in full, key and all.
 */
function reasonOf(error: unknown, timeoutMs: number): string {
  const failure = error as { name?: unknown; code?: unknown; cause?: { code?: unknown } };
  const name = typeof failure?.name === "string" ? failure.name : "";
  if (name === "TimeoutError" || name === "AbortError") return `no answer in ${timeoutMs} ms`;
  const code = [failure?.code, failure?.cause?.code].find(isErrno);
  return code === undefined ? "no answer" : `no answer (${code})`;
}

/** An errno such as ECONNREFUSED, and nothing else: a code is a fixed word, so it cannot carry a value. */
function isErrno(value: unknown): value is string {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{2,29}$/.test(value);
}

interface Answer {
  status: number;
  /** `content-type`, read only to tell an event stream from another body. Its value is never reported. */
  contentType: string;
  body: string;
}

interface Outgoing {
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
}

/**
 * Sends every probe request with the module's timeout and a body cap. A redirect is not followed: a 3xx answer fails
 * the check on its own status, so the key never leaves for a host the manifest did not name. A connection failure, a
 * timeout, or an oversized body comes back as a reason, so the check fails and the probe is still stored.
 */
function createSender(timeoutMs: number) {
  return async function send(
    url: string,
    init: Outgoing,
  ): Promise<{ answer: Answer } | { reason: string }> {
    let response: Response;
    try {
      response = await fetch(url, {
        method: init.method,
        ...(init.headers === undefined ? {} : { headers: init.headers }),
        ...(init.body === undefined ? {} : { body: init.body }),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return { reason: reasonOf(error, timeoutMs) };
    }
    let body: string | undefined;
    try {
      body = await bodyOf(response);
    } catch (error) {
      // A body that stops mid-read is the same failure as a connection that never answered.
      return { reason: reasonOf(error, timeoutMs) };
    }
    if (body === undefined) return { reason: `the answer was more than ${MAX_BODY_BYTES} bytes` };
    return {
      answer: {
        status: response.status,
        contentType: response.headers.get("content-type") ?? "",
        body,
      },
    };
  };
}

/** The answer body as text, or undefined when it is bigger than MAX_BODY_BYTES. */
async function bodyOf(response: Response): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Buffer[] = [];
  let bytes = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done === true) break;
    bytes += next.value.byteLength;
    if (bytes > MAX_BODY_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(Buffer.from(next.value));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The `data:` payloads of an SSE body, in order. `[DONE]` is a sentinel, not a payload. */
function sseData(body: string): string[] {
  const payloads: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const text = line.slice(5).replace(/^ /, "");
    if (text !== "" && text !== "[DONE]") payloads.push(text);
  }
  return payloads;
}

const isEventStream = (answer: Answer) => answer.contentType.split(";")[0] === "text/event-stream";

const completionsDelta = (payload: unknown): string =>
  textOf(asRecord(asRecord(firstItem(asRecord(payload).choices)).delta).content);

const completionsUsage = (payload: unknown): number | undefined =>
  numberOf(asRecord(asRecord(payload).usage).completion_tokens);

const responsesDelta = (payload: unknown): string =>
  asRecord(payload).type === "response.output_text.delta" ? textOf(asRecord(payload).delta) : "";

const responsesUsage = (payload: unknown): number | undefined =>
  asRecord(payload).type === "response.completed"
    ? numberOf(asRecord(asRecord(asRecord(payload).response).usage).output_tokens)
    : undefined;

/** Non-empty text and a token count the endpoint could have spent within the cap it was given. */
function judgeStream(text: string, tokens: number | undefined): CheckResult {
  if (text === "") return fail("the stream carried no text");
  if (tokens === undefined) return fail("the stream carried no output token count");
  if (tokens < 1 || tokens > STREAM_MAX_TOKENS) {
    return fail(`the stream reported ${tokens} output tokens, outside 1 to ${STREAM_MAX_TOKENS}`);
  }
  return pass(`${text.length} characters of text, ${tokens} output tokens`);
}

/**
 * A tool call for `add_numbers` whose arguments are JSON with integer `a` and `b`.
 *
 * A name from the answer is compared and never reported: a provider can answer with the header it was sent, and that
 * header holds the key.
 */
function judgeToolCall(name: string, args: string): CheckResult {
  if (name !== TOOL_NAME) return fail(`the answer holds no ${TOOL_NAME} tool call`);
  const parsed: unknown = parseJson(args);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return fail("the tool call arguments are not a JSON object");
  }
  const fields = parsed as Record<string, unknown>;
  const a = numberOf(fields.a);
  const b = numberOf(fields.b);
  if (a === undefined || b === undefined || !Number.isInteger(a) || !Number.isInteger(b)) {
    return fail("the tool call arguments do not hold integer a and b");
  }
  return pass(`${TOOL_NAME} answered with integer a and b`);
}

const jsonOf = (answer: Answer): unknown => parseJson(answer.body);

interface ToolCall {
  name: string;
  args: string;
}

/** The first tool call of a completions answer: `choices[0].message.tool_calls[0]`. */
function completionsToolCall(answer: Answer): ToolCall | undefined {
  const message = asRecord(firstItem(asRecord(jsonOf(answer)).choices).message);
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  if (calls.length === 0) return undefined;
  const fn = asRecord(asRecord(calls[0]).function);
  return { name: textOf(fn.name), args: textOf(fn.arguments) };
}

/** The first tool call of a responses answer: an output item of type `function_call`. */
function responsesToolCall(answer: Answer): ToolCall | undefined {
  const output = asRecord(jsonOf(answer)).output;
  const items = (Array.isArray(output) ? output : []).map(asRecord);
  const call = items.find((item) => item.type === "function_call");
  return call === undefined ? undefined : { name: textOf(call.name), args: textOf(call.arguments) };
}

/** One check that got no answer, so it can say which request failed. */
const noAnswer = (label: string, reason: string): CheckResult => fail(`${label}: ${reason}`);

const is2xx = (status: number) => status >= 200 && status < 300;

/**
 * Probes the provider a manifest names (ADR 0205, decision 2): the health URL answers 2xx, the model list holds the
 * model, one generation streams with a sane token count, and one tool call comes back with valid arguments. It stops
 * at the first failed check. Every `detail` is pi-spore's own text: no response body, header, error message, or key
 * reaches a detail, a stored row, or a log line.
 */
export async function probeProvider(
  manifest: ProviderManifest,
  options: ProbeOptions,
): Promise<ProbeOutcome> {
  const { key, timeoutMs, now } = options;
  const send = createSender(timeoutMs);
  const auth = authHeaders(key);
  const jsonHeaders = { "content-type": "application/json", ...auth };
  const checks: ProviderCheck[] = [];

  const health = async (): Promise<CheckResult> => {
    const sent = await send(manifest.health.url, { method: "GET" });
    if ("reason" in sent) return noAnswer(`GET ${manifest.health.url}`, sent.reason);
    return is2xx(sent.answer.status)
      ? pass(`GET ${manifest.health.url} answered ${sent.answer.status}`)
      : fail(`GET ${manifest.health.url} answered ${sent.answer.status}, not 2xx`);
  };

  const models = async (): Promise<CheckResult> => {
    const url = pathOf(manifest, "/models");
    const sent = await send(url, { method: "GET", headers: auth });
    if ("reason" in sent) return noAnswer(`GET ${url}`, sent.reason);
    if (!is2xx(sent.answer.status)) return fail(`GET ${url} answered ${sent.answer.status}`);
    const listed = asRecord(jsonOf(sent.answer)).data;
    if (!Array.isArray(listed)) return fail(`GET ${url} answered with no model list`);
    const ids = listed.map((item) => textOf(asRecord(item).id));
    return ids.includes(manifest.model)
      ? pass(`${manifest.model} is in the list of ${ids.length} models`)
      : fail(`${manifest.model} is not in the list of ${ids.length} models`);
  };

  const stream = async (): Promise<CheckResult> => {
    // The schema needs at least one prompt, so this only narrows the type.
    const prompt = manifest.tested.prompts[0];
    if (prompt === undefined) return fail("the manifest names no test prompt");
    const completions = manifest.api === "openai-completions";
    const url = pathOf(manifest, completions ? "/chat/completions" : "/responses");
    const body = completions
      ? {
          model: manifest.model,
          messages: [{ role: "user", content: prompt }],
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: STREAM_MAX_TOKENS,
        }
      : {
          model: manifest.model,
          input: prompt,
          stream: true,
          max_output_tokens: STREAM_MAX_TOKENS,
        };
    const sent = await send(url, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify(body),
    });
    if ("reason" in sent) return noAnswer(`POST ${url}`, sent.reason);
    if (!is2xx(sent.answer.status)) return fail(`POST ${url} answered ${sent.answer.status}`);
    if (!isEventStream(sent.answer)) return fail(`POST ${url} answered with no event stream`);
    let text = "";
    let tokens: number | undefined;
    for (const payload of sseData(sent.answer.body)) {
      const value = parseJson(payload);
      text += completions ? completionsDelta(value) : responsesDelta(value);
      const usage = completions ? completionsUsage(value) : responsesUsage(value);
      if (usage !== undefined) tokens = usage;
    }
    return judgeStream(text, tokens);
  };

  const tool = async (): Promise<CheckResult> => {
    const completions = manifest.api === "openai-completions";
    const url = pathOf(manifest, completions ? "/chat/completions" : "/responses");
    const body = completions
      ? {
          model: manifest.model,
          messages: [{ role: "user", content: TOOL_PROMPT }],
          max_tokens: TOOL_MAX_TOKENS,
          tools: [
            {
              type: "function",
              function: {
                name: TOOL_NAME,
                description: "Add two integers",
                parameters: TOOL_PARAMETERS,
              },
            },
          ],
          tool_choice: "required",
        }
      : {
          model: manifest.model,
          input: TOOL_PROMPT,
          max_output_tokens: TOOL_MAX_TOKENS,
          tools: [
            {
              type: "function",
              name: TOOL_NAME,
              description: "Add two integers",
              parameters: TOOL_PARAMETERS,
            },
          ],
          tool_choice: "required",
        };
    const sent = await send(url, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify(body),
    });
    if ("reason" in sent) return noAnswer(`POST ${url}`, sent.reason);
    if (!is2xx(sent.answer.status)) return fail(`POST ${url} answered ${sent.answer.status}`);
    const call = completions ? completionsToolCall(sent.answer) : responsesToolCall(sent.answer);
    return call === undefined
      ? fail(`POST ${url} answered with no ${TOOL_NAME} tool call`)
      : judgeToolCall(call.name, call.args);
  };

  // The checks in order. The first failure ends the probe, so a failed probe has fewer than four checks.
  for (const [name, run] of [
    ["health", health],
    ["models", models],
    ["stream", stream],
    ["tool", tool],
  ] as const) {
    const startedAt = now();
    const result = await run();
    checks.push({ name, ...result, startedAt, finishedAt: now() });
    if (!result.ok) return { ok: false, checks };
  }
  return { ok: true, checks };
}
