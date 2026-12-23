import { z } from "zod";

export type TranscriptMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string };

/** Written before the decision, which helps small models choose better. */
const thoughtSchema = z.string().optional().catch(undefined);

const finalResponseSchema = z.object({
  thought: thoughtSchema,
  type: z.literal("final"),
  text: z.string(),
});

const toolResponseSchema = z.object({
  thought: thoughtSchema,
  type: z.literal("tool"),
  tool: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()),
});

const modelResponseSchema = z.discriminatedUnion("type", [
  finalResponseSchema,
  toolResponseSchema,
]);

export type ModelResult = z.infer<typeof modelResponseSchema>;

export type ModelCallOptions = {
  allowTools?: boolean;
  signal?: AbortSignal;
};

export type ModelClient = (
  messages: TranscriptMessage[],
  options?: ModelCallOptions,
) => Promise<ModelResult>;

export type ToolSchema = {
  name: string;
  /** JSON Schema of the tool arguments. */
  parameters: Record<string, unknown>;
};

const modelListSchema = z.object({
  data: z.array(z.object({ id: z.string() })),
});

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 1_500;
const DEFAULT_MAX_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 500;
const RETRYABLE_STATUSES = new Set([429, 503]);
const RESPONSE_FORMAT_REJECTION_STATUSES = new Set([400, 422, 501]);
const CONNECTION_RESET_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ConnectionClosed",
  "UND_ERR_SOCKET",
]);
const DEFAULT_TEMPERATURE = 0;
export const DEFAULT_MAX_OUTPUT_TOKENS = 400;
const SUPPORTED_PROTOCOLS = new Set(["http:", "https:"]);

type ModelClientErrorCode =
  | "config"
  | "timeout"
  | "request_failed"
  | "invalid_json"
  | "missing_text"
  | "invalid_protocol"
  | "unreachable"
  | "truncated"
  | "aborted";

export class ModelClientError extends Error {
  readonly code: ModelClientErrorCode;
  /** The model's unparsed output, when it produced any. */
  readonly rawText?: string;

  constructor(code: ModelClientErrorCode, message: string, rawText?: string) {
    super(message);
    this.code = code;
    this.rawText = rawText;
    this.name = "ModelClientError";
  }
}

export type ModelClientOptions = {
  model?: string;
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
  maxOutputTokens?: number;
  toolSchemas?: ToolSchema[];
  structuredOutput?: "auto" | "off";
  apiKey?: string;
  maxRetries?: number;
  fetchImpl?: typeof fetch;
};

type ResolvedModelClientOptions = {
  normalizedBaseUrl: string;
  timeoutMs: number;
  temperature: number;
  maxTokens: number;
  maxRetries: number;
  model?: string;
  apiKey?: string;
  toolSchemas?: ToolSchema[];
  fetchImpl: typeof fetch;
};

function normalizeBaseUrl(baseUrl: string) {
  let parsed: URL;

  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new ModelClientError("config", `Invalid model base URL: ${baseUrl}`);
  }

  if (!SUPPORTED_PROTOCOLS.has(parsed.protocol)) {
    throw new ModelClientError(
      "config",
      `Unsupported model base URL protocol: ${parsed.protocol}`,
    );
  }

  return parsed.toString().replace(/\/+$/, "");
}

function buildEndpoint(normalizedBaseUrl: string, path: string) {
  const root = normalizedBaseUrl.endsWith("/v1")
    ? normalizedBaseUrl
    : `${normalizedBaseUrl}/v1`;
  return `${root}/${path}`;
}

function normalizeApiKey(apiKey: string | undefined) {
  const trimmed = apiKey?.trim();
  // Checked here because fetch would echo an unusable header value in its error.
  if (trimmed && !/^[\x21-\x7e]+$/.test(trimmed)) {
    throw new ModelClientError(
      "config",
      "Invalid model apiKey: must be printable ASCII without spaces",
    );
  }

  return trimmed || undefined;
}

