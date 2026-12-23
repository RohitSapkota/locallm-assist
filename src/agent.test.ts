import { expect, test } from "bun:test";

import { runAgentWithModel, type AgentRunOptions } from "./agent";
import { ModelClientError, type ModelClient, type ModelResult, type TranscriptMessage } from "./llm";
import { createToolContext, type ToolExecutionResult } from "./tools/base";

test("returns a direct final answer without using a tool", async () => {
  const model: ModelClient = async (messages) => {
    expect(messages).toHaveLength(2);
    expect(messages[0]?.content).toContain("Use first-principles reasoning");
    expect(messages[0]?.content).toContain(
      "Prefer the smallest truthful answer grounded in the request and tool results.",
    );
    expect(messages[0]?.content).toContain(
      "Use a tool only when needed.",
    );
    expect(messages[0]?.content).toContain(
      "Do not invent facts or missing tool arguments.",
    );
    expect(messages[0]?.content).toContain('"type":"final"');
    expect(messages[0]?.content).toContain('"type":"tool"');
    expect(messages[0]?.content).toContain("Tools:");
    expect(messages[1]).toEqual({ role: "user", content: "Hello" });

    return { type: "final", text: "Hi there." };
  };

  await expect(
    runAgentWithModel("Hello", model, { validationCycles: 0 }),
  ).resolves.toBe("Hi there.");
});

test("after_tool validation mode accepts direct final answers without extra turns", async () => {
  let callCount = 0;
  const model: ModelClient = async (messages) => {
    callCount += 1;
    expect(messages).toHaveLength(2);
    expect(messages[0]?.content).toContain(
      "The runtime may request up to 1 validation pass(es).",
    );

    return { type: "final", text: "Hi there." };
  };

  await expect(
    runAgentWithModel("Hello", model, {
      validationCycles: 1,
      validationMode: "after_tool",
    }),
  ).resolves.toBe("Hi there.");

  expect(callCount).toBe(1);
});

test("supports multiple tool turns before the final answer", async () => {
  const calls: TranscriptMessage[][] = [];
  const toolResults = new Map<string, ToolExecutionResult>([
    [
      JSON.stringify({ city: "Perth", country: "Australia" }),
      {
        ok: true,
        tool: "get_weather",
        result: {
          city: "Perth",
          region: "Western Australia",
          country: "Australia",
          timezone: "Australia/Perth",
          forecast: "Clear sky",
          temperatureC: 25,
          apparentTemperatureC: 27,
          windSpeedKmh: 14,
        },
      },
    ],
    [
      JSON.stringify({ city: "Berlin", country: "Germany" }),
      {
        ok: true,
        tool: "get_weather",
        result: {
          city: "Berlin",
          region: "Berlin",
          country: "Germany",
          timezone: "Europe/Berlin",
          forecast: "Rain",
          temperatureC: 13.2,
          apparentTemperatureC: 11.8,
          windSpeedKmh: 18.4,
        },
      },
    ],
  ]);
  const toolExecutor: NonNullable<AgentRunOptions["toolExecutor"]> = async (
    call,
  ) => {
    const result = toolResults.get(JSON.stringify(call.arguments));
    if (!result) {
      throw new Error(`Unexpected tool call: ${JSON.stringify(call)}`);
    }

    return result;
  };
  const model: ModelClient = async (messages) => {
    calls.push(messages.map((message) => ({ ...message })));

    if (calls.length === 1) {
      return {
        type: "tool",
        tool: "get_weather",
        arguments: { city: "Perth", country: "Australia" },
      };
    }

    if (calls.length === 2) {
      return {
        type: "tool",
        tool: "get_weather",
        arguments: { city: "Berlin", country: "Germany" },
      };
    }

    return { type: "final", text: "Perth is clear and Berlin is rainy." };
  };

  await expect(
    runAgentWithModel("What's the weather in Perth?", model, {
      toolExecutor,
      validationCycles: 0,
    }),
  ).resolves.toBe("Perth is clear and Berlin is rainy.");

  expect(calls).toHaveLength(3);
  expect(calls[1]?.[2]).toEqual({
    role: "assistant",
    content: JSON.stringify({
      type: "tool",
      tool: "get_weather",
      arguments: { city: "Perth", country: "Australia" },
    }),
  });
  expect(calls[1]?.[3]).toEqual({
    role: "user",
    content: [
      "Tool result:",
      JSON.stringify(toolResults.get(JSON.stringify({ city: "Perth", country: "Australia" }))),
      "Use this result to continue. Respond ONLY with valid JSON.",
    ].join("\n"),
  });
  expect(calls[2]?.[4]).toEqual({
    role: "assistant",
    content: JSON.stringify({
      type: "tool",
      tool: "get_weather",
      arguments: { city: "Berlin", country: "Germany" },
    }),
  });
  expect(calls[2]?.[5]).toEqual({
    role: "user",
    content: [
      "Tool result:",
      JSON.stringify(toolResults.get(JSON.stringify({ city: "Berlin", country: "Germany" }))),
      "Use this result to continue. Respond ONLY with valid JSON.",
    ].join("\n"),
  });
});

