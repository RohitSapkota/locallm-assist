import { z } from "zod";

import { ToolError, type ToolContext, type ToolDefinition } from "../base";
import { excerptErrorBody, readBody, withTimeout } from "../fetch-page/service";

const REQUEST_TIMEOUT_MS = 8_000;
const MAX_ARTICLES = 3;
const MAX_FIRST_EXTRACT_CHARS = 2_500;
const MAX_OTHER_EXTRACT_CHARS = 400;

const responseSchema = z.object({
  query: z
    .object({
      pages: z.array(
        z.object({
          title: z.string(),
          index: z.number(),
          extract: z.string().optional(),
          fullurl: z.string().optional(),
        }),
      ),
    })
    .optional(),
});

type WikipediaInput = { topic: string };
type WikipediaResult = {
  articles: { title: string; url: string | null; summary: string }[];
};

export async function lookupWikipedia(
  { topic }: WikipediaInput,
  context: ToolContext,
): Promise<WikipediaResult> {
  const url = new URL("https://en.wikipedia.org/w/api.php");
  url.search = new URLSearchParams({
    action: "query",
    format: "json",
    formatversion: "2",
    generator: "search",
    gsrsearch: topic,
    gsrlimit: String(MAX_ARTICLES),
    prop: "extracts|info",
    inprop: "url",
    exintro: "1",
    explaintext: "1",
    exlimit: "max",
    redirects: "1",
  }).toString();

  const data = await withTimeout("Wikipedia request", REQUEST_TIMEOUT_MS, async (signal) => {
    const res = await context.fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "locallm-assist/1.0" },
      signal,
    });
    const { text } = await readBody(res);
    if (!res.ok) {
      throw new ToolError(
        "external_service_error",
        `Wikipedia request failed: ${res.status} ${await excerptErrorBody(text)}`,
      );
    }
    return responseSchema.parse(JSON.parse(text));
  });

  const pages = (data.query?.pages ?? []).toSorted((a, b) => a.index - b.index);
  if (pages.length === 0) {
    throw new ToolError(
      "clarification_required",
      `No Wikipedia article found for "${topic}". Try a shorter topic name, or search_web.`,
    );
  }

  return {
    articles: pages.map((page, position) => ({
      title: page.title,
      url: page.fullurl ?? null,
      summary: (page.extract ?? "").slice(
        0,
        position === 0 ? MAX_FIRST_EXTRACT_CHARS : MAX_OTHER_EXTRACT_CHARS,
      ),
    })),
  };
}

export const lookupWikipediaTool = {
  name: "lookup_wikipedia",
  description:
    "Look up a person, place, event, organisation or concept in English Wikipedia. Returns article introductions with URLs.",
  whenToUse:
    "Use when the user asks for background facts about a named topic. Use fetch_page on the article URL if the introduction is not enough. For news or recent changes use search_web.",
  exampleArgs: { topic: "Perth, Western Australia" },
  hint: /\b(who (is|was|were|invented|wrote|founded)|when (was|were|did)|history of|capital of|population of|wikipedia|tell me about)\b/i,
  schema: z.object({ topic: z.string().trim().min(2).max(200) }),
  run: async (input, context) => lookupWikipedia(input, context),
} satisfies ToolDefinition<WikipediaInput, WikipediaResult>;
