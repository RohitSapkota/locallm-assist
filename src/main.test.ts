import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";

import type { RunAgentOptions } from "./agent";
import { ModelClientError } from "./llm";
import {
  formatCliError,
  main,
  parseCliArgs,
  resolveCliRuntimeOptions,
} from "./main";

const DEFAULT_ARGS = {
  input: null,
  quiet: false,
  allowWrite: false,
  chat: false,
  check: false,
  showHelp: false,
  profile: "local-14b",
} as const;

type MainDependencies = NonNullable<Parameters<typeof main>[1]>;
type DiscoveryOptions = Parameters<MainDependencies["discoverModelServer"]>[0];

/** main() dependencies with one discoverable server and an empty, closed stdin. */
function createDependencies(overrides: Partial<MainDependencies> = {}) {
  const calls: { input: string; baseUrl: string; options: RunAgentOptions }[] = [];
  const discoveries: DiscoveryOptions[] = [];
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const dependencies: MainDependencies = {
    runAgent: async (input, baseUrl, options = {}) => {
      calls.push({ input, baseUrl, options });
      return "ok";
    },
    discoverModelServer: async (options) => {
      discoveries.push(options);
      return {
        baseUrl: options.baseUrls[0]!,
        models: ["nomic-embed-text", "qwen2.5:14b"],
      };
    },
    createModelClient: () => async () => ({ type: "final", text: "ok" }),
    env: {},
    stdin,
    stdout,
    stderr,
    pipedInputGraceMs: 20,
    ...overrides,
  };
  if (!overrides.stdin) {
    stdin.end();
  }

  const readText = (stream: PassThrough) => {
    let text = "";
    for (let chunk = stream.read(); chunk !== null; chunk = stream.read()) {
      text += chunk;
    }
    return text;
  };
  return {
    dependencies,
    calls,
    discoveries,
    readStdout: () => readText(stdout),
    readStderr: () => readText(stderr),
  };
}

function pipe(text: string) {
  const stdin = new PassThrough();
  stdin.end(text);
  return stdin;
}

test("parses input and base-url arguments", () => {
  expect(
    parseCliArgs([
      "--base-url",
      "http://127.0.0.1:9999",
      "--model",
      "test-model",
      "--timeout-ms",
      "5000",
      "What's",
      "the",
      "weather?",
    ]),
  ).toEqual({
    ...DEFAULT_ARGS,
    input: "What's the weather?",
    baseUrl: "http://127.0.0.1:9999",
    model: "test-model",
    timeoutMs: 5000,
  });
});

test("does not default to a hidden Perth query when no input is provided", () => {
  expect(parseCliArgs([])).toEqual(DEFAULT_ARGS);
});

test("supports help flags", () => {
  expect(parseCliArgs(["--help"])).toEqual({ ...DEFAULT_ARGS, showHelp: true });
  expect(parseCliArgs(["-h"])).toEqual({ ...DEFAULT_ARGS, showHelp: true });
});

test("supports quiet flag", () => {
  expect(parseCliArgs(["--quiet", "Hello"])).toEqual({ ...DEFAULT_ARGS, input: "Hello", quiet: true });
});

test("rejects unknown flags", () => {
  expect(() => parseCliArgs(["--baseurl", "hello"])).toThrow(
    "Unknown option: --baseurl",
  );
});

test("rejects missing or invalid --base-url values", () => {
  expect(() => parseCliArgs(["--base-url"])).toThrow(
    "Missing value for --base-url",
  );
  expect(() => parseCliArgs(["--base-url", "--help"])).toThrow(
    "Missing value for --base-url",
  );
  expect(() => parseCliArgs(["--base-url", "not-a-url", "hello"])).toThrow(
    "Invalid value for --base-url: not-a-url",
  );
  expect(() => parseCliArgs(["--base-url", "ftp://localhost:9000", "hello"])).toThrow(
    "Unsupported protocol for --base-url: ftp:",
  );
});

