// A FAKE OpenAI-compatible model server for tests. It is not an inference server, and a test that passes against it
// is not live proof (that is card Hermes 3.4). It answers the paths pi-spore puts under a manifest `endpoint`, the
// way Pi puts them under a `baseUrl`:
//   - GET /health, which needs no key;
//   - GET /v1/models, which needs `Authorization: Bearer <key>` when the fake was started with a key (401 without);
//   - POST /v1/chat/completions: an event stream when the request asks for `stream`, a plain body otherwise, and a
//     tool call when the request names tools;
//   - POST /v1/responses: the same in the Responses shape (`response.output_text.delta`, `response.completed`,
//     `function_call`).
// Knobs on `fake.options`, all read per request:
//   models             the ids GET /v1/models lists
//   healthStatus       the status of GET /health
//   redirect           a URL that GET /v1/models answers with a 302, so a client that follows it sends the key there
//   streamStatus       the status of a streaming request, for a gateway that refuses to generate
//   toolStatus         the status of a tool request, for a gateway that refuses the call
//   noStream           a streaming request answers 200 with a plain body and no deltas, in either dialect
//   brokenToolArgs     the tool call's arguments are not valid JSON
//   toolArgs           the exact arguments string, for a call that is JSON but holds no integers
//   toolName           the name of the tool call
//   toolNameEchoesAuth the tool call's name is the `Authorization` header the fake received
//   noToolCall         a tool request answers a plain message with no tool call
//   echoAuth           every answer carries the `Authorization` header it received as `_auth`, so a body that reached
//                      a report would show the key
//   hold               answer nothing, so the client's own timeout ends the request
//   outputTokens       the count a stream reports, or undefined when it never says what it spent
//   padBytes           add a filler field of this many bytes to the model list answer, for a client that caps what it reads
// `fake.requests` records every request it got: method, path, headers, and the raw body.
import { createServer } from "node:http";

const DELTAS = ["rea", "dy"];
const ADD_NUMBERS = "add_numbers";

