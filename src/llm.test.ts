import { expect, test } from "bun:test";

import {
  createModelClient,
  discoverModelServer,
  ModelClientError,
  parseModelText,
  serializeMessages,
} from "./llm";

test("parses the explicit final protocol", () => {
  expect(parseModelText('{"type":"final","text":"Hello"}')).toEqual({
    type: "final",
    text: "Hello",
  });
});

test("parses the explicit tool protocol", () => {
  expect(
    parseModelText(
      '{"type":"tool","tool":"get_weather","arguments":{"city":"Perth"}}',
    ),
  ).toEqual({
    type: "tool",
    tool: "get_weather",
    arguments: { city: "Perth" },
  });
});

test("fails fast on malformed or invalid protocol JSON", () => {
  expect(() => parseModelText("Hello")).toThrow(
    "Model returned malformed JSON",
  );
  expect(() => parseModelText('{"tool":"get_weather"')).toThrow(
    "Model returned malformed JSON",
  );
  expect(() => parseModelText("{}")).toThrow(
    "Model returned invalid protocol response",
  );
});

test("serializes transcript messages without extra fields", () => {
  expect(
    serializeMessages([
      { role: "system", content: "system" },
      { role: "user", content: "user" },
      { role: "assistant", content: "assistant" },
    ]),
  ).toEqual([
    { role: "system", content: "system" },
    { role: "user", content: "user" },
    { role: "assistant", content: "assistant" },
  ]);
});

test("createModelClient posts messages and parses a successful response", async () => {
  let capturedUrl = "";
  let capturedInit: RequestInit | undefined;

  const fetchMock = (async (
    url: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    capturedUrl = String(url);
    capturedInit = init;

    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: '{"type":"final","text":"Hello from model"}',
            },
          },
        ],
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;

  const client = createModelClient("http://127.0.0.1:9000", {
    model: "test-model",
    timeoutMs: 1_000,
    temperature: 0.2,
    maxTokens: 123,
    fetchImpl: fetchMock,
  });

  await expect(
    client([
      { role: "system", content: "system prompt" },
      { role: "user", content: "hello" },
    ]),
  ).resolves.toEqual({
    type: "final",
    text: "Hello from model",
  });

  expect(capturedUrl).toBe("http://127.0.0.1:9000/v1/chat/completions");
  expect(capturedInit?.signal).toBeDefined();
  expect(capturedInit?.method).toBe("POST");
  expect(capturedInit?.headers).toEqual({ "Content-Type": "application/json" });
  expect(JSON.parse(String(capturedInit?.body))).toEqual({
    model: "test-model",
    messages: [
      { role: "system", content: "system prompt" },
      { role: "user", content: "hello" },
    ],
    temperature: 0.2,
    max_tokens: 123,
  });
});

test("createModelClient accepts maxOutputTokens as the public alias", async () => {
  let capturedInit: RequestInit | undefined;

  const fetchMock = (async (
    _: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    capturedInit = init;

    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: '{"type":"final","text":"Hello from model"}',
            },
          },
        ],
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;

  const client = createModelClient("http://127.0.0.1:9000", {
    maxOutputTokens: 256,
    fetchImpl: fetchMock,
  });

  await expect(client([{ role: "user", content: "hello" }])).resolves.toEqual({
    type: "final",
    text: "Hello from model",
  });

  expect(JSON.parse(String(capturedInit?.body)).max_tokens).toBe(256);
});

test("createModelClient surfaces non-200 responses", async () => {
  const fetchMock = (async () =>
    new Response("Bad gateway", { status: 502 })) as unknown as typeof fetch;

  const client = createModelClient("http://127.0.0.1:9000", {
    fetchImpl: fetchMock,
  });

  await expect(client([{ role: "user", content: "hello" }])).rejects.toThrow(
    "Model request failed: 502 Bad gateway",
  );
});

