import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPermissionPolicy, type ToolContext } from "@mini-agent/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createReadOnlyTools,
  globTool,
  grepTool,
  listDirTool,
  readFileTool,
} from "./index.js";

let workspace: string;
let outside: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-tools-"));
  outside = await mkdtemp(path.join(tmpdir(), "mini-agent-outside-"));
  await mkdir(path.join(workspace, "src"));
  await writeFile(path.join(workspace, "src", "a.ts"), "const needle = 1;\n");
  await writeFile(path.join(workspace, "README.md"), "hello\n");
  await writeFile(path.join(outside, "secret.txt"), "secret\n");
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

function context(): ToolContext {
  return {
    workspaceRoot: workspace,
    signal: new AbortController().signal,
    permissions: createPermissionPolicy("plan"),
  };
}

describe("read_file", () => {
  it("reads files with line numbers", async () => {
    const result = await readFileTool.execute({ path: "README.md" }, context());
    expect(result.content).toContain("1│ hello");
  });

  it("rejects paths outside the workspace", async () => {
    const escaping = path.relative(workspace, path.join(outside, "secret.txt"));
    await expect(
      readFileTool.execute({ path: escaping }, context()),
    ).rejects.toThrow(/escapes the workspace/);
  });
});

describe("list_dir and glob", () => {
  it("lists directory entries", async () => {
    const result = await listDirTool.execute({ path: "." }, context());
    expect(result.content).toContain("src/");
    expect(result.content).toContain("README.md");
  });

  it("finds files by glob", async () => {
    const result = await globTool.execute({ pattern: "**/*.ts" }, context());
    expect(result.content).toContain("src/a.ts");
  });
});

describe("grep", () => {
  it("finds matching lines", async () => {
    const result = await grepTool.execute({ pattern: "needle" }, context());
    expect(result.content).toContain("a.ts");
    expect(result.content).toContain("needle");
  });
});

describe("createReadOnlyTools", () => {
  it("returns the read-only tool set", () => {
    const names = createReadOnlyTools().map((tool) => tool.name);
    expect(names).toEqual([
      "read_file",
      "list_dir",
      "glob",
      "grep",
      "repo_map",
    ]);
  });
});
