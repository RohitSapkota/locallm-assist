import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

import type { ConversationTurn } from "./agent";

const MAX_HISTORY_TURNS = 10;
const CHAT_HELP = [
  "/new   Start a new conversation",
  "/help  Show this help",
  "/exit  Leave (or Ctrl-D)",
  "Ctrl-C cancels a running request, or leaves when idle.",
].join("\n");

type ChatOptions = {
  stdin: Readable & { isTTY?: boolean };
  /** Receives answers only, so they can be redirected. */
  stdout: Writable;
  /** Receives the prompt, notices and errors. */
  stderr: Writable & { isTTY?: boolean };
  firstMessage?: string | null;
  formatError: (error: unknown) => string;
  ask: (
    message: string,
    turn: { history: ConversationTurn[]; signal: AbortSignal },
  ) => Promise<string>;
};

export async function runChat({
  stdin,
  stdout,
  stderr,
  firstMessage,
  formatError,
  ask,
}: ChatOptions) {
  const readline = createInterface({
    input: stdin,
    output: stderr,
    terminal: Boolean(stdin.isTTY && stderr.isTTY),
    prompt: "> ",
  });
  // Lines typed during a request wait here for their turn.
  const lines: string[] = [];
  let history: ConversationTurn[] = [];
  let running: AbortController | null = null;
  let closed = false;
  let wake = () => {};

  readline.on("line", (line) => {
    lines.push(line);
    wake();
  });
  readline.on("close", () => {
    closed = true;
    wake();
  });
  const interrupt = () => {
    if (running) {
      running.abort();
    } else {
      lines.length = 0;
      readline.close();
    }
  };
  // Readline reports Ctrl-C itself in terminal mode; otherwise it is a signal.
  readline.on("SIGINT", interrupt);
  process.on("SIGINT", interrupt);

  const nextLine = async () => {
    if (lines.length === 0 && !closed) {
      readline.prompt();
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
    return lines.shift();
  };

  const runTurn = async (message: string) => {
    const controller = new AbortController();
    running = controller;
    try {
      const answer = await ask(message, { history, signal: controller.signal });
      stdout.write(`${answer}\n`);
      history = [...history, { user: message, assistant: answer }].slice(
        -MAX_HISTORY_TURNS,
      );
    } catch (error) {
      stderr.write(
        `${controller.signal.aborted ? "Cancelled." : formatError(error)}\n`,
      );
    } finally {
      running = null;
    }
  };

  try {
    stderr.write("Chat started. /help lists commands.\n");
    let line: string | undefined = firstMessage ?? "";
    for (; line !== undefined; line = await nextLine()) {
      const message = line.trim();
      if (message === "/exit") {
        break;
      } else if (message === "/new") {
        history = [];
        stderr.write("Started a new conversation.\n");
      } else if (message === "/help") {
        stderr.write(`${CHAT_HELP}\n`);
      } else if (/^\/\w+$/.test(message)) {
        stderr.write(`Unknown command: ${message}. /help lists commands.\n`);
      } else if (message) {
        await runTurn(message);
      }
    }
  } finally {
    process.off("SIGINT", interrupt);
    readline.close();
  }
}