test("createModelClient rejects malformed JSON responses", async () => {
  const fetchMock = (async () =>
    new Response("{", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;

  const client = createModelClient("http://127.0.0.1:9000", {
    fetchImpl: fetchMock,
  });

  await expect(client([{ role: "user", content: "hello" }])).rejects.toThrow(
    "Model response was not valid JSON",
  );
});

test("createModelClient rejects missing message content", async () => {
  const fetchMock = (async () =>
    new Response(
      JSON.stringify({
        choices: [{ message: {} }],
      }),
      { status: 200 },
    )) as unknown as typeof fetch;

  const client = createModelClient("http://127.0.0.1:9000", {
    fetchImpl: fetchMock,
  });

  await expect(client([{ role: "user", content: "hello" }])).rejects.toThrow(
    "Model response missing text",
  );
});

test("createModelClient times out stalled requests", async () => {
  const fetchMock = ((
    _: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) =>
    new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      });
    })) as unknown as typeof fetch;

  const client = createModelClient("http://127.0.0.1:9000", {
    timeoutMs: 1,
    fetchImpl: fetchMock,
  });

  await expect(client([{ role: "user", content: "hello" }])).rejects.toThrow(
    "Model request timed out after 1ms",
  );
});

test("createModelClient times out while reading response body", async () => {
  const fetchMock = (async (
    _: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const signal = init?.signal;

    return {
      ok: true,
      status: 200,
      json: () =>
        new Promise<never>((_, reject) => {
          signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    } as unknown as Response;
  }) as unknown as typeof fetch;

  const client = createModelClient("http://127.0.0.1:9000", {
    timeoutMs: 1,
    fetchImpl: fetchMock,
  });

  await expect(client([{ role: "user", content: "hello" }])).rejects.toThrow(
    "Model request timed out after 1ms",
  );
});

test("createModelClient validates base URL and options", () => {
  expect(() => createModelClient("not-a-url")).toThrow(
    "Invalid model base URL: not-a-url",
  );
  expect(() => createModelClient("ftp://127.0.0.1:9000")).toThrow(
    "Unsupported model base URL protocol: ftp:",
  );
  expect(() =>
    createModelClient("http://127.0.0.1:9000", { timeoutMs: 0 }),
  ).toThrow("Invalid model timeoutMs: 0");
  expect(() =>
    createModelClient("http://127.0.0.1:9000", { temperature: Number.NaN }),
  ).toThrow("Invalid model temperature: NaN");
  expect(() =>
    createModelClient("http://127.0.0.1:9000", { maxTokens: 0 }),
  ).toThrow("Invalid model maxTokens: 0");
  expect(() =>
    createModelClient("http://127.0.0.1:9000", {
      maxTokens: 100,
      maxOutputTokens: 200,
    }),
  ).toThrow(
    "Conflicting model max token values: maxTokens=100, maxOutputTokens=200",
  );
  expect(() =>
    createModelClient("http://127.0.0.1:9000", { model: "   " }),
  ).toThrow("Invalid model name: must be a non-empty string");
});

test("createModelClient throws typed errors for downstream handling", async () => {
  const fetchMock = (async () =>
    new Response("Bad gateway", { status: 502 })) as unknown as typeof fetch;
  const client = createModelClient("http://127.0.0.1:9000", {
    fetchImpl: fetchMock,
  });

  let captured: unknown;
  try {
    await client([{ role: "user", content: "hello" }]);
  } catch (error) {
    captured = error;
  }

  expect(captured).toBeInstanceOf(ModelClientError);
  expect((captured as ModelClientError).code).toBe("request_failed");
});

type RecordedRequest = {
  url: string;
  headers: Record<string, string>;
  body: Record<string, any>;
};

const FINAL_TEXT = '{"type":"final","text":"ok"}';
const USER_MESSAGES = [{ role: "user" as const, content: "hello" }];
const TOOL_SCHEMAS = [
  {
    name: "get_weather",
    parameters: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        city: { type: "string", minLength: 1, pattern: "\\S", description: "x" },
        format: { type: "string", format: "date" },
        days: { type: "integer", minimum: -9007199254740991 },
        unit: { oneOf: [{ const: "c" }, { type: "null", default: null }] },
        tags: { type: "array", items: { type: "string", maxLength: 9999 } },
      },
      required: ["city"],
    },
  },
];

function completion(content: unknown, finishReason = "stop") {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content }, finish_reason: finishReason }],
    }),
  );
}

/** Replies with each step in turn, repeating the last one. */
function scriptedFetch(...steps: Array<() => Response>) {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    requests.push({
      url: String(url),
      headers: init?.headers as Record<string, string>,
      body: JSON.parse(String(init?.body)),
    });
    return steps[Math.min(requests.length, steps.length) - 1]!();
  }) as unknown as typeof fetch;
  return { fetchImpl, requests };
}

function connectionError(code: string) {
  return Object.assign(new TypeError(`failed: ${code}`), { code });
}