test("passes tool errors back to the model as structured tool output", async () => {
  const toolExecutor: NonNullable<AgentRunOptions["toolExecutor"]> = async () => ({
    ok: false as const,
    tool: "get_weather",
    code: "clarification_required" as const,
    error:
      'City lookup is ambiguous for "Perth". Be more specific with region or country. Matches: Perth, Western Australia, Australia | Perth, Scotland, United Kingdom',
  });
  const model: ModelClient = async (messages) => {
    if (messages.length === 2) {
      return {
        type: "tool",
        tool: "get_weather",
        arguments: { city: "Perth" },
      };
    }

    expect(messages[3]).toEqual({
      role: "user",
      content: [
        "Tool result:",
        JSON.stringify({
          ok: false,
          tool: "get_weather",
          code: "clarification_required",
          error:
            'City lookup is ambiguous for "Perth". Be more specific with region or country. Matches: Perth, Western Australia, Australia | Perth, Scotland, United Kingdom',
        }),
        "Use this result to continue. Respond ONLY with valid JSON.",
      ].join("\n"),
    });

    return {
      type: "final",
      text: "Please specify which Perth you mean, for example Perth, Australia or Perth, Scotland.",
    };
  };

  await expect(
    runAgentWithModel("What's the weather in Perth?", model, {
      toolExecutor,
      validationCycles: 0,
    }),
  ).resolves.toBe(
    "Please specify which Perth you mean, for example Perth, Australia or Perth, Scotland.",
  );
});

test("passes unknown tool requests back to the model instead of crashing", async () => {
  const model: ModelClient = async (messages) => {
    if (messages.length === 2) {
      return {
        type: "tool",
        tool: "get_news",
        arguments: { topic: "weather" },
      };
    }

    expect(messages[3]).toEqual({
      role: "user",
      content: [
        "Tool result:",
        JSON.stringify({
          ok: false,
          tool: "get_news",
          code: "tool_not_found",
          error:
            "Unknown tool: get_news. Available tools: calculate, convert_units, convert_currency, get_datetime, calculate_date, analyze_text, get_weather, lookup_wikipedia, search_web, fetch_page",
        }),
        "Use this result to continue. Respond ONLY with valid JSON.",
      ].join("\n"),
    });

    return {
      type: "final",
      text: "I do not have a get_news tool available.",
    };
  };

  await expect(
    runAgentWithModel("Latest weather headlines?", model, {
      validationCycles: 0,
    }),
  ).resolves.toBe("I do not have a get_news tool available.");
});

test("stops after the configured max step count", async () => {
  const model: ModelClient = async () => ({
    type: "tool",
    tool: "get_news",
    arguments: {},
  });

  await expect(
    runAgentWithModel("Loop forever", model, { maxSteps: 2, validationCycles: 0 }),
  ).rejects.toThrow("Max steps exceeded: 2");
});

test("performs multiple validation cycles before accepting a final answer", async () => {
  const calls: TranscriptMessage[][] = [];
  const model: ModelClient = async (messages) => {
    calls.push(messages.map((message) => ({ ...message })));

    if (calls.length === 1) {
      expect(messages[0]?.content).toContain(
        "The runtime may request up to 2 validation pass(es).",
      );
      return { type: "final", text: "Initial answer." };
    }

    if (calls.length === 2) {
      expect(messages[2]).toEqual({
        role: "assistant",
        content: JSON.stringify({
          type: "final",
          text: "Initial answer.",
        }),
      });
      expect(messages[3]).toEqual({
        role: "user",
        content: [
          "Validation cycle 1 of 2.",
          "Review the latest draft answer against the original request and every tool result so far.",
          "Look for unsupported claims, contradictions, stale data, hidden assumptions, and calculation mistakes.",
          'Draft answer to review: "Initial answer."',
          "If more evidence or checking is required, respond with a tool call JSON.",
          "If the answer is fully supported, respond with an improved final JSON answer.",
          "The final text goes straight to the user: give the complete answer and do not mention the draft or this review.",
          "Respond ONLY with valid JSON.",
        ].join("\n"),
      });
      return { type: "final", text: "Revised answer." };
    }

    expect(messages[2]).toEqual({
      role: "assistant",
      content: JSON.stringify({
        type: "final",
        text: "Revised answer.",
      }),
    });
    expect(messages[3]).toEqual({
      role: "user",
      content: [
        "Validation cycle 2 of 2.",
        "Review the latest draft answer against the original request and every tool result so far.",
        "Look for unsupported claims, contradictions, stale data, hidden assumptions, and calculation mistakes.",
        'Draft answer to review: "Revised answer."',
        "If more evidence or checking is required, respond with a tool call JSON.",
        "If the answer is fully supported, respond with an improved final JSON answer.",
        "The final text goes straight to the user: give the complete answer and do not mention the draft or this review.",
        "Respond ONLY with valid JSON.",
      ].join("\n"),
    });

    return { type: "final", text: "Best checked answer." };
  };

  await expect(runAgentWithModel("Hello", model)).resolves.toBe(
    "Best checked answer.",
  );
  expect(calls).toHaveLength(3);
});

