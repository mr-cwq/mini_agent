import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type WorkspaceVisitor, walkWorkspace } from "./workspace-walker.js";

let workspace: string;
let outside: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-walker-"));
  outside = await mkdtemp(path.join(tmpdir(), "mini-agent-walker-out-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

interface RecordedEntry {
  kind: "directory" | "file" | "oversized";
  path: string;
  symlink: boolean;
}

function recorder(entries: RecordedEntry[]): WorkspaceVisitor {
  return {
    onDirectory(entry) {
      entries.push({
        kind: "directory",
        path: entry.relativePath,
        symlink: entry.symlink,
      });
    },
    onFile(entry) {
      entries.push({
        kind: "file",
        path: entry.relativePath,
        symlink: entry.symlink,
      });
    },
    onOversizedFile(entry) {
      entries.push({
        kind: "oversized",
        path: entry.relativePath,
        symlink: entry.symlink,
      });
    },
  };
}

describe("walkWorkspace", () => {
  it("applies fixed excludes and the root .gitignore", async () => {
    await writeFile(
      path.join(workspace, ".gitignore"),
      "ignored.txt\nignored-dir/\n",
    );
    await writeFile(path.join(workspace, "kept.txt"), "keep");
    await writeFile(path.join(workspace, "ignored.txt"), "skip");
    await mkdir(path.join(workspace, "ignored-dir"));
    await writeFile(path.join(workspace, "ignored-dir", "hidden.txt"), "skip");
    await writeFile(path.join(workspace, ".env"), "secret");
    await writeFile(path.join(workspace, "secret.pem"), "secret");
    await mkdir(path.join(workspace, "node_modules"));
    await writeFile(path.join(workspace, "node_modules", "dep.js"), "skip");
    await mkdir(path.join(workspace, "dist"));
    await writeFile(path.join(workspace, "dist", "out.js"), "skip");
    await mkdir(path.join(workspace, ".mini-agent"));
    await writeFile(path.join(workspace, ".mini-agent", "state.json"), "skip");

    const entries: RecordedEntry[] = [];
    await walkWorkspace({ workspaceRoot: workspace }, recorder(entries));

    const paths = entries.map((entry) => entry.path);
    expect(paths).toEqual(expect.arrayContaining([".gitignore", "kept.txt"]));
    expect(paths).not.toContain("ignored.txt");
    expect(paths).not.toContain("ignored-dir");
    expect(paths).not.toContain("ignored-dir/hidden.txt");
    expect(paths).not.toContain(".env");
    expect(paths).not.toContain("secret.pem");
    expect(paths).not.toContain("node_modules");
    expect(paths).not.toContain("dist");
    expect(paths).not.toContain(".mini-agent");
  });

  it("does not let gitignore negations re-include fixed exclusions", async () => {
    await writeFile(
      path.join(workspace, ".gitignore"),
      "!node_modules/\n!.env\n",
    );
    await mkdir(path.join(workspace, "node_modules"));
    await writeFile(path.join(workspace, "node_modules", "dep.js"), "skip");
    await writeFile(path.join(workspace, ".env"), "secret");

    const entries: RecordedEntry[] = [];
    await walkWorkspace({ workspaceRoot: workspace }, recorder(entries));

    expect(entries.map((entry) => entry.path)).not.toContain("node_modules");
    expect(entries.map((entry) => entry.path)).not.toContain(".env");
  });

  it("visits directories in sorted pre-order with sorted siblings", async () => {
    await writeFile(path.join(workspace, "b.txt"), "b");
    await writeFile(path.join(workspace, "a.txt"), "a");
    await mkdir(path.join(workspace, "zdir"));
    await writeFile(path.join(workspace, "zdir", "f.txt"), "f");
    await mkdir(path.join(workspace, "adir"));
    await writeFile(path.join(workspace, "adir", "c.txt"), "c");

    const entries: RecordedEntry[] = [];
    await walkWorkspace({ workspaceRoot: workspace }, recorder(entries));

    expect(entries.map((entry) => entry.path)).toEqual([
      "a.txt",
      "adir",
      "adir/c.txt",
      "b.txt",
      "zdir",
      "zdir/f.txt",
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "keeps in-workspace symlinks without descending and skips escaping symlinks",
    async () => {
      await mkdir(path.join(workspace, "inside", "dir"), { recursive: true });
      await writeFile(
        path.join(workspace, "inside", "target.ts"),
        "export {};",
      );
      await writeFile(path.join(workspace, "inside", "dir", "nested.ts"), "");
      await mkdir(path.join(outside, "pkg"));
      await writeFile(path.join(outside, "pkg", "outside.ts"), "");
      await symlink(
        path.join(workspace, "inside", "dir"),
        path.join(workspace, "link-dir"),
        "dir",
      );
      await symlink(
        path.join(workspace, "inside", "target.ts"),
        path.join(workspace, "link-file.ts"),
        "file",
      );
      await symlink(outside, path.join(workspace, "escape-dir"), "dir");
      await symlink(
        path.join(outside, "pkg", "outside.ts"),
        path.join(workspace, "escape-file.ts"),
        "file",
      );

      const entries: RecordedEntry[] = [];
      await walkWorkspace({ workspaceRoot: workspace }, recorder(entries));

      const byPath = new Map(entries.map((entry) => [entry.path, entry]));
      expect(byPath.get("link-dir")).toMatchObject({
        kind: "directory",
        symlink: true,
      });
      expect(byPath.get("link-file.ts")).toMatchObject({
        kind: "file",
        symlink: true,
      });
      expect(byPath.has("link-dir/nested.ts")).toBe(false);
      expect(byPath.has("escape-dir")).toBe(false);
      expect(byPath.has("escape-file.ts")).toBe(false);
    },
  );

  it("stops at the entry cap", async () => {
    await writeFile(path.join(workspace, "a.txt"), "a");
    await writeFile(path.join(workspace, "b.txt"), "b");
    await writeFile(path.join(workspace, "c.txt"), "c");

    const entries: RecordedEntry[] = [];
    const result = await walkWorkspace(
      { workspaceRoot: workspace, maxEntries: 2 },
      recorder(entries),
    );

    expect(entries.map((entry) => entry.path)).toEqual(["a.txt", "b.txt"]);
    expect(result).toMatchObject({
      entries: 2,
      files: 2,
      stopped: true,
      stopReason: "entries",
    });
  });

  it("stops at the file cap", async () => {
    await writeFile(path.join(workspace, "a.txt"), "a");
    await writeFile(path.join(workspace, "b.txt"), "b");

    const entries: RecordedEntry[] = [];
    const result = await walkWorkspace(
      { workspaceRoot: workspace, maxFiles: 1 },
      recorder(entries),
    );

    expect(entries.map((entry) => entry.path)).toEqual(["a.txt"]);
    expect(result).toMatchObject({
      files: 1,
      stopped: true,
      stopReason: "files",
    });
  });

  it("stops at the byte cap", async () => {
    await writeFile(path.join(workspace, "a.txt"), "aa");
    await writeFile(path.join(workspace, "b.txt"), "bb");

    const entries: RecordedEntry[] = [];
    const result = await walkWorkspace(
      { workspaceRoot: workspace, maxBytes: 3 },
      recorder(entries),
    );

    expect(entries.map((entry) => entry.path)).toEqual(["a.txt"]);
    expect(result).toMatchObject({
      bytes: 2,
      stopped: true,
      stopReason: "bytes",
    });
  });

  it("reports oversized files and keeps walking", async () => {
    await writeFile(path.join(workspace, "a-big.txt"), "bbbb");
    await writeFile(path.join(workspace, "b-small.txt"), "s");

    const entries: RecordedEntry[] = [];
    const result = await walkWorkspace(
      { workspaceRoot: workspace, maxFileBytes: 3 },
      recorder(entries),
    );

    expect(entries).toEqual([
      { kind: "oversized", path: "a-big.txt", symlink: false },
      { kind: "file", path: "b-small.txt", symlink: false },
    ]);
    expect(result).toMatchObject({
      entries: 1,
      files: 1,
      bytes: 1,
      stopped: false,
    });
  });

  it("honors an already-aborted signal", async () => {
    await writeFile(path.join(workspace, "a.txt"), "a");

    await expect(
      walkWorkspace(
        { workspaceRoot: workspace, signal: AbortSignal.abort() },
        recorder([]),
      ),
    ).rejects.toThrow(/abort/i);
  });

  it("checks the signal between entries", async () => {
    await writeFile(path.join(workspace, "a.txt"), "a");
    await writeFile(path.join(workspace, "b.txt"), "b");
    const controller = new AbortController();
    const visited: string[] = [];

    await expect(
      walkWorkspace(
        { workspaceRoot: workspace, signal: controller.signal },
        {
          onFile(entry) {
            visited.push(entry.relativePath);
            controller.abort();
          },
        },
      ),
    ).rejects.toThrow(/abort/i);

    expect(visited).toEqual(["a.txt"]);
  });
});