async function captureError(run: () => unknown): Promise<ModelClientError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(ModelClientError);
    return error as ModelClientError;
  }
  throw new Error("Expected a ModelClientError");
}

test("structured output constrains replies to final or a known tool", async () => {
  const { fetchImpl, requests } = scriptedFetch(() => completion(FINAL_TEXT));
  const client = createModelClient("http://127.0.0.1:9000", {
    toolSchemas: TOOL_SCHEMAS,
    fetchImpl,
  });
  await client(USER_MESSAGES);
  await client(USER_MESSAGES, { allowTools: false });

  const finalSchema = {
    type: "object",
    properties: {
      thought: { type: "string" },
      type: { type: "string", const: "final" },
      text: { type: "string" },
    },
    required: ["thought", "type", "text"],
    additionalProperties: false,
  };
  expect(requests[0]?.body.response_format).toEqual({
    type: "json_schema",
    json_schema: {
      name: "assistant_response",
      strict: true,
      schema: {
        anyOf: [
          finalSchema,
          {
            type: "object",
            properties: {
              thought: { type: "string" },
              type: { type: "string", const: "tool" },
              tool: { type: "string", const: "get_weather" },
              arguments: {
                type: "object",
                properties: {
                  city: { type: "string" },
                  format: { type: "string" },
                  days: { type: "integer" },
                  unit: { anyOf: [{ const: "c" }, { type: "null" }] },
                  tags: { type: "array", items: { type: "string" } },
                },
                required: ["city"],
                additionalProperties: false,
              },
            },
            required: ["thought", "type", "tool", "arguments"],
            additionalProperties: false,
          },
        ],
      },
    },
  });
  expect(requests[1]?.body.response_format.json_schema.schema).toEqual(
    finalSchema,
  );
});

test("structuredOutput off sends no response_format", async () => {
  const { fetchImpl, requests } = scriptedFetch(() => completion(FINAL_TEXT));
  await createModelClient("http://127.0.0.1:9000", {
    toolSchemas: TOOL_SCHEMAS,
    structuredOutput: "off",
    fetchImpl,
  })(USER_MESSAGES);
  expect(requests[0]?.body).not.toHaveProperty("response_format");
});

test.each([400, 422, 501])(
  "falls back once and remembers when response_format is rejected with %d",
  async (status) => {
    const { fetchImpl, requests } = scriptedFetch(
      () => new Response("unsupported response_format", { status }),
      () => completion(FINAL_TEXT),
    );
    const client = createModelClient("http://127.0.0.1:9000", {
      toolSchemas: TOOL_SCHEMAS,
      fetchImpl,
    });
    await client(USER_MESSAGES);
    await client(USER_MESSAGES);
    expect(requests.map(({ body }) => "response_format" in body)).toEqual([
      true,
      false,
      false,
    ]);
  },
);

test("an unrelated 400 surfaces the original error and keeps response_format", async () => {
  const { fetchImpl, requests } = scriptedFetch(
    () => new Response("context size exceeded", { status: 400 }),
    () => new Response("second failure", { status: 400 }),
    () => completion(FINAL_TEXT),
  );
  const client = createModelClient("http://127.0.0.1:9000", {
    toolSchemas: TOOL_SCHEMAS,
    fetchImpl,
  });
  const error = await captureError(() => client(USER_MESSAGES));
  expect(error.code).toBe("request_failed");
  expect(error.message).toBe("Model request failed: 400 context size exceeded");
  await client(USER_MESSAGES);
  expect(requests[2]?.body).toHaveProperty("response_format");
});

const WEATHER_CALL = {
  type: "tool" as const,
  tool: "get_weather",
  arguments: { city: "Perth" },
};

test.each([
  ["reasoning", `<think>maybe {"type":"final","text":"no"}</think>${JSON.stringify(WEATHER_CALL)}`],
  ["orphan reasoning end", `draft {"type":"final","text":"no"}</think>\n${JSON.stringify(WEATHER_CALL)}`],
  ["code fence", `\`\`\`json\n${JSON.stringify(WEATHER_CALL)}\n\`\`\``],
  ["surrounding prose", `Use {braces} {"a":1} then ${JSON.stringify(WEATHER_CALL)} done }`],
  ["Qwen tool_call", '<tool_call>\n{"name":"get_weather","arguments":{"city":"Perth"}}\n</tool_call>'],
  ["stringified arguments", '{"type":"tool","tool":"get_weather","arguments":"{\\"city\\":\\"Perth\\"}"}'],
  ["missing type", '{"tool":"get_weather","arguments":{"city":"Perth"}}'],
])("parses a tool call with %s", (_, text) => {
  expect(parseModelText(text)).toEqual(WEATHER_CALL);
});

