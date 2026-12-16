import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolContext } from "@mini-agent/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { repoMapTool } from "./repo-map.js";
import { createReadOnlyTools } from "./tools.js";

let workspace: string;
let outside: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-repo-map-"));
  outside = await mkdtemp(path.join(tmpdir(), "mini-agent-repo-map-out-"));
  await mkdir(path.join(workspace, "src", "nested"), { recursive: true });
  await mkdir(path.join(workspace, "ignored"), { recursive: true });
  await mkdir(path.join(workspace, "dist"), { recursive: true });
  await mkdir(path.join(workspace, "node_modules", "pkg"), { recursive: true });
  await mkdir(path.join(workspace, ".mini-agent"), { recursive: true });
  await mkdir(path.join(workspace, ".git"), { recursive: true });
  await mkdir(path.join(outside, "pkg"), { recursive: true });

  await writeFile(
    path.join(workspace, "src", "a.ts"),
    [
      "export function alpha() { return 1; }",
      "export class Beta {}",
      "export const gamma = 1;",
      "export { delta as Delta };",
      "",
    ].join("\n"),
  );
  await writeFile(
    path.join(workspace, "src", "nested", "b.ts"),
    "export interface Nested {}\n",
  );
  await writeFile(path.join(workspace, "README.md"), "hello\n");
  await writeFile(
    path.join(workspace, ".gitignore"),
    "ignored/\n*.secret.ts\n",
  );
  await writeFile(
    path.join(workspace, "ignored", "hidden.ts"),
    "export const ignored = 1;\n",
  );
  await writeFile(
    path.join(workspace, "dist", "hidden.ts"),
    "export const dist = 1;\n",
  );
  await writeFile(
    path.join(workspace, "node_modules", "pkg", "hidden.ts"),
    "export const dependency = 1;\n",
  );
  await writeFile(
    path.join(workspace, ".mini-agent", "hidden.ts"),
    "export const state = 1;\n",
  );
  await writeFile(
    path.join(workspace, ".git", "hidden.ts"),
    "export const git = 1;\n",
  );
  await writeFile(
    path.join(workspace, "app.secret.ts"),
    "export const secret = 1;\n",
  );
  await writeFile(
    path.join(outside, "pkg", "outside.ts"),
    "export const outside = 1;\n",
  );
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

function context(): ToolContext {
  return {
    workspaceRoot: workspace,
    signal: new AbortController().signal,
  };
}

describe("repo_map", () => {
  it("returns the tree and exported symbols while excluding generated state", async () => {
    const result = await repoMapTool.execute({}, context());

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain("src/");
    expect(result.content).toContain("a.ts");
    expect(result.content).toContain("alpha");
    expect(result.content).toContain("Beta");
    expect(result.content).toContain("gamma");
    expect(result.content).toContain("Delta");
    expect(result.content).toContain("README.md");

    expect(result.content).not.toContain("hidden.ts");
    expect(result.content).not.toContain("app.secret.ts");
    expect(result.content).not.toContain(".mini-agent/");
    expect(result.content).not.toContain(".git/");
    expect(result.content).not.toContain("node_modules/");
    expect(result.content).not.toContain("dist/");
    expect(result.content).not.toContain("ignored/");
  });

  it("reuses the cache until refresh is requested", async () => {
    const first = await repoMapTool.execute({}, context());
    expect(first.content).not.toContain("fresh.ts");

    await writeFile(
      path.join(workspace, "src", "fresh.ts"),
      "export const fresh = 1;\n",
    );

    const cached = await repoMapTool.execute({}, context());
    expect(cached.content).not.toContain("fresh.ts");

    const refreshed = await repoMapTool.execute({ refresh: true }, context());
    expect(refreshed.content).toContain("fresh.ts");
    expect(refreshed.content).toContain("fresh");

    const cache = JSON.parse(
      await readFile(
        path.join(workspace, ".mini-agent", "repo-map.json"),
        "utf8",
      ),
    ) as { version: number };
    expect(cache.version).toBe(1);
  });

  it("caps the output with a truncation notice", async () => {
    const exports = Array.from(
      { length: 1_500 },
      (_, index) => `export const value_${index} = ${index};`,
    );
    await writeFile(path.join(workspace, "src", "big.ts"), exports.join("\n"));

    const result = await repoMapTool.execute({ refresh: true }, context());

    expect(result.content).toContain("[truncated");
    expect(result.content.length).toBeLessThan(20_000);
  });

  // Windows needs privileges to create symlinks; see the support matrix in
  // README.md.
  it.skipIf(process.platform === "win32")(
    "skips symlinks instead of surfacing or following them",
    async () => {
      await writeFile(
        path.join(workspace, "src", "target.ts"),
        "export const linkedSymbol = 1;\n",
      );
      await symlink(
        path.join(workspace, "src", "target.ts"),
        path.join(workspace, "linked.ts"),
        "file",
      );
      await symlink(
        path.join(workspace, "src"),
        path.join(workspace, "linked-dir"),
        "dir",
      );

      const result = await repoMapTool.execute({ refresh: true }, context());

      expect(result.content).not.toContain("linked.ts");
      expect(result.content).not.toContain("linked-dir/");
      expect(result.content).toContain("src/target.ts");
      expect(result.content).not.toContain("linked-dir/a.ts");
    },
  );

  // Windows needs privileges to create symlinks; see the support matrix in
  // README.md.
  it.skipIf(process.platform === "win32")(
    "does not follow symlinks outside the workspace",
    async () => {
      await symlink(outside, path.join(workspace, "linked"), "dir");
      await symlink(
        path.join(outside, "pkg", "outside.ts"),
        path.join(workspace, "linked-file.ts"),
        "file",
      );

      const result = await repoMapTool.execute({ refresh: true }, context());

      expect(result.content).not.toContain("linked/");
      expect(result.content).not.toContain("linked-file.ts");
      expect(result.content).not.toContain("outside.ts");
    },
  );

  it("is part of the read-only tool set", () => {
    expect(repoMapTool.readOnly).toBe(true);
    expect(createReadOnlyTools().map((tool) => tool.name)).toContain(
      "repo_map",
    );
  });
});
