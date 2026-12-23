import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getToolRegistry } from "./tools";
import { createToolContext, type ToolContext } from "./tools/base";
import { editFileTool, writeFileTool } from "./tools/files/tool";

let base: string;
let root: string;
let context: ToolContext;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "locallm-write-"));
  root = join(base, "root");
  await mkdir(root);
  await mkdir(join(base, "outside"));
  await writeFile(join(base, "outside/target.txt"), "outside");
  context = createToolContext({ filesRoot: root, allowWrite: true });
});

afterEach(() => rm(base, { recursive: true, force: true }));

const read = (path: string) => readFile(join(root, path), "utf8");

test("creates files with missing folders, appends, and never overwrites", async () => {
  await expect(
    writeFileTool.run({ path: "a/b/list.md", content: "one\n" }, context),
  ).resolves.toEqual({ path: "a/b/list.md", action: "created", characters: 4 });
  await writeFileTool.run({ path: "a/b/list.md", content: "two\n", append: true }, context);
  expect(await read("a/b/list.md")).toBe("one\ntwo\n");

  await expect(
    writeFileTool.run({ path: "a/b/list.md", content: "gone" }, context),
  ).rejects.toThrow("already exists");
  await expect(
    writeFileTool.run({ path: "none.md", content: "x", append: true }, context),
  ).rejects.toThrow("does not exist");
});

test("edits one exact passage and keeps CRLF line endings", async () => {
  await writeFile(join(root, "todo.md"), "a\r\nb\r\nc c\r\n");
  await editFileTool.run({ path: "todo.md", find: "a\nb", replace: "$&\nB" }, context);
  expect(await read("todo.md")).toBe("$&\r\nB\r\nc c\r\n");

  await expect(
    editFileTool.run({ path: "todo.md", find: "c", replace: "d" }, context),
  ).rejects.toThrow("occurs 2 times");
  await expect(
    editFileTool.run({ path: "todo.md", find: "zzz", replace: "d" }, context),
  ).rejects.toThrow("is not in");
});

test("cannot write outside the root or to hidden and protected files", async () => {
  await symlink(join(base, "outside"), join(root, "link"));
  await symlink(join(base, "outside/target.txt"), join(root, "link.txt"));
  await mkdir(join(root, ".git"));
  await symlink(join(root, ".git"), join(root, "innocent"));

  for (const path of [
    "../outside/new.txt",
    join(base, "outside/new.txt"),
    "link/new.txt",
    "link/sub/new.txt",
    "link.txt",
    ".git/hooks/pre-commit",
    "innocent/config",
    ".bashrc",
    "server.pem",
    "node_modules/x.js",
    ".",
  ]) {
    await expect(writeFileTool.run({ path, content: "x" }, context)).rejects.toThrow();
    await expect(
      writeFileTool.run({ path, content: "x", append: true }, context),
    ).rejects.toThrow();
  }
  await expect(
    editFileTool.run({ path: "link.txt", find: "outside", replace: "x" }, context),
  ).rejects.toThrow();
  expect(await readdir(join(base, "outside"))).toEqual(["target.txt"]);
  expect(await readFile(join(base, "outside/target.txt"), "utf8")).toBe("outside");
  expect(await readdir(join(root, ".git"))).toEqual([]);
});

test("write tools are neither offered nor usable without permission", async () => {
  const readOnly = createToolContext({ filesRoot: root });
  expect(getToolRegistry(readOnly).findTool("write_file")).toBeUndefined();
  expect(getToolRegistry({ allowWrite: true }).findTool("write_file")).toBeUndefined();
  expect(getToolRegistry(context).findTool("edit_file")).toBeDefined();
  await expect(
    writeFileTool.run({ path: "a.md", content: "x" }, readOnly),
  ).rejects.toThrow("not enabled");
});