function resolveModelClientOptions(
  baseUrl: string,
  options: ModelClientOptions,
): ResolvedModelClientOptions {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new ModelClientError(
      "config",
      `Invalid model timeoutMs: ${String(timeoutMs)}`,
    );
  }

  const temperature = options.temperature ?? DEFAULT_TEMPERATURE;
  if (!Number.isFinite(temperature)) {
    throw new ModelClientError(
      "config",
      `Invalid model temperature: ${String(temperature)}`,
    );
  }

  if (
    options.maxTokens !== undefined &&
    options.maxOutputTokens !== undefined &&
    options.maxTokens !== options.maxOutputTokens
  ) {
    throw new ModelClientError(
      "config",
      `Conflicting model max token values: maxTokens=${options.maxTokens}, maxOutputTokens=${options.maxOutputTokens}`,
    );
  }

  const maxTokens =
    options.maxOutputTokens ?? options.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  if (!Number.isInteger(maxTokens) || maxTokens <= 0) {
    throw new ModelClientError(
      "config",
      `Invalid model maxTokens: ${String(maxTokens)}`,
    );
  }

  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new ModelClientError(
      "config",
      `Invalid model maxRetries: ${String(maxRetries)}`,
    );
  }

  let model: string | undefined;
  if (options.model !== undefined) {
    const trimmedModel = options.model.trim();
    if (!trimmedModel) {
      throw new ModelClientError(
        "config",
        "Invalid model name: must be a non-empty string",
      );
    }

    model = trimmedModel;
  }

  return {
    normalizedBaseUrl: normalizeBaseUrl(baseUrl),
    timeoutMs,
    temperature,
    maxTokens,
    maxRetries,
    ...(model !== undefined ? { model } : {}),
    apiKey: normalizeApiKey(options.apiKey),
    ...(options.structuredOutput !== "off"
      ? { toolSchemas: options.toolSchemas }
      : {}),
    fetchImpl: options.fetchImpl ?? fetch,
  };
}

export function serializeMessages(messages: TranscriptMessage[]) {
  return messages.map((message) => ({
    role: message.role,
    content: message.content,
  }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Keeps only the JSON Schema keywords that the llama.cpp (also Ollama and
 * LM Studio), xgrammar and Outlines converters all handle. Dropping a keyword
 * only loosens the grammar; the tool still validates its own arguments.
 */
function toPortableSchema(schema: unknown): Record<string, unknown> {
  if (!isRecord(schema)) {
    return {};
  }

  const portable: Record<string, unknown> = {};
  for (const key of ["type", "enum", "const"]) {
    if (schema[key] !== undefined) {
      portable[key] = schema[key];
    }
  }

  if (schema.items !== undefined) {
    portable.items = toPortableSchema(schema.items);
  }

  if (isRecord(schema.properties)) {
    portable.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([name, value]) => [
        name,
        toPortableSchema(value),
      ]),
    );
    if (Array.isArray(schema.required)) {
      portable.required = schema.required;
    }
    portable.additionalProperties = false;
  } else if (isRecord(schema.additionalProperties)) {
    portable.additionalProperties = toPortableSchema(
      schema.additionalProperties,
    );
  }

  // llama.cpp cannot combine properties with anyOf in one schema.
  const branches = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(branches) && !portable.properties) {
    portable.anyOf = branches.map(toPortableSchema);
  }

  return portable;
}

function buildResponseFormat(toolSchemas: ToolSchema[], allowTools: boolean) {
  const objectSchema = (properties: Record<string, unknown>) => ({
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  });
  // First, because the model writes the properties in this order.
  const thought = { type: "string" };
  const finalSchema = objectSchema({
    thought,
    type: { type: "string", const: "final" },
    text: { type: "string" },
  });
  const toolBranches = (allowTools ? toolSchemas : []).map((tool) =>
    objectSchema({
      thought,
      type: { type: "string", const: "tool" },
      tool: { type: "string", const: tool.name },
      arguments: { ...toPortableSchema(tool.parameters), type: "object" },
    }),
  );

  return {
    type: "json_schema",
    json_schema: {
      name: "assistant_response",
      strict: true,
      schema:
        toolBranches.length > 0
          ? { anyOf: [finalSchema, ...toolBranches] }
          : finalSchema,
    },
  };
}

