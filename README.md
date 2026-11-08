# locallm-assist

**A small, dependable tool-calling agent for local LLMs.** Ask a question from the command line and a locally hosted model (tuned for Qwen2.5-14B) answers it — calling live tools for weather, web search and time when it needs real-world facts.

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white) ![Bun](https://img.shields.io/badge/Bun-000?logo=bun&logoColor=white) ![License](https://img.shields.io/badge/license-Apache%202.0-blue)

## Why I built it

Local models are private and cheap to run, but they don't know today's weather, the current time, or anything recent — and they drift or hallucinate tool calls when prompts get long. Instead of reaching for a heavy agent framework, this project asks: *what is the smallest loop that lets a local model answer truthfully?* The answer is a strict JSON protocol, a few well-tested tools, and a bounded, compact prompt. The design reasoning is written up in [docs/locallm-assist-first-principles.md](./docs/locallm-assist-first-principles.md).

## Features

- **Live tools** — `get_weather` (Open-Meteo), `search_web` (DuckDuckGo) and `get_datetime` (any IANA timezone)
- **Strict JSON protocol** — the model either answers or requests exactly one tool call; responses are validated with Zod
- **Built for small models** — compact prompt rebuilt each turn from the request plus a bounded summary of tool facts, so context doesn't balloon
- **Self-validation** — an optional check pass after new tool evidence before the final answer
- **Runtime profiles** — `local-14b` (default, low latency) or `default` (two-cycle, always-validate)
- **Works with any OpenAI-compatible endpoint** — llama.cpp, LM Studio, vLLM and similar
- **Modular tools** — each tool lives in its own folder under `src/tools/`
- **Tested** — unit tests for the agent loop, model client, CLI and every tool

## How it works

```mermaid
flowchart LR
    U[CLI request] --> A[Agent loop]
    A -->|compact prompt| M[Local LLM<br/>OpenAI-compatible API]
    M -->|"{type: tool}"| T[Tool registry<br/>weather · web search · datetime]
    T -->|tool facts| A
    M -->|"{type: final}"| V[Validation pass]
    V --> O[Answer on stdout]
```

The model replies only in one of two shapes:

```json
{"type":"final","text":"Plain-language answer for the user"}
{"type":"tool","tool":"tool_name","arguments":{}}
```

## Quick start

Requires [Bun](https://bun.com) and a local model served behind an OpenAI-compatible API (default `http://127.0.0.1:9000`).

```bash
bun install
bun run src/main.ts -- "What's the weather in Perth, Western Australia?"
bun run src/main.ts -- "Search the web for the latest Bun release notes and summarize the top results."
bun run src/main.ts -- "What time is it in Australia/Perth right now?"
```

Progress is logged to `stderr` with an `[agent]` prefix (model turns, validation passes, tool calls); the final answer goes to `stdout`. Use `--quiet` to hide the progress log.

## CLI options

| Flag | Purpose |
|---|---|
| `--base-url URL` | Model endpoint (http/https) |
| `--model NAME` | Explicit model name |
| `--profile local-14b \| default` | Runtime profile |
| `--timeout-ms N` | Request timeout |
| `--max-steps N` | Maximum agent steps |
| `--context-window N` / `--prompt-budget N` | Context and prompt budgets |
| `--max-output-tokens N` | Output token limit |
| `--validation always \| after_tool \| off` | Validation mode |
| `--quiet` | Suppress progress output |
| `--help` | Show help |

The default `local-14b` profile uses `maxSteps=4`, one validation cycle after new tool evidence, a 32,768-token context window, an 18,000-token prompt budget and 640 max output tokens. Unknown flags and invalid values are rejected.

## Tools

| Tool | Source | Notes |
|---|---|---|
| `get_weather` | Open-Meteo geocoding + forecast | Add `country`/`region` for ambiguous cities; common codes like `AU`, `US`, `UK`, `WA` are normalised |
| `search_web` | DuckDuckGo HTML search | Returns titles, URLs and snippets |
| `get_datetime` | System clock | UTC timestamp plus local or requested IANA timezone |

To add a tool, create a folder under [`src/tools/`](./src/tools/) and register it in [`src/tools/index.ts`](./src/tools/index.ts).

## Project structure

```
src/
  main.ts       CLI entry point and argument parsing
  agent.ts      Agent loop, prompt compaction, validation
  llm.ts        OpenAI-compatible model client
  tools/        One folder per tool + registry
docs/           First-principles design write-up
```

## Development

```bash
bun test        # run tests
bun run check   # type check
```

The repo's working standards (first-principles reasoning and a 5-step improvement loop) are in [AGENTS.md](./AGENTS.md).

## License

Apache 2.0
