import { lstatSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { TextDecoder } from "node:util";
import {
  MessagingReceipt,
  MessagingReplies,
  MessagingReplyPage,
  MessagingRetryKey,
  MessagingStatus,
  MessagingSubmit,
  parse,
  parseJsonBody,
} from "@pi-spore/shared";
import type { Static, TSchema } from "typebox";
import { Agent } from "undici";

export const MESSAGING_USAGE = `Usage: pi-spore messaging <command> [options]
  submit  --credential-file <path> --retry-key <key> [--port <port>]
  status  --credential-file <path> [--port <port>]
  replies --credential-file <path> [--port <port>]

Read one JSON object from stdin and print one validated JSON response.
The port defaults to 7431. Submit requires the same retry key and body when retried.`;

const MAX_INPUT_BYTES = 64 * 1024;
const DEFAULT_PORT = 7431;
const ISSUED_CREDENTIAL = /^[A-Za-z0-9_-]{43}$/;

export interface MessagingDeps {
  fetch: typeof fetch;
  out: (line: string) => void;
  err: (line: string) => void;
  resolvePath: (path: string) => string;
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
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk as Buffer);
    size += bytes.length;
    if (size > MAX_INPUT_BYTES) throw new Error("Messaging input is too large");
    chunks.push(bytes);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

type Command = "submit" | "status" | "replies";

interface Options {
  command: Command;
  credentialFile: string;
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

  let credentialFile: string | undefined;
  let port: string | undefined;
  let retryKey: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (arg === "--help" || arg === "-h") return "help";
    if (!arg.startsWith("--"))
      throw usageError(`messaging ${command} takes no positional arguments`);
    const option = arg.slice(2);
    const known =
      option === "credential-file" ||
      option === "port" ||
      (command === "submit" && option === "retry-key");
    if (!known) throw usageError("Unknown messaging option");
    const value = rest[++i];
    if (value === undefined) throw usageError(`--${option} needs a value`);
    if (option === "credential-file") {
      if (credentialFile !== undefined) throw usageError("--credential-file may be given once");
      credentialFile = value;
    } else if (option === "port") {
      if (port !== undefined) throw usageError("--port may be given once");
      port = value;
    } else {
      if (retryKey !== undefined) throw usageError("--retry-key may be given once");
      retryKey = value;
    }
  }
  if (!credentialFile) throw usageError(`${command} requires --credential-file <path>`);
  if (command === "submit" && retryKey === undefined)
    throw usageError("submit requires --retry-key <key>");
  return {
    command,
    credentialFile,
    port: parsePort(port),
    ...(command === "submit" ? { retryKey: parseRetryKey(retryKey) } : {}),
  };
}

function readCredential(path: string): string {
  let file: ReturnType<typeof lstatSync>;
  let folder: ReturnType<typeof lstatSync>;
  try {
    file = lstatSync(path);
    folder = lstatSync(dirname(path));
  } catch {
    throw new MessagingError("Cannot read the messaging credential file", 1);
  }
  if (!file.isFile() || file.isSymbolicLink() || !folder.isDirectory() || folder.isSymbolicLink())
    throw new MessagingError(
      "Messaging credential must be a regular file in a private directory",
      1,
    );
  if ((folder.mode & 0o077) !== 0 || (file.mode & 0o177) !== 0)
    throw new MessagingError("Messaging credential file or its directory is not private", 1);

  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new MessagingError("Cannot read the messaging credential file", 1);
  }
  const bearer = text.trim();
  if (!ISSUED_CREDENTIAL.test(bearer))
    throw new MessagingError("Messaging credential file does not contain an issued credential", 1);
  return bearer;
}

async function input(deps: MessagingDeps): Promise<string> {
  try {
    const text = await (deps.readStdin ?? readStandardInput)();
    if (Buffer.byteLength(text, "utf8") > MAX_INPUT_BYTES) throw new Error("Too large");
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
  bearer: string,
  schema: S,
  body: unknown,
  retryKey?: string,
): Promise<Static<S>> {
  // An explicit agent keeps environment proxy settings out of this loopback request.
  const dispatcher = new Agent();
  try {
    const headers: Record<string, string> = {
      host: `127.0.0.1:${port}`,
      authorization: `Bearer ${bearer}`,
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
  let credentialFile: string;
  try {
    credentialFile = deps.resolvePath(options.credentialFile);
  } catch {
    throw new MessagingError("Cannot resolve the messaging credential file path", 1);
  }
  const bearer = readCredential(credentialFile);
  const text = await input(deps);
  const { command, port } = options;

  if (command === "submit") {
    const body = request(MessagingSubmit, text);
    const result = await send(
      deps,
      command,
      port,
      bearer,
      MessagingReceipt,
      body,
      options.retryKey,
    );
    deps.out(JSON.stringify(result));
    return;
  }
  if (command === "status") {
    const body = request(MessagingStatus, text);
    const result = await send(deps, command, port, bearer, MessagingReceipt, body);
    deps.out(JSON.stringify(result));
    return;
  }
  const body = request(MessagingReplies, text);
  const result = await send(deps, command, port, bearer, MessagingReplyPage, body);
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