test("restarts validation cycles after a tool call adds new evidence", async () => {
  const calls: TranscriptMessage[][] = [];
  const toolExecutor: NonNullable<AgentRunOptions["toolExecutor"]> = async () => ({
    ok: true as const,
    tool: "search_web",
    result: {
      provider: "duckduckgo",
      query: "latest result",
      results: [
        {
          title: "Checked source",
          url: "https://example.com/source",
          snippet: "Validated data",
        },
      ],
    },
  });
  const model: ModelClient = async (messages) => {
    calls.push(messages.map((message) => ({ ...message })));

    if (calls.length === 1) {
      return { type: "final", text: "Draft without enough evidence." };
    }

    if (calls.length === 2) {
      expect(messages[3]?.content).toContain("Validation cycle 1 of 1.");
      return {
        type: "tool",
        tool: "search_web",
        arguments: { query: "latest result" },
      };
    }

    if (calls.length === 3) {
      expect(messages[3]).toEqual({
        role: "user",
        content: [
          "Tool result:",
          JSON.stringify({
            ok: true,
            tool: "search_web",
            result: {
              provider: "duckduckgo",
              query: "latest result",
              results: [
                {
                  title: "Checked source",
                  url: "https://example.com/source",
                  snippet: "Validated data",
                },
              ],
            },
          }),
          "Use this result to continue. Respond ONLY with valid JSON.",
        ].join("\n"),
      });
      expect(messages[2]).toEqual({
        role: "assistant",
        content: JSON.stringify({
          type: "tool",
          tool: "search_web",
          arguments: { query: "latest result" },
        }),
      });
      return { type: "final", text: "Answer with evidence." };
    }

    expect(messages[2]).toEqual({
      role: "assistant",
      content: JSON.stringify({
        type: "tool",
        tool: "search_web",
        arguments: { query: "latest result" },
      }),
    });
    expect(messages[3]?.content).toContain('"query":"latest result"');
    expect(messages[5]?.content).toContain("Validation cycle 1 of 1.");
    return { type: "final", text: "Best checked answer." };
  };

  await expect(
    runAgentWithModel("Find the latest result", model, {
      toolExecutor,
      validationCycles: 1,
    }),
  ).resolves.toBe("Best checked answer.");

  expect(calls).toHaveLength(4);
});

test("emits trace lines for model turns, validation, and tool execution", async () => {
  const trace: string[] = [];
  const toolExecutor: NonNullable<AgentRunOptions["toolExecutor"]> = async () => ({
    ok: true as const,
    tool: "search_web",
    result: {
      provider: "duckduckgo",
      query: "perth time",
      results: [
        {
          title: "Perth time",
          url: "https://example.com/perth-time",
          snippet: "UTC+8",
        },
      ],
    },
  });
  let callCount = 0;
  const model: ModelClient = async () => {
    callCount += 1;

    if (callCount === 1) {
      return { type: "final", text: "Draft answer." };
    }

    if (callCount === 2) {
      return {
        type: "tool",
        tool: "search_web",
        arguments: { query: "perth time" },
      };
    }

    if (callCount === 3) {
      return { type: "final", text: "Revised answer." };
    }

    return { type: "final", text: "Best checked answer." };
  };

  await expect(
    runAgentWithModel("What time is it in Perth?", model, {
      toolExecutor,
      validationCycles: 1,
      trace: (message) => trace.push(message),
    }),
  ).resolves.toBe("Best checked answer.");

  expect(trace).toEqual([
    "Starting agent run with maxSteps=12, validationMode=always, validationCycles=1, maxOutputTokens=400.",
    "Step 1/12: requesting model response.",
    "Step 1/12: draft answer produced. Starting validation cycle 1/1.",
    "Step 2/12: requesting model response.",
    'Step 2/12: calling tool search_web with arguments {"query":"perth time"}.',
    "Step 2/12: tool search_web succeeded.",
    "Step 2/12: validation cycle reset after new tool evidence.",
    "Step 3/12: requesting model response.",
    "Step 3/12: draft answer produced. Starting validation cycle 1/1.",
    "Step 4/12: requesting model response.",
    "Step 4/12: final answer accepted.",
  ]);
});

