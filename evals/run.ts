/**
 * Scores the harness with a real local model: bun run eval [CLI flags].
 * Takes the same connection and runtime flags as the CLI. Tool results are canned.
 */
import { runAgentWithModel } from "../src/agent";
import { createModelClient, ModelClientError } from "../src/llm";
import {
  formatCliError,
  parseCliArgs,
  resolveCliRuntimeOptions,
  resolveConnection,
} from "../src/main";
import { executeToolCall, type FileAccess, getToolRegistry } from "../src/tools";
import { createToolContext } from "../src/tools/base";
import { cannedResult, CASES, type EvalCase } from "./cases";

const args = parseCliArgs(process.argv.slice(2));
const runtimeOptions = resolveCliRuntimeOptions(args);
const connection = await resolveConnection(args, process.env);
const createClient = (access: FileAccess) =>
  createModelClient(connection.baseUrl, {
    model: connection.model,
    apiKey: connection.apiKey,
    timeoutMs: args.timeoutMs,
    maxOutputTokens: runtimeOptions.maxOutputTokens,
    toolSchemas: getToolRegistry(access).getToolSchemas(),
  });

async function runCase(evalCase: EvalCase) {
  const access = evalCase.files ? { filesRoot: "/", allowWrite: true } : {};
  const client = createClient(access);
  const calls: { tool: string; arguments: Record<string, unknown> }[] = [];
  let requests = 0;
  let badReplies = 0;
  const startedAt = performance.now();
  const problems: string[] = [];

  try {
    const answer = await runAgentWithModel(
      evalCase.input,
      async (messages, options) => {
        requests += 1;
        try {
          return await client(messages, options);
        } catch (error) {
          badReplies += 1;
          throw error;
        }
      },
      {
        ...runtimeOptions,
        history: evalCase.history,
        toolContext: createToolContext(access),
        toolExecutor: async (call, context) => {
          calls.push(call);
          return (
            cannedResult(evalCase, call.tool) ?? executeToolCall(call, context)
          );
        },
      },
    );

    const used = calls.map((call) => call.tool);
    if (!evalCase.answer.every((pattern) => pattern.test(answer))) {
      problems.push(`wrong answer: ${answer}`);
    }
    if (evalCase.tools?.length === 0 && used.length > 0) {
      problems.push(`needless tools: ${used.join(", ")}`);
    }
    const missing = evalCase.tools?.filter((tool) => !used.includes(tool)) ?? [];
    if (missing.length > 0) {
      problems.push(`tools not used: ${missing.join(", ")}`);
    }
    if (evalCase.calls && !evalCase.calls.test(JSON.stringify(calls))) {
      problems.push(`unexpected arguments: ${JSON.stringify(calls)}`);
    }
  } catch (error) {
    if (error instanceof ModelClientError && error.code === "unreachable") {
      throw error;
    }
    problems.push(formatCliError(error));
  }

  return {
    problems,
    requests,
    badReplies,
    seconds: (performance.now() - startedAt) / 1000,
  };
}

console.log(`${connection.baseUrl} · ${connection.model ?? "default model"}\n`);
const results: Awaited<ReturnType<typeof runCase>>[] = [];
for (const evalCase of CASES) {
  const result = await runCase(evalCase);
  results.push(result);
  console.log(
    `${result.problems.length ? "FAIL" : "PASS"}  ${evalCase.name}  (${result.requests} requests, ${result.seconds.toFixed(1)}s)`,
  );
  for (const problem of result.problems) {
    console.log(`      ${problem}`);
  }
}

const sum = (pick: (result: (typeof results)[number]) => number) =>
  results.reduce((total, result) => total + pick(result), 0);
const passed = results.filter((result) => result.problems.length === 0).length;
console.log(
  `\n${passed}/${results.length} passed, ${sum((r) => r.requests)} requests, ${sum((r) => r.badReplies)} unusable replies, ${sum((r) => r.seconds).toFixed(1)}s`,
);
process.exit(passed === results.length ? 0 : 1);
