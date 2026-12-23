import { z } from "zod";

import type { ToolDefinition } from "../base";
import {
  fetchPage,
  type FetchPageInput,
  type FetchPageResult,
} from "./service";

const fetchPageSchema = z.object({
  url: z.string().trim().min(1),
  find: z.string().trim().optional(),
});

export const fetchPageTool = {
  name: "fetch_page",
  description:
    "Read the text of one public web page. Long pages are cut short; pass find to get the passages that match those words instead of the start.",
  whenToUse:
    "Use when the user gives a URL, or when search result snippets are not enough to answer and a result should be read.",
  exampleArgs: {
    url: "https://example.com/article",
    find: "release date",
  },
  hint: /https?:\/\//i,
  schema: fetchPageSchema,
  run: async (input, context) => fetchPage(input, context),
} satisfies ToolDefinition<FetchPageInput, FetchPageResult>;