/** Starts the fake on a free loopback port. */
export async function startFakeModelServer({ key } = {}) {
  const options = {
    models: ["test-model"],
    healthStatus: 200,
    redirect: undefined,
    streamStatus: 200,
    toolStatus: 200,
    noStream: false,
    brokenToolArgs: false,
    toolArgs: undefined,
    toolName: undefined,
    toolNameEchoesAuth: false,
    noToolCall: false,
    echoAuth: false,
    hold: false,
    outputTokens: 3,
    padBytes: undefined,
  };
  /** Every request: method, path, headers, and the raw body. */
  const requests = [];
  let counter = 0;

  const json = (response, status, body) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  const error = (response, status, code) =>
    json(response, status, { error: { code, message: code } });

  /** With `echoAuth`, the header comes back in the body: proof that a body must never be reported. */
  const echoed = (headers) => (options.echoAuth ? { _auth: headers.authorization ?? "" } : {});

  const completionsChunks = () => {
    const chunks = DELTAS.map((content, index) => ({
      id: `cmp_${++counter}`,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: index === 0 ? { role: "assistant", content } : { content } }],
    }));
    // The last chunk carries the usage and no choice, as `stream_options: { include_usage: true }` asks for. With no
    // `outputTokens`, the stream never says what it spent.
    const tokens = options.outputTokens;
    chunks.push({
      id: `cmp_${++counter}`,
      object: "chat.completion.chunk",
      choices: [],
      ...(tokens === undefined
        ? {}
        : { usage: { prompt_tokens: 9, completion_tokens: tokens, total_tokens: 9 + tokens } }),
    });
    return chunks;
  };

  const responseEvents = () => {
    const tokens = options.outputTokens;
    return [
      { type: "response.created", response: { id: "resp_1", status: "in_progress" } },
      ...DELTAS.map((delta) => ({ type: "response.output_text.delta", delta })),
      {
        type: "response.completed",
        response: {
          id: "resp_1",
          status: "completed",
          ...(tokens === undefined ? {} : { usage: { input_tokens: 9, output_tokens: tokens } }),
        },
      },
    ];
  };

  const stream = (response, frames, sentinel) => {
    response.writeHead(options.streamStatus, { "content-type": "text/event-stream" });
    for (const frame of frames) response.write(`data: ${JSON.stringify(frame)}\n\n`);
    response.end(sentinel === undefined ? "" : `data: ${sentinel}\n\n`);
  };

  /** The name and arguments of the tool call the fake answers with. */
  const toolCall = (headers) => ({
    name: options.toolNameEchoesAuth
      ? (headers.authorization ?? ADD_NUMBERS)
      : (options.toolName ?? ADD_NUMBERS),
    arguments: options.toolArgs ?? (options.brokenToolArgs ? '{"a": 2,' : '{"a": 2, "b": 3}'),
  });

  const toolAnswer = (response, responses, headers) => {
    counter += 1;
    if (options.noToolCall) {
      return json(
        response,
        options.toolStatus,
        responses
          ? {
              id: `resp_${counter}`,
              object: "response",
              status: "completed",
              output: [{ type: "message", content: [{ type: "output_text", text: "6" }] }],
              ...echoed(headers),
            }
          : {
              id: `cmp_${counter}`,
              object: "chat.completion",
              choices: [{ index: 0, message: { role: "assistant", content: "6" } }],
              finish_reason: "stop",
              ...echoed(headers),
            },
      );
    }
    const call = toolCall(headers);
    return json(
      response,
      options.toolStatus,
      responses
        ? {
            id: `resp_${counter}`,
            object: "response",
            status: "completed",
            output: [
              {
                type: "function_call",
                call_id: `call_${counter}`,
                name: call.name,
                arguments: call.arguments,
              },
            ],
            ...echoed(headers),
          }
        : {
            id: `cmp_${counter}`,
            object: "chat.completion",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: `call_${counter}`,
                      type: "function",
                      function: { name: call.name, arguments: call.arguments },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            ...echoed(headers),
          },
    );
  };

  const handle = (request, response, headers, body) => {
    const path = new URL(request.url, "http://fake").pathname;

    // One gateway answers health for every provider, with no key.
    if (path === "/health") {
      return json(response, options.healthStatus, {
        status: options.healthStatus < 300 ? "ok" : "unhealthy",
      });
    }
    if (key !== undefined && headers.authorization !== `Bearer ${key}`) {
      return error(response, 401, "unauthorized");
    }

    if (request.method === "GET" && path === "/v1/models") {
      // A gateway that forwards elsewhere. A client that follows sends the key to that other host.
      if (options.redirect !== undefined) {
        response.writeHead(302, { location: options.redirect });
        return response.end();
      }
      return json(response, 200, {
        object: "list",
        data: options.models.map((id) => ({ id, object: "model" })),
        ...(options.padBytes === undefined ? {} : { _pad: "x".repeat(options.padBytes) }),
        ...echoed(headers),
      });
    }

    if (path === "/v1/chat/completions" || path === "/v1/responses") {
      const responses = path === "/v1/responses";
      if (body.stream === true) {
        if (options.noStream) {
          // 200 with a body, but no event stream and no deltas: nothing was generated.
          return json(response, 200, {
            id: `cmp_${++counter}`,
            object: responses ? "response" : "chat.completion",
            ...(responses
              ? { output: [{ type: "message", content: [{ type: "output_text", text: "" }] }] }
              : { choices: [{ index: 0, message: { role: "assistant", content: "" } }] }),
            ...echoed(headers),
          });
        }
        return responses
          ? stream(response, responseEvents(), undefined)
          : stream(response, completionsChunks(), "[DONE]");
      }
      if (Array.isArray(body.tools) && body.tools.length > 0)
        return toolAnswer(response, responses, headers);
      return json(response, 200, {
        id: `cmp_${++counter}`,
        object: responses ? "response" : "chat.completion",
        ...(responses
          ? {
              output: [
                { type: "message", content: [{ type: "output_text", text: DELTAS.join("") }] },
              ],
            }
          : { choices: [{ index: 0, message: { role: "assistant", content: DELTAS.join("") } }] }),
        ...echoed(headers),
      });
    }
    return error(response, 404, "not_found");
  };

  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => {
      raw += chunk;
    });
    request.on("end", () => {
      requests.push({
        method: request.method,
        path: new URL(request.url, "http://fake").pathname,
        headers: request.headers,
        raw,
      });
      if (options.hold) return;
      let body = {};
      try {
        body = raw === "" ? {} : JSON.parse(raw);
      } catch {
        return error(response, 400, "invalid_json");
      }
      handle(request, response, request.headers, body);
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    options,
    requests,
    /** The bodies of the model requests, oldest first. Health is a GET with no body, so it is left out. */
    bodies: () =>
      requests
        .filter((request) => request.path !== "/health" && request.raw !== "")
        .map((request) => JSON.parse(request.raw)),
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
