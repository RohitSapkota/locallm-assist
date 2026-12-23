import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createToolContext, ToolError, type ToolContext } from "./tools/base";
import {
  listFilesTool,
  readFileTool,
  searchFilesTool,
} from "./tools/files/tool";

let base: string;
let root: string;
let context: ToolContext;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "locallm-files-"));
  root = join(base, "root");
  context = createToolContext({ filesRoot: root });

  const files: Record<string, string | Uint8Array> = {
    "outside/secret.txt": "needle outside",
    "root-sibling/secret.txt": "needle sibling",
    "root/notes.md": "first\r\nThe Needle is here\n",
    "root/empty.txt": "",
    "root/docs/guide.md": `${"x".repeat(1_000)} needle ${"y".repeat(1_000)}\n`,
    "root/image.bin": new Uint8Array([1, 0, 2]),
    "root/.env.local": "needle",
    "root/server.pem": "needle",
    "root/ID_RSA": "needle",
    "root/.ssh/config": "needle",
    "root/.git/config": "needle",
    "root/node_modules/pkg/index.js": "needle",
    "root/big/long.txt": Array.from({ length: 2_000 }, (_, i) => `line "${i + 1}"`).join("\n"),
    "root/big/wide.txt": `${'"'.repeat(20_000)}\nnext`,
    "root/big/huge.txt": "a".repeat(1_000_001),
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(base, path, ".."), { recursive: true });
    await writeFile(join(base, path), content);
  }

  await symlink(join(base, "outside"), join(root, "escape-dir"));
  await symlink(join(base, "outside/secret.txt"), join(root, "escape.txt"));
  await symlink(join(root, ".env.local"), join(root, "innocent.txt"));
  await symlink(join(root, "notes.md"), join(root, "alias.md"));
  await symlink(root, join(root, "docs/loop"));
});

afterAll(() => rm(base, { recursive: true, force: true }));

async function errorOf(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ToolError);
  return (error as ToolError).message;
}

test("lists one folder and leaves out ignored, protected and escaping entries", async () => {
  await expect(listFilesTool.run({}, context)).resolves.toEqual({
    path: ".",
    entries: [
      "alias.md",
      "big/",
      "docs/",
      "empty.txt",
      "image.bin",
      "notes.md",
    ],
    // .env.local .git .ssh ID_RSA escape-dir escape.txt innocent.txt node_modules server.pem
    skipped: 9,
    truncated: false,
  });
  expect((await listFilesTool.run({ path: "docs" }, context)).entries).toEqual([
    "docs/guide.md",
    "docs/loop/",
  ]);
});

test("rejects every path that leaves the root with the same message", async () => {
  for (const path of [
    "..",
    "../outside/secret.txt",
    "../root-sibling/secret.txt",
    "docs/../../outside/secret.txt",
    join(base, "outside/secret.txt"),
    "/etc/passwd",
    "escape.txt",
    "escape-dir/secret.txt",
    "missing.txt",
    "bad\0path",
  ]) {
    for (const run of [
      () => readFileTool.run({ path }, context),
      () => listFilesTool.run({ path }, context),
      () => searchFilesTool.run({ query: "needle", path }, context),
    ]) {
      expect(await errorOf(run())).toContain("was not found in the files folder");
    }
  }
});

test("refuses likely secrets, also through a link", async () => {
  for (const path of [
    ".env.local",
    "server.pem",
    "ID_RSA",
    ".ssh/config",
    ".git/config",
    "innocent.txt",
    "docs/loop/.env.local",
  ]) {
    expect(await errorOf(readFileTool.run({ path }, context))).toContain("protected");
  }
});

test("reads a file, a link inside the root, and an absolute path inside the root", async () => {
  const expected = {
    path: "notes.md",
    startLine: 1,
    endLine: 2,
    totalLines: 2,
    content: "first\nThe Needle is here",
    truncated: false,
  };
  for (const path of ["notes.md", "alias.md", join(root, "notes.md")]) {
    expect(await readFileTool.run({ path }, context)).toEqual(expected);
  }
  expect(await readFileTool.run({ path: "empty.txt" }, context)).toMatchObject({
    totalLines: 0,
    content: "",
    truncated: false,
  });
});

test("pages through a long file without losing or repeating lines", async () => {
  const lines: string[] = [];
  let startLine: number | undefined = 1;
  while (startLine) {
    const page: Awaited<ReturnType<typeof readFileTool.run>> =
      await readFileTool.run({ path: "big/long.txt", startLine }, context);
    expect(JSON.stringify(page).length).toBeLessThanOrEqual(6_000);
    expect(page.truncated).toBe(page.nextStartLine !== undefined);
    lines.push(...page.content.split("\n"));
    startLine = page.nextStartLine;
  }
  expect(lines).toHaveLength(2_000);
  expect(lines.at(-1)).toBe('line "2000"');
});

test("cuts a single oversized line and can continue after it", async () => {
  const page = await readFileTool.run({ path: "big/wide.txt" }, context);
  expect(JSON.stringify(page).length).toBeLessThanOrEqual(6_000);
  expect(page.content).toEndWith("[rest of line cut]");
  expect(page).toMatchObject({ truncated: true, nextStartLine: 2 });
});

test("explains files that cannot be read", async () => {
  const messageFor = (path: string, startLine?: number) =>
    errorOf(readFileTool.run({ path, startLine }, context));

  expect(await messageFor("docs")).toContain("list_files");
  expect(await messageFor("image.bin")).toContain("binary");
  expect(await messageFor("big/huge.txt")).toContain("too large");
  expect(await messageFor("notes.md", 3)).toContain("has 2 lines");
  expect(await errorOf(listFilesTool.run({ path: "notes.md" }, context))).toContain(
    "read_file",
  );
});

test("searches text without case and only in allowed files", async () => {
  const result = await searchFilesTool.run({ query: "nEEdle" }, context);
  expect(result.truncated).toBe(false);
  expect(result.matches.map(({ path, line }) => `${path}:${line}`)).toEqual([
    "notes.md:2",
    "docs/guide.md:1",
  ]);
  expect(result.matches[1]?.text).toContain("needle");
  expect(result.matches[1]?.text.length).toBeLessThanOrEqual(200);

  const scoped = await searchFilesTool.run({ query: "needle", path: "notes.md" }, context);
  expect(scoped.matches).toHaveLength(1);
  expect((await searchFilesTool.run({ query: "n.*dle" }, context)).matches).toEqual([]);
});

test("bounds search and list output", async () => {
  const search = await searchFilesTool.run({ query: "line" }, context);
  expect(search.truncated).toBe(true);
  expect(search.matches.length).toBeLessThanOrEqual(50);
  expect(JSON.stringify(search).length).toBeLessThanOrEqual(6_000);

  const many = join(base, "many");
  await mkdir(many);
  await Promise.all(
    Array.from({ length: 250 }, (_, i) => writeFile(join(many, `${i}.txt`), "")),
  );
  const list = await listFilesTool.run({}, createToolContext({ filesRoot: many }));
  expect(list.entries).toHaveLength(200);
  expect(list.truncated).toBe(true);
});

test("is disabled without a files root", async () => {
  const disabled = createToolContext();
  for (const run of [
    () => listFilesTool.run({}, disabled),
    () => readFileTool.run({ path: "notes.md" }, disabled),
    () => searchFilesTool.run({ query: "needle" }, disabled),
  ]) {
    expect(await errorOf(run())).toContain("not enabled");
  }
});