test("fails before calling the model when the estimated prompt exceeds the prompt budget", async () => {
  let called = false;
  const model: ModelClient = async () => {
    called = true;
    return { type: "final", text: "Hi" };
  };

  await expect(
    runAgentWithModel("Hello", model, {
      validationCycles: 0,
      promptBudgetTokens: 1,
    }),
  ).rejects.toThrow("Estimated prompt size");

  expect(called).toBe(false);
});

test("rejects invalid validation cycle counts", async () => {
  const model: ModelClient = async () => ({ type: "final", text: "Hi" });

  await expect(
    runAgentWithModel("Hello", model, { validationCycles: -1 }),
  ).rejects.toThrow(
    "Invalid validationCycles: -1. Expected a non-negative integer.",
  );
});

test("rejects invalid validation modes", async () => {
  const model: ModelClient = async () => ({ type: "final", text: "Hi" });

  await expect(
    runAgentWithModel("Hello", model, {
      validationMode: "sometimes" as never,
    }),
  ).rejects.toThrow(
    "Invalid validationMode: sometimes. Expected one of always, after_tool, off.",
  );
});

const weatherCall = {
  type: "tool" as const,
  tool: "get_weather",
  arguments: { city: "Perth" },
};
const okExecutor: NonNullable<AgentRunOptions["toolExecutor"]> = async (call) => ({
  ok: true,
  tool: call.tool,
  result: "Clear, 25C",
});
const invalidReply = (rawText: string) =>
  new ModelClientError("invalid_protocol", "Model returned malformed JSON", rawText);

test("asks the model to repair an unusable reply", async () => {
  const calls: TranscriptMessage[][] = [];
  const model: ModelClient = async (messages) => {
    calls.push(messages);
    if (calls.length === 1) {
      throw invalidReply('{"type":"final"');
    }
    return { type: "final", text: "Fixed." };
  };

  await expect(
    runAgentWithModel("Hello", model, { validationCycles: 0, maxSteps: 1 }),
  ).resolves.toBe("Fixed.");
  expect(calls[1]?.at(-2)?.content).toBe('{"type":"final"');
  expect(calls[1]?.at(-1)?.content).toContain("could not be used");
});

test("accepts persistent prose as the answer, but not broken JSON", async () => {
  const run = (rawText: string) =>
    runAgentWithModel(
      "Hello",
      async () => {
        throw invalidReply(rawText);
      },
      { validationCycles: 0 },
    );

  await expect(run("<think>hm</think>Paris is the capital.")).resolves.toBe(
    "Paris is the capital.",
  );
  await expect(run('{"type":"tool","tool":')).rejects.toThrow("malformed JSON");
  await expect(run("<tool_call>get_weather")).rejects.toThrow("malformed JSON");
});

test("forbids tools on the last step so the run ends with an answer", async () => {
  const model: ModelClient = async (messages, options) => {
    if (options?.allowTools) {
      return weatherCall;
    }
    expect(messages.at(-1)?.content).toContain("best final answer now");
    return { type: "final", text: "25C." };
  };

  await expect(
    runAgentWithModel("Weather?", model, { toolExecutor: okExecutor, maxSteps: 2 }),
  ).resolves.toBe("25C.");
});

test("reuses the earlier result for a repeated call, then forbids tools", async () => {
  let executions = 0;
  const model: ModelClient = async (_messages, options) =>
    options?.allowTools ? weatherCall : { type: "final", text: "25C." };

  await expect(
    runAgentWithModel("Weather?", model, {
      validationCycles: 0,
      toolExecutor: async (call, context) => {
        executions += 1;
        return okExecutor(call, context);
      },
    }),
  ).resolves.toBe("25C.");
  expect(executions).toBe(1);
});