test("rejects missing or invalid model client option values", () => {
  expect(() => parseCliArgs(["--model"])).toThrow(
    "Missing value for --model",
  );
  expect(() => parseCliArgs(["--timeout-ms"])).toThrow(
    "Missing value for --timeout-ms",
  );
  expect(() => parseCliArgs(["--timeout-ms", "0", "hello"])).toThrow(
    "Invalid value for --timeout-ms: 0",
  );
  expect(() => parseCliArgs(["--timeout-ms", "abc", "hello"])).toThrow(
    "Invalid value for --timeout-ms: abc",
  );
  expect(() => parseCliArgs(["--profile", "remote", "hello"])).toThrow(
    "Invalid value for --profile: remote. Expected one of default, local-14b",
  );
  expect(() => parseCliArgs(["--validation", "sometimes", "hello"])).toThrow(
    "Invalid value for --validation: sometimes. Expected one of always, after_tool, off",
  );
  expect(() => parseCliArgs(["--max-steps", "0", "hello"])).toThrow(
    "Invalid value for --max-steps: 0",
  );
  expect(() => parseCliArgs(["--context-window", "abc", "hello"])).toThrow(
    "Invalid value for --context-window: abc",
  );
  expect(() => parseCliArgs(["--prompt-budget", "0", "hello"])).toThrow(
    "Invalid value for --prompt-budget: 0",
  );
  expect(() => parseCliArgs(["--max-output-tokens", "0", "hello"])).toThrow(
    "Invalid value for --max-output-tokens: 0",
  );
});

test("treats tokens after -- as prompt text", () => {
  expect(parseCliArgs(["--", "--base-url", "hello"])).toEqual({ ...DEFAULT_ARGS, input: "--base-url hello" });
});

test("resolves local-14b runtime defaults and allows explicit overrides", () => {
  expect(
    resolveCliRuntimeOptions(
      parseCliArgs([
        "--profile",
        "local-14b",
        "--max-steps",
        "6",
        "--validation",
        "off",
        "--context-window",
        "28000",
        "--prompt-budget",
        "16000",
        "--max-output-tokens",
        "512",
        "Hello",
      ]),
    ),
  ).toEqual({
    maxSteps: 6,
    validationCycles: 1,
    validationMode: "off",
    contextWindowTokens: 28000,
    promptBudgetTokens: 16000,
    maxOutputTokens: 512,
  });
});

test("accepts --flag=value and rejects misuse of it", () => {
  expect(parseCliArgs(["--model=a=b", "--max-steps=3", "Hello"])).toEqual({
    ...DEFAULT_ARGS,
    input: "Hello",
    model: "a=b",
    maxSteps: 3,
  });
  expect(() => parseCliArgs(["--model=", "Hello"])).toThrow("Missing value for --model");
  expect(() => parseCliArgs(["--quiet=yes"])).toThrow("--quiet does not take a value");
  expect(() => parseCliArgs(["--nope=1"])).toThrow("Unknown option: --nope");
  expect(() => parseCliArgs(["--profile", "toString"])).toThrow("Invalid value for --profile");
});

test("--files must name an existing directory", () => {
  expect(parseCliArgs(["--files", import.meta.dir]).filesRoot).toBe(import.meta.dir);
  expect(() => parseCliArgs(["--files", "./does-not-exist"])).toThrow(
    "./does-not-exist is not an existing directory",
  );
  expect(() => parseCliArgs(["--files", import.meta.path])).toThrow(
    "is not an existing directory",
  );
});

test("main forwards parsed options to runAgent", async () => {
  const { dependencies, calls, discoveries } = createDependencies();

  await expect(
    main(
      [
        "--base-url",
        "http://127.0.0.1:9999",
        "--model",
        "test-model",
        "--timeout-ms",
        "5000",
        "--files",
        import.meta.dir,
        "Hello",
      ],
      dependencies,
    ),
  ).resolves.toBe("ok");

  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    input: "Hello",
    baseUrl: "http://127.0.0.1:9999",
    options: {
      model: "test-model",
      timeoutMs: 5000,
      filesRoot: import.meta.dir,
      maxSteps: 12,
      validationCycles: 1,
      validationMode: "after_tool",
      contextWindowTokens: 32768,
      promptBudgetTokens: 18000,
      maxOutputTokens: 1_500,
    },
  });
  expect(calls[0]?.options.trace).toBeTypeOf("function");
  // Server and model are both known, so there is nothing to discover.
  expect(discoveries).toHaveLength(0);
});

