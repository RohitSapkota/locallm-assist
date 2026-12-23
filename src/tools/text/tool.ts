import { z } from "zod";

import type { ToolDefinition } from "../base";

const MAX_REVERSED_CHARS = 200;

type AnalyzeTextInput = { text: string; count?: string };

export function analyzeText({ text, count }: AnalyzeTextInput) {
  const characters = [
    ...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text),
  ].map(({ segment }) => segment);

  return {
    characters: characters.length,
    charactersWithoutSpaces: characters.filter((character) => character.trim()).length,
    words: text.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu)?.length ?? 0,
    lines: text.split(/\r?\n/).length,
    ...(count
      ? {
          count,
          occurrences: text.toLowerCase().split(count.toLowerCase()).length - 1,
        }
      : {}),
    ...(characters.length <= MAX_REVERSED_CHARS
      ? { reversed: characters.toReversed().join("") }
      : {}),
  };
}

export const analyzeTextTool = {
  name: "analyze_text",
  description:
    "Count the characters, words and lines of a text exactly, count how often a letter or word occurs in it (ignoring case), and reverse it.",
  whenToUse:
    "Use when the user asks how many letters or words something has, or to spell it backwards. Do not count yourself.",
  exampleArgs: { text: "strawberry", count: "r" },
  hint: /\b(how many (\S+ )?(letters?|words?|characters?|times|vowels|[a-z]'s)|word count|character count|backwards|reverse|letters? in)\b/i,
  schema: z.object({
    text: z.string().min(1),
    count: z.string().min(1).optional(),
  }),
  run: async (input) => analyzeText(input),
} satisfies ToolDefinition<AnalyzeTextInput, ReturnType<typeof analyzeText>>;