test("keeps braces, fences, tags and line breaks inside final text", () => {
  const text = 'a } "q" { ```js``` <think>x</think>\nb';
  const json = JSON.stringify({ type: "final", text });
  expect(parseModelText(json)).toEqual({ type: "final", text });
  expect(parseModelText('Sure: {"type":"final","text":"a } b {"}')).toEqual({
    type: "final",
    text: "a } b {",
  });
  expect(parseModelText('{"type":"final","text":"a\n\tb"}')).toEqual({
    type: "final",
    text: "a\n\tb",
  });
});

test.each([
  ["prose", "The answer is 4."],
  ["an ambiguous object", '{"text":"hi"}'],
  ["a tool definition", '{"name":"x","description":"y","arguments":{}}'],
  ["non-object stringified arguments", '{"type":"tool","tool":"x","arguments":"Perth"}'],
  ["a protocol fragment in a cut-off object", `{"type":"tool","tool":"x","arguments":${FINAL_TEXT}`],
  ["a protocol fragment in a broken object", `{"type":"tool","arguments":${FINAL_TEXT},oops}`],
  ["unfinished reasoning", `<think>I could say ${FINAL_TEXT}`],
])("rejects %s and keeps the raw text", async (_, text) => {
  const error = await captureError(() => parseModelText(text));
  expect(error.code).toBe("invalid_protocol");
  expect(error.rawText).toBe(text);
});

test("rejects a tool call when tools are not allowed", async () => {
  const text = JSON.stringify(WEATHER_CALL);
  const { fetchImpl } = scriptedFetch(() => completion(text, "length"));
  const client = createModelClient("http://127.0.0.1:9000", { fetchImpl });
  const error = await captureError(() =>
    client(USER_MESSAGES, { allowTools: false }),
  );
  expect(error.code).toBe("invalid_protocol");
  expect(error.rawText).toBe(text);
});

test("reports unparseable output at the token limit as truncated", async () => {
  const partial = '{"type":"final","text":"Hel';
  const { fetchImpl } = scriptedFetch(
    () => completion(partial, "length"),
    () => completion(null, "length"),
    () => completion(FINAL_TEXT, "length"),
  );
  const client = createModelClient("http://127.0.0.1:9000", { fetchImpl });
  const error = await captureError(() => client(USER_MESSAGES));
  expect(error.code).toBe("truncated");
  expect(error.rawText).toBe(partial);
  expect((await captureError(() => client(USER_MESSAGES))).code).toBe(
    "truncated",
  );
  expect(await client(USER_MESSAGES)).toEqual({ type: "final", text: "ok" });
});

test.each([
  ["503", () => new Response("Loading model", { status: 503 })],
  ["429", () => new Response("Busy", { status: 429 })],
  [
    "connection reset",
    () => {
      throw connectionError("ECONNRESET");
    },
  ],
])("retries after %s", async (_, failure: () => Response) => {
  const { fetchImpl, requests } = scriptedFetch(failure, () =>
    completion(FINAL_TEXT),
  );
  await createModelClient("http://127.0.0.1:9000", { fetchImpl })(USER_MESSAGES);
  expect(requests).toHaveLength(2);
});

test("stops retrying at maxRetries", async () => {
  const { fetchImpl, requests } = scriptedFetch(
    () => new Response("Loading model", { status: 503 }),
  );
  const client = createModelClient("http://127.0.0.1:9000", {
    maxRetries: 1,
    fetchImpl,
  });
  const error = await captureError(() => client(USER_MESSAGES));
  expect(error.message).toBe("Model request failed: 503 Loading model");
  expect(requests).toHaveLength(2);
});

test("connection refused is unreachable, names the URL and is not retried", async () => {
  const { fetchImpl, requests } = scriptedFetch(() => {
    throw connectionError("ECONNREFUSED");
  });
  const client = createModelClient("http://127.0.0.1:9000", { fetchImpl });
  const error = await captureError(() => client(USER_MESSAGES));
  expect(error.code).toBe("unreachable");
  expect(error.message).toContain("http://127.0.0.1:9000/v1/chat/completions");
  expect(requests).toHaveLength(1);
});

