import { TextDecoder } from "node:util";
import {
  MessagingReceipt,
  MessagingReplies,
  MessagingReplyPage,
  MessagingRetryKey,
  MessagingSender,
  MessagingStatus,
  MessagingSubmit,
  parse,
  parseJsonBody,
} from "@pi-spore/shared";
import type { Static, TSchema } from "typebox";
import { Agent } from "undici";

export const MESSAGING_USAGE = `Usage: pi-spore messaging <command> [options]
  submit  --retry-key <key> [--from <name>] [--port <port>]
  status  [--port <port>]
  replies [--port <port>]

Read one JSON object from stdin and print one validated JSON response.
Use the enabled loopback listener (default port 7431). All local clients share replies
per project. --from is unverified display text only. Retry with the same key and body.`;

const MAX_INPUT_BYTES = 64 * 1024;
const DEFAULT_PORT = 7431;

export interface MessagingDeps {
  fetch: typeof fetch;
  out: (line: string) => void;
  err: (line: string) => void;
  readStdin?: () => Promise<string>;
}

class MessagingError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
  }
}

const usageError = (message: string) => new MessagingError(`${message}\n\n${MESSAGING_USAGE}`, 2);

/** Reads stdin without decoding invalid UTF-8 into replacement characters. */
export async function readStandardInput(): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_INPUT_BYTES) throw new Error("Messaging input is too large");
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

type Command = "submit" | "status" | "replies";

interface Options {
  command: Command;
  from?: string;
  port: number;
  retryKey?: string;
}

function commandOf(value: string | undefined): Command | undefined {
  return value === "submit" || value === "status" || value === "replies" ? value : undefined;
}

function parsePort(value: string | undefined): number {
  if (value === undefined) return DEFAULT_PORT;
  if (!/^[0-9]+$/.test(value)) throw usageError("Messaging port must be a number from 1 to 65535");
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw usageError("Messaging port must be a number from 1 to 65535");
  return port;
}

function parseRetryKey(value: string | undefined): string {
  try {
    return parse(MessagingRetryKey, value, "messaging retry key");
  } catch {
    throw new MessagingError("A valid messaging retry key is required", 2);
  }
}

function parseCommand(args: readonly string[]): Options | "help" {
  const [name, ...rest] = args;
  if (name === "help" || name === "--help" || name === "-h") return "help";
  const command = commandOf(name);
  if (!command) throw usageError("Unknown messaging command");

  let from: string | undefined;
  let port: string | undefined;
  let retryKey: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (arg === "--help" || arg === "-h") return "help";
    if (!arg.startsWith("--"))
      throw usageError(`messaging ${command} takes no positional arguments`);
    const option = arg.slice(2);
    const known =
      option === "port" || (command === "submit" && (option === "retry-key" || option === "from"));
    if (!known) throw usageError("Unknown messaging option");
    const value = rest[++i];
    if (value === undefined) throw usageError(`--${option} needs a value`);
    if (option === "from") {
      if (from !== undefined) throw usageError("--from may be given once");
      try {
        from = parse(MessagingSender, value, "sender");
      } catch {
        throw usageError("--from needs a nonblank name of at most 100 characters");
      }
    } else if (option === "port") {
      if (port !== undefined) throw usageError("--port may be given once");
      port = value;
    } else {
      if (retryKey !== undefined) throw usageError("--retry-key may be given once");
      retryKey = value;
    }
  }
  if (command === "submit" && retryKey === undefined)
    throw usageError("submit requires --retry-key <key>");
  return {
    command,
    ...(from !== undefined ? { from } : {}),
    port: parsePort(port),
    ...(command === "submit" ? { retryKey: parseRetryKey(retryKey) } : {}),
  };
}

async function input(deps: MessagingDeps): Promise<string> {
  try {
    const text = await (deps.readStdin ?? readStandardInput)();
    return text;
  } catch {
    throw new MessagingError("Could not read a valid messaging JSON request", 2);
  }
}

function request<S extends TSchema>(schema: S, text: string): Static<S> {
  try {
    return parseJsonBody(schema, text, "messaging request");
  } catch {
    throw new MessagingError("Invalid messaging JSON request", 2);
  }
}

async function discard(response: Response): Promise<void> {
  if (response.body) await response.body.cancel().catch(() => undefined);
}

async function send<S extends TSchema>(
  deps: MessagingDeps,
  command: Command,
  port: number,
  schema: S,
  body: unknown,
  retryKey?: string,
): Promise<Static<S>> {
  // An explicit agent keeps environment proxy settings out of this loopback request.
  const dispatcher = new Agent();
  try {
    const headers: Record<string, string> = {
      host: `127.0.0.1:${port}`,
      "content-type": "application/json",
      ...(retryKey === undefined ? {} : { "idempotency-key": retryKey }),
    };
    let response: Response;
    try {
      response = await deps.fetch(new URL(`http://127.0.0.1:${port}/${command}`), {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "manual",
        // Node's global fetch types use a separate Undici declaration package.
        dispatcher: dispatcher as unknown as NonNullable<RequestInit["dispatcher"]>,
      });
    } catch {
      throw new MessagingError("Messaging listener is unreachable", 1);
    }
    if (response.status >= 300 && response.status < 400) {
      await discard(response);
      throw new MessagingError("Messaging listener redirected the request", 1);
    }
    if (!response.ok) {
      await discard(response);
      throw new MessagingError(`Messaging listener answered HTTP ${response.status}`, 1);
    }

    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new MessagingError("Could not read the messaging listener response", 1);
    }
    try {
      return parseJsonBody(schema, text, "messaging response");
    } catch {
      throw new MessagingError("Messaging listener returned an invalid JSON response", 1);
    }
  } finally {
    await dispatcher.close().catch(() => undefined);
  }
}

async function execute(deps: MessagingDeps, options: Options): Promise<void> {
  const text = await input(deps);
  const { command, port } = options;

  const inputSchema =
    command === "submit"
      ? MessagingSubmit
      : command === "status"
        ? MessagingStatus
        : MessagingReplies;
  const outputSchema = command === "replies" ? MessagingReplyPage : MessagingReceipt;
  const body = { ...request(inputSchema, text), from: options.from };
  const result = await send(deps, command, port, outputSchema, body, options.retryKey);
  deps.out(JSON.stringify(result));
}

/** Runs only the messaging command, without resolving the desktop URL or token. */
export async function messagingCommand(
  args: readonly string[],
  deps: MessagingDeps,
): Promise<number> {
  try {
    const options = parseCommand(args);
    if (options === "help") {
      deps.out(MESSAGING_USAGE);
      return 0;
    }
    await execute(deps, options);
    return 0;
  } catch (error) {
    if (error instanceof MessagingError) {
      deps.err(error.message);
      return error.code;
    }
    deps.err("Messaging command failed");
    return 1;
  }
}
