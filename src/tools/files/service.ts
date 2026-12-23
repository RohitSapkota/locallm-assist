import {
  appendFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { ToolError, type ToolContext } from "../base";

export type ListFilesInput = { path?: string };
export type ReadFileInput = { path: string; startLine?: number };
export type SearchFilesInput = { query: string; path?: string };

export type WriteFileInput = { path: string; content: string; append?: boolean };
export type WriteFileResult = {
  path: string;
  action: "created" | "appended";
  characters: number;
};
export type EditFileInput = { path: string; find: string; replace: string };
export type EditFileResult = { path: string; action: "edited" };

export type ListFilesResult = {
  path: string;
  /** Paths relative to the root. Directories end with "/". */
  entries: string[];
  /** Entries left out because they are protected, ignored or unreachable. */
  skipped: number;
  truncated: boolean;
};

export type ReadFileResult = {
  path: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  content: string;
  truncated: boolean;
  nextStartLine?: number;
};

export type SearchFilesResult = {
  query: string;
  matches: { path: string; line: number; text: string }[];
  filesScanned: number;
  truncated: boolean;
};

/** Leaves room for the other fields within about 6000 characters per result. */
const MAX_OUTPUT_CHARS = 5_500;
const MAX_LIST_ENTRIES = 200;
const MAX_MATCHES = 50;
const MAX_MATCH_TEXT_CHARS = 200;
const MAX_FILE_BYTES = 1_000_000;
const MAX_SEARCH_ENTRIES = 5_000;
const MAX_SEARCH_BYTES = 50_000_000;

const IGNORED_NAMES = new Set([".git", "node_modules"]);
const PROTECTED_NAMES = new Set([
  ".git",
  ".ssh",
  ".aws",
  ".gnupg",
  ".npmrc",
  ".netrc",
  "_netrc",
  ".pypirc",
  ".git-credentials",
]);
const PROTECTED_PATTERN =
  /^\.env|\.env$|\.(pem|key|p12|pfx)$|^id_(rsa|dsa|ecdsa|ed25519)|_(rsa|dsa|ecdsa|ed25519)$/;

type ResolvedPath = { root: string; absolute: string; path: string };

function isProtected(name: string) {
  const lower = name.toLowerCase();
  return PROTECTED_NAMES.has(lower) || PROTECTED_PATTERN.test(lower);
}

function hasProtectedPart(path: string) {
  return path.split(/[\\/]/).some(isProtected);
}

function toDisplayPath(root: string, absolute: string) {
  return relative(root, absolute).split(sep).join("/") || ".";
}

function isInside(root: string, absolute: string) {
  const path = relative(root, absolute);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

/** Resolves symlinks first, so neither ".." nor a link can leave the root. */
async function resolvePath(
  path: string,
  context: ToolContext,
): Promise<ResolvedPath> {
  if (!context.filesRoot) {
    throw new ToolError(
      "internal_error",
      "File access is not enabled in this session. Answer without the file tools.",
    );
  }

  const root = await realpath(context.filesRoot).catch(() => {
    throw new ToolError(
      "internal_error",
      "The configured files folder does not exist. Answer without the file tools.",
    );
  });
  const absolute = await realpath(resolve(root, path)).catch(() => null);

  // One message for both cases, so it does not reveal what exists outside.
  if (absolute === null || !isInside(root, absolute)) {
    throw new ToolError(
      "validation_error",
      `"${path}" was not found in the files folder. Use a relative path returned by list_files or search_files.`,
    );
  }

  if (
    hasProtectedPart(relative(root, resolve(root, path))) ||
    hasProtectedPart(relative(root, absolute))
  ) {
    throw new ToolError(
      "validation_error",
      `"${path}" is protected because it may contain secrets. Do not try to read it another way.`,
    );
  }

  return { root, absolute, path: toDisplayPath(root, absolute) };
}

/** Returns null for binary content. The caller checks the size first. */
async function readText(absolute: string) {
  const bytes = await readFile(absolute);
  return bytes.includes(0) ? null : bytes.toString("utf8");
}

function splitLines(text: string) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines.at(-1) === "") {
    lines.pop();
  }
  return lines;
}

/** Length once serialized into the tool result, where escapes take extra room. */
function jsonLength(value: unknown) {
  return JSON.stringify(value).length;
}

function cutToJsonLength(text: string, maxLength: number) {
  let cut = text.slice(0, maxLength);
  while (jsonLength(cut) > maxLength) {
    cut = cut.slice(0, Math.floor(cut.length * 0.9));
  }
  return cut;
}

