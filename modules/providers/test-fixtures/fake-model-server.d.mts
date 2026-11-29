// Types of the FAKE OpenAI-compatible model server in fake-model-server.mjs. Tests only.
import type { IncomingHttpHeaders } from "node:http";

export interface FakeModelOptions {
  /** The ids `GET /v1/models` lists. */
  models: string[];
  /** The status of `GET /health`. */
  healthStatus: number;
  /** A streaming request answers 200 with a plain body and no deltas. */
  noStream: boolean;
  /** The tool call's arguments are not valid JSON. */
  brokenToolArgs: boolean;
  /** Every answer carries the `Authorization` header it received. */
  echoAuth: boolean;
  /** Answer nothing: the client's own timeout ends the request. */
  hold: boolean;
  /** The output token count a stream reports, or undefined for a stream that reports none. */
  outputTokens: number | undefined;
}

export interface FakeModelRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  raw: string;
}

export interface FakeModelServer {
  /** Origin of the fake, such as `http://127.0.0.1:41235`. A manifest `endpoint` is this plus `/v1`. */
  url: string;
  options: FakeModelOptions;
  requests: FakeModelRequest[];
  bodies(): unknown[];
  close(): Promise<void>;
}

export function startFakeModelServer(options?: {
  key?: string | undefined;
}): Promise<FakeModelServer>;
