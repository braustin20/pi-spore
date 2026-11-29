/**
 * Types for the fake OpenAI-compatible model server in `fake-model-server.mjs`. The knobs map the failures a real
 * provider can answer with; a test sets them before it probes.
 */

export interface FakeModelServerOptions {
  /** The key every model path needs as `Authorization: Bearer <key>`; undefined means the fake needs no key. */
  key?: string;
}

export interface FakeModelServerKnobs {
  /** The ids `GET /v1/models` lists. */
  models: string[];
  /** The status of `GET /health`. */
  healthStatus: number;
  /** A URL that `GET /v1/models` answers with a 302, so a client that follows sends the key there. */
  redirect: string | undefined;
  /** The status of a streaming request, for a gateway that refuses to generate. */
  streamStatus: number;
  /** The status of a tool request, for a gateway that refuses the call. */
  toolStatus: number;
  /** A streaming request answers 200 with a plain body and no deltas, in either dialect. */
  noStream: boolean;
  /** The tool call's arguments are not valid JSON. */
  brokenToolArgs: boolean;
  /** The exact arguments string, for a call that is JSON but holds no integers. */
  toolArgs: string | undefined;
  /** The name of the tool call. */
  toolName: string | undefined;
  /** The tool call's name is the `Authorization` header the fake received. */
  toolNameEchoesAuth: boolean;
  /** A tool request answers a plain message with no tool call. */
  noToolCall: boolean;
  /** Every answer carries the `Authorization` header it received as `_auth`. */
  echoAuth: boolean;
  /** Answer nothing, so the client's own timeout ends the request. */
  hold: boolean;
  /** The count a stream reports, or undefined when it never says what it spent. */
  outputTokens: number | undefined;
  /** A filler field of this many bytes on the model list answer, for a client that caps what it reads. */
  padBytes: number | undefined;
}

export interface FakeRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  raw: string;
}

export interface FakeModelServer {
  /** The base URL, such as `http://127.0.0.1:54321`. */
  url: string;
  /** The knobs, settable before a probe; they are read per request. */
  options: FakeModelServerKnobs;
  /** Every request it got, oldest first. */
  requests: FakeRequest[];
  /** The bodies of the model requests, oldest first. Health is a GET with no body, so it is left out. */
  bodies: () => Record<string, unknown>[];
  close: () => Promise<void>;
}

export declare function startFakeModelServer(
  options?: FakeModelServerOptions,
): Promise<FakeModelServer>;