export async function listFiles(
  input: ListFilesInput,
  context: ToolContext,
): Promise<ListFilesResult> {
  const directory = await resolvePath(input.path ?? ".", context);
  if (!(await stat(directory.absolute)).isDirectory()) {
    throw new ToolError(
      "validation_error",
      `"${directory.path}" is a file. Use read_file to read it.`,
    );
  }

  const children = (await readdir(directory.absolute)).sort();
  const entries: string[] = [];
  let skipped = 0;
  let usedChars = 0;
  let truncated = false;

  for (const name of children) {
    if (IGNORED_NAMES.has(name) || isProtected(name)) {
      skipped += 1;
      continue;
    }

    const absolute = join(directory.absolute, name);
    const info = await resolvePath(absolute, context)
      .then((target) => stat(target.absolute))
      .catch(() => null);
    if (!info?.isDirectory() && !info?.isFile()) {
      skipped += 1;
      continue;
    }

    const entry =
      toDisplayPath(directory.root, absolute) + (info.isDirectory() ? "/" : "");
    usedChars += jsonLength(entry) + 1;
    if (entries.length >= MAX_LIST_ENTRIES || usedChars > MAX_OUTPUT_CHARS) {
      truncated = true;
      break;
    }
    entries.push(entry);
  }

  return { path: directory.path, entries, skipped, truncated };
}

export async function readTextFile(
  input: ReadFileInput,
  context: ToolContext,
): Promise<ReadFileResult> {
  const file = await resolvePath(input.path, context);
  const info = await stat(file.absolute);
  if (info.isDirectory()) {
    throw new ToolError(
      "validation_error",
      `"${file.path}" is a directory. Use list_files to see what is in it.`,
    );
  }
  if (!info.isFile()) {
    throw new ToolError(
      "validation_error",
      `"${file.path}" is not a regular file and cannot be read.`,
    );
  }
  if (info.size > MAX_FILE_BYTES) {
    throw new ToolError(
      "validation_error",
      `"${file.path}" is too large to read (${info.size} bytes, limit ${MAX_FILE_BYTES}).`,
    );
  }

  const text = await readText(file.absolute);
  if (text === null) {
    throw new ToolError(
      "validation_error",
      `"${file.path}" is a binary file. Only text files can be read.`,
    );
  }

  const lines = splitLines(text);
  const startLine = input.startLine ?? 1;
  if (startLine > Math.max(lines.length, 1)) {
    throw new ToolError(
      "validation_error",
      `startLine ${startLine} is past the end of "${file.path}", which has ${lines.length} lines.`,
    );
  }

  const selected: string[] = [];
  let usedChars = 0;
  let lineWasCut = false;
  for (const line of lines.slice(startLine - 1)) {
    usedChars += jsonLength(line);
    if (usedChars > MAX_OUTPUT_CHARS) {
      // A single oversized line is cut, so reading can still move past it.
      if (selected.length === 0) {
        selected.push(
          `${cutToJsonLength(line, MAX_OUTPUT_CHARS)} [rest of line cut]`,
        );
        lineWasCut = true;
      }
      break;
    }
    selected.push(line);
  }

  const endLine = startLine - 1 + selected.length;
  const hasMoreLines = endLine < lines.length;

  return {
    path: file.path,
    startLine,
    endLine,
    totalLines: lines.length,
    content: selected.join("\n"),
    truncated: hasMoreLines || lineWasCut,
    ...(hasMoreLines && { nextStartLine: endLine + 1 }),
  };
}

function excerptAround(line: string, index: number) {
  const start =
    line.length <= MAX_MATCH_TEXT_CHARS
      ? 0
      : Math.max(0, index - MAX_MATCH_TEXT_CHARS / 4);
  return line.slice(start, start + MAX_MATCH_TEXT_CHARS).trim();
}

export async function searchFiles(
  input: SearchFilesInput,
  context: ToolContext,
): Promise<SearchFilesResult> {
  const start = await resolvePath(input.path ?? ".", context);
  const query = input.query.toLowerCase();
  const matches: SearchFilesResult["matches"] = [];
  const pending = [start.absolute];
  let visited = 0;
  let filesScanned = 0;
  let bytesRead = 0;
  let usedChars = 0;
  const finish = (truncated: boolean) => ({
    query: input.query,
    matches,
    filesScanned,
    truncated,
  });

  for (const absolute of pending) {
    visited += 1;
    if (visited > MAX_SEARCH_ENTRIES || bytesRead > MAX_SEARCH_BYTES) {
      return finish(true);
    }

    let text: string | null;
    try {
      const info = await stat(absolute);
      if (info.isDirectory()) {
        const children = await readdir(absolute, { withFileTypes: true });
        for (const child of children.sort((a, b) => (a.name < b.name ? -1 : 1))) {
          // Links are not followed: targets inside the root are found directly.
          if (
            (child.isFile() || child.isDirectory()) &&
            !IGNORED_NAMES.has(child.name) &&
            !isProtected(child.name)
          ) {
            pending.push(join(absolute, child.name));
          }
        }
        continue;
      }
      if (!info.isFile() || info.size > MAX_FILE_BYTES) {
        continue;
      }

      bytesRead += info.size;
      text = await readText(absolute);
    } catch {
      // Unreadable or just deleted: keep searching the rest.
      continue;
    }

    if (text === null) {
      continue;
    }
    filesScanned += 1;

    for (const [index, line] of splitLines(text).entries()) {
      const column = line.toLowerCase().indexOf(query);
      if (column === -1) {
        continue;
      }

      const match = {
        path: toDisplayPath(start.root, absolute),
        line: index + 1,
        text: excerptAround(line, column),
      };
      usedChars += jsonLength(match) + 1;
      if (matches.length >= MAX_MATCHES || usedChars > MAX_OUTPUT_CHARS) {
        return finish(true);
      }
      matches.push(match);
    }
  }

  return finish(false);
}

