import { z } from "zod";

import type { ToolDefinition } from "../base";
import {
  editFile,
  listFiles,
  readTextFile,
  searchFiles,
  writeTextFile,
  type EditFileInput,
  type EditFileResult,
  type ListFilesInput,
  type ListFilesResult,
  type ReadFileInput,
  type ReadFileResult,
  type SearchFilesInput,
  type SearchFilesResult,
  type WriteFileInput,
  type WriteFileResult,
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
  hint: /\b(files?|folders?|director(y|ies))\b/i,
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
  hint: /\b(files?|notes?|document)\b|\w\.(md|txt|csv|json|ts|js|py|html|ya?ml|log)\b/i,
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
  hint: /\b(which (file|note)|find|mentions?|search (my|the|through))\b/i,
  schema: z.object({
    query: z.string().trim().min(1).max(200),
    path: pathSchema.optional(),
  }),
  run: async (input, context) => searchFiles(input, context),
} satisfies ToolDefinition<SearchFilesInput, SearchFilesResult>;

export const writeFileTool = {
  name: "write_file",
  description:
    "Create a new text file in the user's files, or add to the end of one with append true. It never replaces an existing file; use edit_file to change one.",
  whenToUse: "Use when the user asks to save, write or create a file, or add to one.",
  exampleArgs: { path: "notes/shopping.md", content: "- milk\n- eggs\n" },
  hint: /\b(save|write|create|add|append)\b.*\b(files?|notes?|list|document)\b|\bto \S+\.\w{2,4}\b/i,
  schema: z.object({
    path: pathSchema,
    content: z.string().min(1).max(100_000),
    append: z.boolean().optional(),
  }),
  run: async (input, context) => writeTextFile(input, context),
} satisfies ToolDefinition<WriteFileInput, WriteFileResult>;

export const editFileTool = {
  name: "edit_file",
  description:
    "Change one passage of an existing text file. find must be copied exactly from read_file and occur only once; it is replaced with replace.",
  whenToUse:
    "Use when the user asks to change, fix or update a file. Read the file first.",
  exampleArgs: { path: "todo.md", find: "- [ ] call mum", replace: "- [x] call mum" },
  hint: /\b(edit|change|replace|update|fix|rename|mark|remove|delete)\b.*(\b(files?|notes?|list|document)\b|\w\.\w{2,4}\b)/i,
  schema: z.object({
    path: pathSchema,
    find: z.string().min(1),
    replace: z.string(),
  }),
  run: async (input, context) => editFile(input, context),
} satisfies ToolDefinition<EditFileInput, EditFileResult>;