/** Removes a leading reasoning block, including one the output limit cut off. */
function stripReasoning(text: string) {
  const stripped = text
    .replace(/^\s*<think>[\s\S]*?(?:<\/think>|$)/i, "")
    .trim();
  // Some chat templates open <think> in the prompt, so only the end tag shows.
  if (!/^(?:\{|```)/.test(stripped)) {
    const orphanEnd = stripped.search(/<\/think>/i);
    if (orphanEnd >= 0) {
      return stripped.slice(orphanEnd + "</think>".length);
    }
  }

  return stripped;
}

/** Returns the index just past the object opened at `start`, or -1. */
function findObjectEnd(text: string, start: number) {
  let depth = 0;
  let inString = false;

  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (char === "\\") {
        index++;
      } else if (char === '"') {
        inString = false;
      }
    } else if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth++;
    } else if (char === "}" && --depth === 0) {
      return index + 1;
    }
  }

  return -1;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Small models often write raw line breaks inside JSON strings. */
function escapeRawLineBreaks(json: string) {
  return json.replace(/"(?:[^"\\]|\\[\s\S])*"/g, (literal) =>
    literal
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t"),
  );
}

function toModelResult(value: Record<string, unknown>): ModelResult | null {
  let candidate = value;
  const keys = Object.keys(value)
    .filter((key) => key !== "thought")
    .sort()
    .join();
  if (keys === "arguments,name") {
    candidate = {
      thought: value.thought,
      type: "tool",
      tool: value.name,
      arguments: value.arguments,
    };
  } else if (keys === "arguments,tool") {
    candidate = { type: "tool", ...value };
  }

  if (candidate.type === "tool" && typeof candidate.arguments === "string") {
    candidate = { ...candidate, arguments: parseJson(candidate.arguments) };
  }

  const result = modelResponseSchema.safeParse(candidate).data;
  if (result && !result.thought) {
    delete result.thought;
  }
  return result ?? null;
}

function findModelResult(text: string) {
  const body = stripReasoning(text);
  let sawObject = false;
  let start = body.indexOf("{");

  while (start >= 0) {
    const end = findObjectEnd(body, start);
    if (end >= 0) {
      const source = body.slice(start, end);
      const value = parseJson(source) ?? parseJson(escapeRawLineBreaks(source));
      if (isRecord(value)) {
        sawObject = true;
        const result = toModelResult(value);
        if (result) {
          return { result, sawObject };
        }
      }
    }

    // Never look inside something that is itself JSON: a protocol-shaped
    // fragment of a broken object is not the model's answer.
    const looksLikeJson = /^\{\s*["}]/.test(body.slice(start));
    if (looksLikeJson && end < 0) {
      break;
    }
    start = body.indexOf("{", looksLikeJson ? end : start + 1);
  }

  return { result: null, sawObject };
}

export function parseModelText(
  text: string,
  options: { allowTools?: boolean } = {},
): ModelResult {
  const { result, sawObject } = findModelResult(text);

  if (!result) {
    throw new ModelClientError(
      "invalid_protocol",
      sawObject
        ? "Model returned invalid protocol response"
        : "Model returned malformed JSON",
      text,
    );
  }

  if (result.type === "tool" && options.allowTools === false) {
    throw new ModelClientError(
      "invalid_protocol",
      "Model returned a tool call when only a final answer is allowed",
      text,
    );
  }

  return result;
}

function parseCompletion(data: unknown, allowTools: boolean): ModelResult {
  const choice = (
    data as {
      choices?: Array<{
        message?: { content?: unknown };
        finish_reason?: unknown;
      }>;
    } | null
  )?.choices?.[0];
  const content = choice?.message?.content;
  const text = typeof content === "string" ? content : undefined;

  if (
    choice?.finish_reason === "length" &&
    !findModelResult(text ?? "").result
  ) {
    throw new ModelClientError(
      "truncated",
      "Model output hit the max output token limit before completing a response",
      text ?? "",
    );
  }

  if (text === undefined) {
    throw new ModelClientError("missing_text", "Model response missing text");
  }

  return parseModelText(text, { allowTools });
}

function getErrorCode(error: unknown): unknown {
  if (!(error instanceof Error)) {
    return undefined;
  }

  return (error as { code?: unknown }).code ?? getErrorCode(error.cause);
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const onAbort = () => {
      clearTimeout(handle);
      reject(signal.reason);
    };
    const handle = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function createModelClient(
  baseUrl: string,
  options: ModelClientOptions = {},
): ModelClient {
  const resolvedOptions = resolveModelClientOptions(baseUrl, options);
  const { apiKey, fetchImpl, maxRetries, timeoutMs, toolSchemas } =
    resolvedOptions;
  const url = buildEndpoint(
    resolvedOptions.normalizedBaseUrl,
    "chat/completions",
  );
  const redact = (text: string) =>
    apiKey ? text.replaceAll(apiKey, "[redacted]") : text;
  let responseFormatRejected = false;

  async function attempt(
    body: string,
    signal: AbortSignal,
  ): Promise<{ data: unknown } | { status: number; errorText: string }> {
    signal.throwIfAborted();
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body,
      signal,
    });

    if (!res.ok) {
      return { status: res.status, errorText: redact(await res.text()) };
    }

    try {
      return { data: await res.json() };
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new ModelClientError(
          "invalid_json",
          "Model response was not valid JSON",
        );
      }

      throw error;
    }
  }

  async function requestCompletion(
    requestBody: Record<string, unknown>,
    signal: AbortSignal,
  ) {
    const body = JSON.stringify(requestBody);

    for (let retry = 0; ; retry++) {
      try {
        const outcome = await attempt(body, signal);
        if (
          "data" in outcome ||
          !RETRYABLE_STATUSES.has(outcome.status) ||
          retry >= maxRetries
        ) {
          return outcome;
        }
      } catch (error) {
        if (signal.aborted || error instanceof ModelClientError) {
          throw error;
        }

        if (
          !CONNECTION_RESET_CODES.has(String(getErrorCode(error))) ||
          retry >= maxRetries
        ) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new ModelClientError(
            "unreachable",
            redact(
              `Could not get a response from the model server at ${url}. Check that it is running and the base URL is correct. (${detail})`,
            ),
          );
        }
      }

      await sleep(RETRY_BASE_DELAY_MS * 2 ** retry, signal);
    }
  }

  return async (messages, { allowTools = true, signal: callerSignal } = {}) => {
    const controller = new AbortController();
    let timedOut = false;
    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onCallerAbort = () => controller.abort();
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
    if (callerSignal?.aborted) {
      controller.abort();
    }

    const requestBody = {
      messages: serializeMessages(messages),
      temperature: resolvedOptions.temperature,
      max_tokens: resolvedOptions.maxTokens,
      ...(resolvedOptions.model ? { model: resolvedOptions.model } : {}),
    };

    try {
      const useResponseFormat =
        toolSchemas !== undefined && !responseFormatRejected;
      let outcome = await requestCompletion(
        useResponseFormat
          ? {
              ...requestBody,
              response_format: buildResponseFormat(toolSchemas, allowTools),
            }
          : requestBody,
        controller.signal,
      );

      if (
        useResponseFormat &&
        "status" in outcome &&
        RESPONSE_FORMAT_REJECTION_STATUSES.has(outcome.status)
      ) {
        // Only a plain request that succeeds proves response_format was the
        // problem. Otherwise report the original error.
        const plainOutcome = await requestCompletion(
          requestBody,
          controller.signal,
        );
        if ("data" in plainOutcome) {
          responseFormatRejected = true;
          outcome = plainOutcome;
        }
      }

      if ("status" in outcome) {
        throw new ModelClientError(
          "request_failed",
          `Model request failed: ${outcome.status} ${outcome.errorText}`,
        );
      }

      return parseCompletion(outcome.data, allowTools);
    } catch (error) {
      if (controller.signal.aborted && !(error instanceof ModelClientError)) {
        throw timedOut
          ? new ModelClientError(
              "timeout",
              `Model request timed out after ${timeoutMs}ms`,
            )
          : new ModelClientError("aborted", "Model request was aborted");
      }

      throw error;
    } finally {
      clearTimeout(timeoutHandle);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  };
}

/** Finds the first base URL, in list order, that serves a valid model list. */
export async function discoverModelServer(options: {
  baseUrls: string[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  apiKey?: string;
}): Promise<{ baseUrl: string; models: string[] } | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiKey = normalizeApiKey(options.apiKey);
  const signal = AbortSignal.timeout(
    options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS,
  );

  const probes = options.baseUrls.map(async (baseUrl) => {
    try {
      const res = await fetchImpl(
        buildEndpoint(normalizeBaseUrl(baseUrl), "models"),
        {
          headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
          signal,
        },
      );
      if (!res.ok) {
        return null;
      }

      const { data } = modelListSchema.parse(await res.json());
      return { baseUrl, models: data.map((model) => model.id) };
    } catch {
      return null;
    }
  });

  for (const probe of probes) {
    const server = await probe;
    if (server) {
      return server;
    }
  }

  return null;
}