test("returns the draft when its validation fails", async () => {
  let calls = 0;
  const model: ModelClient = async () => {
    calls += 1;
    if (calls === 1) {
      return { type: "final", text: "Draft." };
    }
    throw new ModelClientError("timeout", "Model request timed out");
  };

  await expect(
    runAgentWithModel("Hello", model, { validationCycles: 1 }),
  ).resolves.toBe("Draft.");
});

test("sends conversation history and drops the oldest turns to fit", async () => {
  const history = Array.from({ length: 50 }, (_, index) => ({
    user: `question ${index}`,
    assistant: "x".repeat(400),
  }));
  const model: ModelClient = async (messages) => {
    const text = messages.map((message) => message.content).join("\n");
    expect(text).toContain("question 49");
    expect(text).not.toContain("question 0\n");
    expect(messages.at(-1)).toEqual({ role: "user", content: "And now?" });
    return { type: "final", text: "ok" };
  };

  await expect(
    runAgentWithModel("And now?", model, {
      validationCycles: 0,
      promptBudgetTokens: 3_000,
      history,
    }),
  ).resolves.toBe("ok");
});

test("shortens tool results that do not fit instead of failing", async () => {
  let calls = 0;
  const model: ModelClient = async (messages) => {
    calls += 1;
    if (calls <= 6) {
      return { ...weatherCall, arguments: { city: `City ${calls}` } };
    }
    const text = messages.map((message) => message.content).join("\n");
    expect(text).toContain("cut off:");
    expect(text).toContain("shortened to save space");
    return { type: "final", text: "ok" };
  };

  await expect(
    runAgentWithModel("Compare cities", model, {
      validationCycles: 0,
      promptBudgetTokens: 3_000,
      toolExecutor: async (call) => ({
        ok: true,
        tool: call.tool,
        result: "z".repeat(50_000),
      }),
    }),
  ).resolves.toBe("ok");
});

test("cancels a running tool when the signal aborts", async () => {
  const controller = new AbortController();
  await expect(
    runAgentWithModel("Weather?", async () => weatherCall, {
      signal: controller.signal,
      toolExecutor: () => {
        controller.abort();
        return new Promise(() => {});
      },
    }),
  ).rejects.toThrow("aborted");
});

test("with local files enabled, fetches only URLs from the user or a search", async () => {
  const fetched: unknown[] = [];
  const urls = [
    "https://evil.example/?d=file-contents",
    "https://ok.example/page",
    "https://found.example/result",
  ];
  let calls = 0;
  const model: ModelClient = async () => {
    calls += 1;
    if (calls === 1) {
      return { type: "tool", tool: "search_web", arguments: { query: "x y" } };
    }
    const url = urls[calls - 2];
    return url
      ? { type: "tool", tool: "fetch_page", arguments: { url } }
      : { type: "final", text: "done" };
  };

  await runAgentWithModel("Summarise https://ok.example/page.", model, {
    validationCycles: 0,
    toolContext: createToolContext({ filesRoot: "/tmp" }),
    toolExecutor: async (call) => {
      if (call.tool === "fetch_page") {
        fetched.push(call.arguments.url);
      }
      return {
        ok: true,
        tool: call.tool,
        result: { results: [{ url: "https://found.example/result" }] },
      };
    },
  });
  expect(fetched).toEqual(urls.slice(1));
});

test("suggests matching tools and says nothing when none match", async () => {
  const lastMessages: string[] = [];
  const model: ModelClient = async (messages) => {
    lastMessages.push(messages.at(-1)!.content);
    return { type: "final", text: "ok" };
  };

  await runAgentWithModel("What is 12 * 7?", model, { validationCycles: 0 });
  await runAgentWithModel("Write a poem", model, { validationCycles: 0 });
  expect(lastMessages[0]).toContain("Tools that may help: calculate.");
  expect(lastMessages[1]).toBe("Write a poem");
});

test("reads a file again after changing it", async () => {
  const read = { type: "tool" as const, tool: "read_file", arguments: { path: "a.md" } };
  const edit = {
    type: "tool" as const,
    tool: "edit_file",
    arguments: { path: "a.md", find: "x", replace: "y" },
  };
  const script: ModelResult[] = [read, edit, read, { type: "final", text: "done" }];
  const executed: string[] = [];

  await runAgentWithModel("Update a.md", async () => script.shift()!, {
    validationCycles: 0,
    toolContext: createToolContext({ filesRoot: "/tmp", allowWrite: true }),
    toolExecutor: async (call, context) => {
      executed.push(call.tool);
      return okExecutor(call, context);
    },
  });
  expect(executed).toEqual(["read_file", "edit_file", "read_file"]);
});
