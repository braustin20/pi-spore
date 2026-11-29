// A FAKE OpenAI-compatible model server for tests. It is not an inference server, and a test that passes against it
// is not live proof (that is card Hermes 3.4). It answers the paths pi-spore puts under a manifest `endpoint`, the
// way Pi puts them under a `baseUrl`:
//   - GET /health, which needs no key;
//   - GET /v1/models, which needs `Authorization: Bearer <key>` when the fake was started with a key (401 without);
//   - POST /v1/chat/completions: an event stream when the request asks for `stream`, a plain body otherwise, and a
//     tool call when the request names tools;
//   - POST /v1/responses: the same in the Responses shape (`response.output_text.delta`, `response.completed`,
//     `function_call`).
// Knobs on `fake.options`: models (the ids GET /v1/models lists), healthStatus (the status of GET /health),
// noStream (health and models stay fine, but a streaming request answers 200 with a plain body and no deltas),
// brokenToolArgs (the tool call's arguments are not valid JSON), echoAuth (every answer carries the
// `Authorization` header it received, so a response body that reached a report would show the key), hold (answer
// nothing, so the client's own timeout is what ends the request), and outputTokens (the count a stream reports, or
// undefined for a stream that never says what it spent).
// `fake.requests` records every request it got: method, path, headers, and the raw body.
import { createServer } from "node:http";

const DELTAS = ["rea", "dy"];

/** Starts the fake on a free loopback port. */
export async function startFakeModelServer({ key } = {}) {
  const options = {
    models: ["test-model"],
    healthStatus: 200,
    noStream: false,
    brokenToolArgs: false,
    echoAuth: false,
    hold: false,
    outputTokens: 3,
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
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const frame of frames) response.write(`data: ${JSON.stringify(frame)}\n\n`);
    response.end(sentinel === undefined ? "" : `data: ${sentinel}\n\n`);
  };

  const toolAnswer = (response, responses, headers) => {
    const args = options.brokenToolArgs ? '{"a": 2,' : '{"a": 2, "b": 3}';
    counter += 1;
    return json(
      response,
      200,
      responses
        ? {
            id: `resp_${counter}`,
            object: "response",
            status: "completed",
            output: [
              {
                type: "function_call",
                call_id: `call_${counter}`,
                name: "add_numbers",
                arguments: args,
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
                      function: { name: "add_numbers", arguments: args },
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
      return json(response, 200, {
        object: "list",
        data: options.models.map((id) => ({ id, object: "model" })),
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
            choices: [{ index: 0, message: { role: "assistant", content: "" } }],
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
        choices: [{ index: 0, message: { role: "assistant", content: DELTAS.join("") } }],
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