test("main suppresses trace output in quiet mode", async () => {
  const { dependencies, calls, readStderr } = createDependencies();

  await expect(main(["--quiet", "Hello"], dependencies)).resolves.toBe("ok");

  expect(calls[0]?.options.trace).toBeUndefined();
  expect(readStderr()).toBe("");
});

test("auto-detects a server and picks its first non-embedding model", async () => {
  const { dependencies, calls, discoveries, readStderr } = createDependencies();

  await main(["Hello"], dependencies);

  expect(discoveries[0]?.baseUrls).toEqual([
    "http://127.0.0.1:9000",
    "http://127.0.0.1:8080",
    "http://127.0.0.1:1234",
    "http://127.0.0.1:11434",
    "http://127.0.0.1:8000",
  ]);
  expect(calls[0]).toMatchObject({
    baseUrl: "http://127.0.0.1:9000",
    options: { model: "qwen2.5:14b" },
  });
  expect(readStderr()).toContain("Using http://127.0.0.1:9000 with model qwen2.5:14b.");
});

test("lists what was tried when no server answers", async () => {
  const { dependencies, calls } = createDependencies({
    discoverModelServer: async () => null,
  });

  await expect(main(["Hello"], dependencies)).rejects.toThrow(
    /No model server found\. Tried http:\/\/127\.0\.0\.1:9000, .*:8000\.\n.*--base-url/,
  );
  expect(calls).toHaveLength(0);
});

test("continues without a model when an explicit server lists none", async () => {
  const { dependencies, calls } = createDependencies({
    discoverModelServer: async () => null,
  });

  await main(["--base-url", "http://127.0.0.1:9999", "Hello"], dependencies);

  expect(calls[0]?.baseUrl).toBe("http://127.0.0.1:9999");
  expect(calls[0]?.options.model).toBeUndefined();
});

test("environment variables supply defaults and flags win", async () => {
  const { dependencies, calls } = createDependencies({
    env: {
      LOCALLM_BASE_URL: "http://127.0.0.1:7000/",
      LOCALLM_MODEL: "env-model",
      LOCALLM_API_KEY: "secret",
    },
  });

  await main(["Hello"], dependencies);
  await main(
    ["--base-url", "http://127.0.0.1:7001", "--model", "flag-model", "--chat", "Hello"],
    { ...dependencies, stdin: pipe("") },
  );

  expect(calls[0]).toMatchObject({
    baseUrl: "http://127.0.0.1:7000",
    options: { model: "env-model", apiKey: "secret" },
  });
  expect(calls[1]).toMatchObject({
    baseUrl: "http://127.0.0.1:7001",
    options: { model: "flag-model" },
  });
  await expect(
    main(["Hello"], createDependencies({ env: { LOCALLM_BASE_URL: "nope" } }).dependencies),
  ).rejects.toThrow("Invalid value for LOCALLM_BASE_URL: nope");
});

test("piped stdin is delimited below the request, or is the request", async () => {
  const { dependencies, calls } = createDependencies({ stdin: pipe("caf\u00e9 notes\n") });

  await main(["summarise this"], dependencies);
  await main([], { ...dependencies, stdin: pipe("What time is it?\n") });

  expect(calls[0]?.input).toStartWith("summarise this\n");
  expect(calls[0]?.input).toEndWith("<stdin>\ncaf\u00e9 notes\n</stdin>");
  expect(calls[1]?.input).toBe("What time is it?");
});