/**
 * Hidden files are off limits for writing: shells, git and editors run or obey
 * them, so a misled model could change what the user's machine does.
 */
function assertWritable(path: string, context: ToolContext) {
  if (!context.allowWrite) {
    throw new ToolError(
      "internal_error",
      "Writing files is not enabled in this session. Give the text in your answer instead.",
    );
  }

  const parts = path.split(/[\\/]/).filter((part) => part && part !== ".");
  if (
    parts.some(
      (part) =>
        part.startsWith(".") || IGNORED_NAMES.has(part.toLowerCase()) || isProtected(part),
    )
  ) {
    throw new ToolError(
      "validation_error",
      `"${path}" cannot be written: hidden, protected and parent folders are off limits. Use a path such as notes/list.md.`,
    );
  }
}

async function resolveWritableFile(path: string, context: ToolContext) {
  const target = await resolvePath(path, context);
  // Checked again after links are resolved.
  assertWritable(target.path, context);
  const info = await stat(target.absolute);
  if (!info.isFile() || info.size > MAX_FILE_BYTES) {
    throw new ToolError(
      "validation_error",
      `"${target.path}" is not a text file that can be changed.`,
    );
  }
  return target;
}

/** Creates missing folders one by one, so none is made through a link that leaves the root. */
async function createParentFolder(path: string, context: ToolContext) {
  const parent = dirname(path);
  if (parent === ".") {
    return (await resolvePath(".", context)).absolute;
  }

  const container = await createParentFolder(parent, context);
  const absolute = join(container, parent.split("/").at(-1)!);
  await mkdir(absolute, { recursive: true });
  const resolved = await resolvePath(absolute, context);
  assertWritable(resolved.path, context);
  return resolved.absolute;
}

export async function writeTextFile(
  input: WriteFileInput,
  context: ToolContext,
): Promise<WriteFileResult> {
  assertWritable(input.path, context);
  const characters = input.content.length;
  if (input.append) {
    const existing = await resolveWritableFile(input.path, context).catch((error) => {
      throw error instanceof ToolError && error.message.includes("was not found")
        ? new ToolError(
            "validation_error",
            `"${input.path}" does not exist. Leave out append to create it.`,
          )
        : error;
    });
    await appendFile(existing.absolute, input.content);
    return { path: existing.path, action: "appended", characters };
  }

  const root = (await resolvePath(".", context)).absolute;
  const path = relative(root, resolve(root, input.path)).split(sep).join("/");
  if (!path || path.startsWith("../")) {
    throw new ToolError("validation_error", `"${input.path}" is not inside the files folder.`);
  }

  const absolute = join(await createParentFolder(path, context), path.split("/").at(-1)!);
  if (await lstat(absolute).catch(() => null)) {
    throw new ToolError(
      "validation_error",
      `"${path}" already exists. Use edit_file to change it, append true to add to it, or another name.`,
    );
  }
  await writeFile(absolute, input.content, { flag: "wx" });
  return { path, action: "created", characters };
}

export async function editFile(
  input: EditFileInput,
  context: ToolContext,
): Promise<EditFileResult> {
  assertWritable(input.path, context);
  const target = await resolveWritableFile(input.path, context);
  const text = await readText(target.absolute);
  // read_file shows every line break as \n, so match the file's own style.
  const crlf = Boolean(text?.includes("\r\n"));
  const toFileStyle = (value: string) =>
    crlf ? value.replace(/\r?\n/g, "\r\n") : value;
  const parts = text?.split(toFileStyle(input.find));
  if (!parts || parts.length !== 2) {
    throw new ToolError(
      "validation_error",
      !parts
        ? `"${target.path}" is not a text file.`
        : parts.length === 1
          ? `The find text is not in "${target.path}". Read the file and copy the passage exactly.`
          : `The find text occurs ${parts.length - 1} times in "${target.path}". Include more of the surrounding text.`,
    );
  }

  await writeFile(target.absolute, parts.join(toFileStyle(input.replace)));
  return { path: target.path, action: "edited" };
}
