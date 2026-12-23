import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";

import type { ConversationTurn } from "./agent";
import { runChat } from "./chat";

type Ask = Parameters<typeof runChat>[0]["ask"];

function readText(stream: PassThrough) {
  let text = "";
  for (let chunk = stream.read(); chunk !== null; chunk = stream.read()) {
    text += chunk;
  }
  return text;
}

function startChat(ask: Ask, firstMessage?: string) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const done = runChat({
    stdin,
    stdout,
    stderr,
    firstMessage,
    ask,
    formatError: (error) => `Error: ${(error as Error).message}`,
  });
  return {
    stdin,
    done,
    readStdout: () => readText(stdout),
    readStderr: () => readText(stderr),
  };
}

test("keeps history, resets it with /new and ends at end of input", async () => {
  const seen: { message: string; history: ConversationTurn[] }[] = [];
  const chat = startChat(async (message, { history }) => {
    seen.push({ message, history });
    return message.toUpperCase();
  }, "one");
  chat.stdin.end("two\n\n/help\n/what\n/new\nthree\n");
  await chat.done;

  expect(seen).toEqual([
    { message: "one", history: [] },
    { message: "two", history: [{ user: "one", assistant: "ONE" }] },
    { message: "three", history: [] },
  ]);
  expect(chat.readStdout()).toBe("ONE\nTWO\nTHREE\n");
  const notices = chat.readStderr();
  expect(notices).toContain("/exit");
  expect(notices).toContain("Unknown command: /what");
});

test("/exit stops before later lines", async () => {
  const asked: string[] = [];
  const chat = startChat(async (message) => {
    asked.push(message);
    return "ok";
  });
  chat.stdin.write("one\n/exit\ntwo\n");
  await chat.done;

  expect(asked).toEqual(["one"]);
});

test("a failed turn is reported, left out of history and does not end the chat", async () => {
  const histories: ConversationTurn[][] = [];
  const chat = startChat(async (message, { history }) => {
    histories.push(history);
    if (message === "bad") {
      throw new Error("server down");
    }
    return "ok";
  });
  chat.stdin.end("bad\ngood\n");
  await chat.done;

  expect(histories).toEqual([[], []]);
  expect(chat.readStdout()).toBe("ok\n");
  expect(chat.readStderr()).toContain("Error: server down");
});

test("Ctrl-C cancels a running request, then leaves when idle", async () => {
  const listenersBefore = process.listenerCount("SIGINT");
  const chat = startChat(
    (_message, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
        queueMicrotask(() => process.emit("SIGINT"));
      }),
  );
  chat.stdin.write("slow\n");
  await Bun.sleep(20);
  expect(chat.readStderr()).toContain("Cancelled.");

  process.emit("SIGINT");
  await chat.done;
  expect(process.listenerCount("SIGINT")).toBe(listenersBefore);
});