test("an open stdin that never sends anything does not hang", async () => {
  const { dependencies, calls, readStderr } = createDependencies({
    stdin: new PassThrough(),
  });

  await main(["--quiet", "Hello"], dependencies);
  expect(calls[0]?.input).toBe("Hello");
  expect(readStderr()).toContain("No piped input after 0.02s");

  await expect(main([], { ...dependencies, stdin: new PassThrough() })).rejects.toThrow(
    "Missing request text.",
  );
});

test("waits for the rest of a slow pipe once it has started", async () => {
  const stdin = new PassThrough();
  const { dependencies, calls } = createDependencies({ stdin });
  stdin.write("first ");
  setTimeout(() => stdin.end("second"), 60);

  await main([], dependencies);

  expect(calls[0]?.input).toBe("first second");
});

test("rejects piped input that would crowd out the prompt budget", async () => {
  const { dependencies, calls } = createDependencies({ stdin: pipe("x".repeat(201)) });

  await expect(
    main(["--prompt-budget", "100", "summarise"], dependencies),
  ).rejects.toThrow("Piped input is too large: the limit is 200 characters");
  expect(calls).toHaveLength(0);
});

test("a terminal with no request starts a chat", async () => {
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  stdin.end("Hello\n");
  const { dependencies, calls, readStdout } = createDependencies({ stdin });

  await expect(main([], dependencies)).resolves.toBeNull();

  expect(calls[0]).toMatchObject({ input: "Hello", options: { history: [] } });
  expect(readStdout()).toBe("ok\n");
});

test("--check reports each step and does a real round trip", async () => {
  const { dependencies, calls, readStdout } = createDependencies();

  await expect(main(["--check"], dependencies)).resolves.toBeNull();

  expect(readStdout()).toMatch(
    /^PASS  Server: .*:9000\nPASS  Models: nomic-embed-text, qwen2\.5:14b\nPASS  Reply: qwen2\.5:14b answered in [\d.]+s\n$/,
  );
  expect(calls).toHaveLength(0);
});

test("--check fails on the first broken step", async () => {
  const broken = createDependencies({
    createModelClient: () => async () => {
      throw new ModelClientError("timeout", "too slow");
    },
  });
  await expect(main(["--check"], broken.dependencies)).rejects.toThrow("Health check failed.");
  expect(broken.readStdout()).toContain(
    "FAIL  Reply from qwen2.5:14b: Model client error [timeout]: too slow",
  );

  const empty = createDependencies({
    discoverModelServer: async () => ({ baseUrl: "http://127.0.0.1:11434", models: [] }),
  });
  await expect(main(["--check"], empty.dependencies)).rejects.toThrow("Health check failed.");
  expect(empty.readStdout()).toContain("FAIL  Models: none");

  const down = createDependencies({ discoverModelServer: async () => null });
  await expect(
    main(["--check", "--base-url", "http://127.0.0.1:9999"], down.dependencies),
  ).rejects.toThrow("Health check failed.");
  expect(down.readStdout()).toContain("FAIL  Server: http://127.0.0.1:9999");
});

test("formats model client errors without stack output", () => {
  expect(
    formatCliError(
      new ModelClientError(
        "timeout",
        "Model request timed out after 1ms",
      ),
    ),
  ).toBe("Model client error [timeout]: Model request timed out after 1ms");
});

test("auto-detection never sends the API key to a local port", async () => {
  const probes: unknown[] = [];
  const { dependencies, calls } = createDependencies({
    env: { LOCALLM_API_KEY: "secret" },
    discoverModelServer: async (options) => {
      probes.push(options.apiKey);
      return { baseUrl: "http://127.0.0.1:8080", models: ["qwen"] };
    },
  });

  await main(["Hello"], dependencies);

  expect(probes).toEqual([undefined]);
  expect(calls[0]?.options.apiKey).toBeUndefined();
});

test("--allow-write needs --files and is forwarded with it", async () => {
  expect(() => parseCliArgs(["--allow-write", "Hello"])).toThrow("needs --files");

  const { dependencies, calls } = createDependencies();
  await main(["--files", ".", "--allow-write", "Hello"], dependencies);
  expect(calls[0]?.options.allowWrite).toBe(true);
});
