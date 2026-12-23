# locallm-assist

**A small, dependable tool-calling agent for local LLMs.** Ask a question from the command line and a locally hosted model (tuned for Qwen2.5-14B) answers it — calling tools for web search, Wikipedia, weather, dates, maths, conversions and (if you allow it) local files when it needs real facts.

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white) ![Bun](https://img.shields.io/badge/Bun-000?logo=bun&logoColor=white) ![License](https://img.shields.io/badge/license-Apache%202.0-blue)

## Why I built it

Local models are private and cheap to run, but they don't know today's weather, the current time, or anything recent — and they drift or hallucinate tool calls when prompts get long. Instead of reaching for a heavy agent framework, this project asks: *what is the smallest loop that lets a local model answer truthfully?* The answer is a strict JSON protocol, a few well-tested tools, and a bounded, compact prompt. The design reasoning is written up in [docs/locallm-assist-first-principles.md](./docs/locallm-assist-first-principles.md).

## Features

- **Useful tools** — web search, page reading, Wikipedia, weather and forecasts, time and dates, maths, unit and currency conversion, text counting, and opt-in local files
- **Prompted for small models** — a short thought before each decision, worked examples, and a hint naming the tools that fit the request
- **Schema-constrained output** — the server is asked to enforce the JSON protocol while the model generates, with an automatic fallback for servers that can't
- **Recovers from small-model mistakes** — tolerates code fences, `<think>` blocks and surrounding prose, asks the model to fix broken replies, and reuses results instead of repeating calls
- **Always tries to answer** — the last step forbids tools, and a failed review returns the draft instead of an error
- **Bounded prompt** — older tool results are shortened, then dropped, to stay inside the token budget
- **Self-validation** — an optional check pass after new tool evidence before the final answer
- **Interactive chat, piped input and server auto-detection**
- **Works with any OpenAI-compatible endpoint** — llama.cpp, LM Studio, Ollama, vLLM and similar
- **Measurable** — `bun run eval` scores your own model on 17 tasks

## How it works

```mermaid
flowchart LR
    U[CLI request] --> A[Agent loop]
    A -->|compact prompt| M[Local LLM<br/>OpenAI-compatible API]
    M -->|"{type: tool}"| T[Tool registry<br/>web · weather · time · maths · files]
    T -->|tool facts| A
    M -->|"{type: final}"| V[Validation pass]
    V --> O[Answer on stdout]
```

The model replies only in one of two shapes:

```json
{"thought":"Short reasoning","type":"final","text":"Plain-language answer for the user"}
{"thought":"Short reasoning","type":"tool","tool":"tool_name","arguments":{}}
```

## Quick start

Requires [Bun](https://bun.com) and a local model served behind an OpenAI-compatible API. Without `--base-url`, ports 9000, 8080 (llama.cpp), 1234 (LM Studio), 11434 (Ollama) and 8000 (vLLM) on this machine are tried in that order.

```bash
bun install
bun run src/main.ts --check                      # is the model server working?
bun run src/main.ts                              # interactive chat
cat notes.txt | bun run src/main.ts "Summarise this"
bun run src/main.ts --files ~/notes "Which note mentions the lease?"
bun run src/main.ts --files ~/notes --allow-write "Mark call mum as done in todo.md"
bun run src/main.ts -- "What's the weather in Perth, Western Australia?"
bun run src/main.ts -- "Search the web for the latest Bun release notes and summarize the top results."
bun run src/main.ts -- "What time is it in Australia/Perth right now?"
```

Progress is logged to `stderr` with an `[agent]` prefix (model turns, validation passes, tool calls); the final answer goes to `stdout`. Use `--quiet` to hide the progress log.

## CLI options

| Flag | Purpose |
|---|---|
| `--chat` | Interactive chat (default when run without a request in a terminal) |
| `--check` | Check the server, its models and one real reply |
| `--files DIR` | Let the model read files under `DIR` (read-only) |
| `--allow-write` | With `--files`, also create and edit files in `DIR` |
| `--base-url URL` | Model endpoint (http/https); env `LOCALLM_BASE_URL` |
| `--model NAME` | Model name (default: the first one the server lists); env `LOCALLM_MODEL` |
| `--profile local-14b \| default` | Runtime profile |
| `--timeout-ms N` | Model request timeout (default 120000) |
| `--max-steps N` | Maximum agent steps |
| `--context-window N` / `--prompt-budget N` | Context and prompt budgets |
| `--max-output-tokens N` | Output token limit |
| `--validation always \| after_tool \| off` | Validation mode |
| `--quiet` | Suppress progress output |
| `--help` | Show help |

The default `local-14b` profile uses `maxSteps=12`, one validation cycle after new tool evidence, a 32,768-token context window, an 18,000-token prompt budget and 1,500 max output tokens. Unknown flags and invalid values are rejected.

If your server needs a key, set `LOCALLM_API_KEY` together with an explicit base URL. It is never sent to auto-detected servers.

## Tools

| Tool | Source | Notes |
|---|---|---|
| `get_weather` | Open-Meteo geocoding + forecast | Current conditions, or up to 7 days with `days`. Add `country`/`region` for ambiguous cities; common codes like `AU`, `US`, `UK`, `WA` are normalised |
| `search_web` | DuckDuckGo HTML search | Returns titles, URLs and snippets |
| `fetch_page` | Any public web page | Readable text, up to about 6,000 characters. Private and local network addresses are refused |
| `lookup_wikipedia` | English Wikipedia | Article introductions with URLs |
| `calculate` | Built-in parser | Arithmetic, percentages and common functions |
| `convert_units` | Built-in table | Length, weight, volume, area, speed, time, data, energy, power, pressure, temperature |
| `convert_currency` | [Frankfurter](https://frankfurter.dev) | Daily reference rates for major currencies |
| `calculate_date` | Built-in | Weekdays, date offsets and days between dates |
| `analyze_text` | Built-in | Counts letters, words and lines; reverses text |
| `list_files`, `read_file`, `search_files` | Folder given by `--files` | Read-only, confined to that folder; files that look like secrets are refused by name |
| `write_file`, `edit_file` | Same folder, with `--allow-write` | Creates files, adds to them, or replaces one exact passage. Never overwrites a whole file; hidden files are off limits. Edits have no undo, so use a folder with backups or git |
| `get_datetime` | System clock | UTC timestamp plus local or requested IANA timezone |

With `--files` on, `fetch_page` only opens URLs that you wrote or that a search returned, so text in a file or page can't steer the model into leaking file contents through a URL.

To add a tool, create a folder under [`src/tools/`](./src/tools/) and register it in [`src/tools/index.ts`](./src/tools/index.ts).

## Project structure

```
src/
  main.ts       CLI entry point and argument parsing
  chat.ts       Interactive chat
  agent.ts      Agent loop, repair, prompt compaction, validation
  llm.ts        OpenAI-compatible model client
  tools/        One folder per tool + registry
evals/          Model benchmark: cases and runner
docs/           First-principles design write-up
```

## Development

```bash
bun test        # run tests
bun run check   # type check
bun run eval    # score your running model; takes the same flags as the CLI
```

The repo's working standards (first-principles reasoning and a 5-step improvement loop) are in [AGENTS.md](./AGENTS.md).

## License

Apache 2.0
