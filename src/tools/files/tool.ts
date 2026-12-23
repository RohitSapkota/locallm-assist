import { z } from "zod";

import type { ToolDefinition } from "../base";
import {
  listFiles,
  readTextFile,
  searchFiles,
  type ListFilesInput,
  type ListFilesResult,
  type ReadFileInput,
  type ReadFileResult,
  type SearchFilesInput,
  type SearchFilesResult,
} from "./service";

const pathSchema = z.string().trim().min(1).max(1_000);

export const listFilesTool = {
  name: "list_files",
  description:
    'List the files and folders directly inside a folder of the user\'s files. Folders end with "/". Omit path for the top folder.',
  whenToUse:
    "Use when the user asks what files exist, or you need to find a file's path before reading it.",
  exampleArgs: {
    path: "docs",
  },
  schema: z.object({ path: pathSchema.optional() }),
  run: async (input, context) => listFiles(input, context),
} satisfies ToolDefinition<ListFilesInput, ListFilesResult>;

export const readFileTool = {
  name: "read_file",
  description:
    "Read a text file from the user's files. Long files come in parts: if the result has nextStartLine, call again with startLine set to it to read on.",
  whenToUse:
    "Use when the user asks about the contents of a file and you know its path.",
  exampleArgs: {
    path: "docs/notes.md",
  },
  schema: z.object({
    path: pathSchema,
    startLine: z.int().min(1).optional(),
  }),
  run: async (input, context) => readTextFile(input, context),
} satisfies ToolDefinition<ReadFileInput, ReadFileResult>;

export const searchFilesTool = {
  name: "search_files",
  description:
    "Search inside the user's text files for an exact word or phrase, ignoring case. Returns matching lines with path and line number. It does not search file names and has no wildcards.",
  whenToUse:
    "Use when you need to find which file mentions something. If truncated is true, narrow it with a longer query or a path.",
  exampleArgs: {
    query: "invoice total",
  },
  schema: z.object({
    query: z.string().trim().min(1).max(200),
    path: pathSchema.optional(),
  }),
  run: async (input, context) => searchFiles(input, context),
} satisfies ToolDefinition<SearchFilesInput, SearchFilesResult>;