test("the timeout bounds retry backoff", async () => {
  const { fetchImpl, requests } = scriptedFetch(
    () => new Response("Loading model", { status: 503 }),
  );
  const client = createModelClient("http://127.0.0.1:9000", {
    timeoutMs: 20,
    fetchImpl,
  });
  expect((await captureError(() => client(USER_MESSAGES))).code).toBe("timeout");
  expect(requests).toHaveLength(1);
});

test("honours the caller's abort signal before and during a request", async () => {
  const { fetchImpl, requests } = scriptedFetch(
    () => new Response("Loading model", { status: 503 }),
  );
  const client = createModelClient("http://127.0.0.1:9000", { fetchImpl });
  const before = await captureError(() =>
    client(USER_MESSAGES, { signal: AbortSignal.abort() }),
  );
  expect(before.code).toBe("aborted");
  expect(requests).toHaveLength(0);

  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error("custom reason")), 10);
  const during = await captureError(() =>
    client(USER_MESSAGES, { signal: controller.signal }),
  );
  expect(during.code).toBe("aborted");
  expect(requests).toHaveLength(1);
});

test("sends the API key as a bearer token and keeps it out of errors", async () => {
  const apiKey = "sk-secret";
  const { fetchImpl, requests } = scriptedFetch(
    () => new Response(`Incorrect API key: ${apiKey}`, { status: 401 }),
    () => {
      throw new TypeError(`bad header ${apiKey}`);
    },
  );
  const client = createModelClient("http://127.0.0.1:9000", {
    apiKey,
    fetchImpl,
  });
  for (let call = 0; call < 2; call++) {
    const error = await captureError(() => client(USER_MESSAGES));
    expect(error.message).not.toContain(apiKey);
  }
  expect(requests[0]?.headers.Authorization).toBe(`Bearer ${apiKey}`);

  const invalid = await captureError(() =>
    createModelClient("http://127.0.0.1:9000", { apiKey: "sk\nsecret" }),
  );
  expect(invalid.code).toBe("config");
  expect(invalid.message).not.toContain("secret");
});

test.each(["http://127.0.0.1:9000/v1", "http://127.0.0.1:9000/v1/"])(
  "accepts a base URL ending in /v1: %s",
  async (baseUrl) => {
    const { fetchImpl, requests } = scriptedFetch(() => completion(FINAL_TEXT));
    await createModelClient(baseUrl, { fetchImpl })(USER_MESSAGES);
    expect(requests[0]?.url).toBe("http://127.0.0.1:9000/v1/chat/completions");
  },
);

test("discoverModelServer prefers list order over response speed", async () => {
  const urls: string[] = [];
  const fetchImpl = (async (url: string) => {
    urls.push(url);
    if (url.includes(":1/")) throw connectionError("ECONNREFUSED");
    if (url.includes(":2/")) return new Response("<html>not a model server");
    if (url.includes(":3/")) await Bun.sleep(20);
    return Response.json({ data: [{ id: `model-${url.at(17)}` }] });
  }) as unknown as typeof fetch;

  const server = await discoverModelServer({
    baseUrls: [1, 2, 3, 4].map((port) => `http://127.0.0.1:${port}/v1`),
    fetchImpl,
  });
  expect(server).toEqual({
    baseUrl: "http://127.0.0.1:3/v1",
    models: ["model-3"],
  });
  expect(urls).toHaveLength(4);
  expect(urls[0]).toBe("http://127.0.0.1:1/v1/models");
});

test("discoverModelServer returns null when every probe stalls", async () => {
  const fetchImpl = ((_: unknown, init?: RequestInit) =>
    new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    })) as unknown as typeof fetch;
  expect(
    await discoverModelServer({
      baseUrls: ["http://127.0.0.1:1", "http://127.0.0.1:2"],
      timeoutMs: 10,
      fetchImpl,
    }),
  ).toBeNull();
});

test("keeps a thought and ignores an unusable one", () => {
  expect(parseModelText('{"thought":"Easy.","type":"final","text":"Hi"}')).toEqual({
    thought: "Easy.",
    type: "final",
    text: "Hi",
  });
  expect(parseModelText('{"thought":7,"type":"final","text":"Hi"}')).toEqual({
    type: "final",
    text: "Hi",
  });
});
