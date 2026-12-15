import type { Dirent, Stats } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { ensurePrivateDirectory, type Tool } from "@mini-agent/core";
import ignore from "ignore";
import { z } from "zod";
import { writeTextAtomically } from "./atomic-write.js";
import { resolveInsideWorkspace } from "./safe-path.js";

const schema = z.object({
  refresh: z
    .boolean()
    .default(false)
    .describe("Rescan the workspace instead of using the cached map"),
});

const CACHE_VERSION = 1;
const CACHE_FILE = "repo-map.json";
const MAX_OUTPUT_CHARS = 12_000;
const MAX_FILES = 10_000;
const MAX_ENTRIES = 12_000;
const MAX_SYMBOL_FILE_BYTES = 1_000_000;

const FIXED_IGNORES = [
  ".git/",
  "node_modules/",
  "dist/",
  "coverage/",
  ".mini-agent/",
];

const TS_JS_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

const cacheSchema = z.object({
  version: z.literal(CACHE_VERSION),
  workspaceRoot: z.string(),
  generatedAt: z.string(),
  text: z.string(),
});

type RepoMapCache = z.infer<typeof cacheSchema>;

interface RepoEntry {
  path: string;
  directory: boolean;
}

interface RepoMapResult {
  text: string;
  fileCount: number;
  symbolFileCount: number;
  truncated: boolean;
}

interface TreeNode {
  name: string;
  directory: boolean;
  children: Map<string, TreeNode>;
}

interface IgnoreMatchers {
  fixed: ReturnType<typeof ignore>;
  user: ReturnType<typeof ignore>;
}

export const repoMapTool: Tool = {
  name: "repo_map",
  description:
    "Show a compact structural map of the workspace: file tree plus top-level exported symbols for TS/JS files. Use refresh after significant changes.",
  schema,
  readOnly: true,
  async execute(args, context) {
    const parsed = schema.parse(args);
    const root = await resolveInsideWorkspace(context.workspaceRoot, ".");
    const cachePath = path.join(root, ".mini-agent", CACHE_FILE);

    if (!parsed.refresh) {
      const cached = await readCache(cachePath, root);
      if (cached !== undefined) {
        return { content: cached.text };
      }
    }

    const result = await buildRepoMap(root, context.signal);
    const cache: RepoMapCache = {
      version: CACHE_VERSION,
      workspaceRoot: root,
      generatedAt: new Date().toISOString(),
      text: result.text,
    };
    await ensurePrivateDirectory(path.join(root, ".mini-agent"));
    await writeTextAtomically(cachePath, JSON.stringify(cache)).catch(
      () => undefined,
    );

    return { content: result.text };
  },
};

async function readCache(
  cachePath: string,
  workspaceRoot: string,
): Promise<RepoMapCache | undefined> {
  try {
    const parsed = cacheSchema.safeParse(
      JSON.parse(await readFile(cachePath, "utf8")),
    );
    if (!parsed.success || parsed.data.workspaceRoot !== workspaceRoot) {
      return undefined;
    }
    return parsed.data;
  } catch {
    return undefined;
  }
}

async function buildRepoMap(
  workspaceRoot: string,
  signal: AbortSignal,
): Promise<RepoMapResult> {
  const matchers = await buildIgnoreMatchers(workspaceRoot);
  const entries: RepoEntry[] = [];
  const symbols = new Map<string, string[]>();
  let fileCount = 0;
  let stopped = false;

  const stopWalking = (): void => {
    stopped = true;
  };

  const walk = async (
    absoluteDirectory: string,
    relativeDirectory: string,
  ): Promise<void> => {
    if (stopped) {
      return;
    }
    throwIfAborted(signal);

    let directoryEntries: Dirent[];
    try {
      directoryEntries = await readdir(absoluteDirectory, {
        withFileTypes: true,
      });
    } catch {
      return;
    }

    directoryEntries.sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of directoryEntries) {
      if (stopped) {
        return;
      }
      throwIfAborted(signal);

      const relativePath =
        relativeDirectory === ""
          ? entry.name
          : `${relativeDirectory}/${entry.name}`;
      const isDirectory = entry.isDirectory() && !entry.isSymbolicLink();

      if (isIgnored(matchers, relativePath, isDirectory)) {
        continue;
      }

      if (entries.length >= MAX_ENTRIES) {
        stopWalking();
        return;
      }

      const absolutePath = path.join(absoluteDirectory, entry.name);

      if (isDirectory) {
        let resolved: string;
        try {
          resolved = await realpath(absolutePath);
        } catch {
          continue;
        }
        if (!isInside(workspaceRoot, resolved)) {
          continue;
        }

        entries.push({ path: relativePath, directory: true });
        await walk(absolutePath, relativePath);
        continue;
      }

      if (!entry.isFile() || entry.isSymbolicLink()) {
        continue;
      }

      fileCount += 1;
      if (fileCount > MAX_FILES) {
        stopWalking();
        return;
      }

      entries.push({ path: relativePath, directory: false });

      if (isTsJs(relativePath)) {
        const exported = await extractExportedSymbols(absolutePath);
        if (exported.length > 0) {
          symbols.set(relativePath, exported);
        }
      }
    }
  };

  await walk(workspaceRoot, "");

  const tree = renderTree(entries);
  const symbolLines = [...symbols.entries()].map(
    ([filePath, names]) => `${filePath}: ${names.join(", ")}`,
  );
  const header = [
    `Repo map: ${fileCount} files, ${symbols.size} with exported symbols`,
    `Generated: ${new Date().toISOString()}`,
  ];
  if (stopped) {
    header.push(
      `Scan stopped at ${entries.length} entries; refresh after narrowing the workspace.`,
    );
  }

  const lines = [...header, "", tree];
  if (symbolLines.length > 0) {
    lines.push("", "Exported symbols:", ...symbolLines);
  }

  return {
    text: truncateOutput(lines.join("\n")),
    fileCount,
    symbolFileCount: symbols.size,
    truncated: stopped,
  };
}

async function buildIgnoreMatchers(
  workspaceRoot: string,
): Promise<IgnoreMatchers> {
  const fixed = ignore().add(FIXED_IGNORES);
  const user = ignore();

  try {
    const gitignore = await readFile(
      path.join(workspaceRoot, ".gitignore"),
      "utf8",
    );
    user.add(gitignore);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  return { fixed, user };
}

function isIgnored(
  matchers: IgnoreMatchers,
  relativePath: string,
  isDirectory: boolean,
): boolean {
  const candidate = isDirectory ? `${relativePath}/` : relativePath;
  return matchers.fixed.ignores(candidate) || matchers.user.ignores(candidate);
}

function isInside(workspaceRoot: string, candidate: string): boolean {
  const relative = path.relative(workspaceRoot, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function isTsJs(filePath: string): boolean {
  return TS_JS_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

async function extractExportedSymbols(absolutePath: string): Promise<string[]> {
  let info: Stats;
  try {
    info = await stat(absolutePath);
  } catch {
    return [];
  }
  if (info.size > MAX_SYMBOL_FILE_BYTES) {
    return [];
  }

  let buffer: Buffer;
  try {
    buffer = await readFile(absolutePath);
  } catch {
    return [];
  }
  if (buffer.includes(0)) {
    return [];
  }

  const source = buffer.toString("utf8");
  const symbols = new Set<string>();

  const declaration =
    /^export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)/gm;
  for (const match of source.matchAll(declaration)) {
    const name = match[1];
    if (name !== undefined) {
      symbols.add(name);
    }
  }

  const defaultDeclaration =
    /^export\s+default\s+(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/gm;
  for (const match of source.matchAll(defaultDeclaration)) {
    const name = match[1];
    if (name !== undefined) {
      symbols.add(name);
    }
  }

  const namedExports = /^export\s*\{([^}]+)\}/gm;
  for (const match of source.matchAll(namedExports)) {
    const body = match[1];
    if (body === undefined) {
      continue;
    }
    for (const piece of body.split(",")) {
      const exported = piece
        .trim()
        .replace(/^type\s+/, "")
        .trim()
        .split(/\s+as\s+/)
        .at(-1)
        ?.trim();
      if (exported !== undefined && /^[A-Za-z_$][\w$]*$/.test(exported)) {
        symbols.add(exported);
      }
    }
  }

  return [...symbols];
}

function renderTree(entries: RepoEntry[]): string {
  const root: TreeNode = {
    name: "",
    directory: true,
    children: new Map(),
  };

  for (const entry of entries) {
    const parts = entry.path.split("/");
    let node = root;
    for (let index = 0; index < parts.length; index += 1) {
      const name = parts[index];
      if (name === undefined) {
        continue;
      }
      const isLeaf = index === parts.length - 1;
      let child = node.children.get(name);
      if (child === undefined) {
        child = {
          name,
          directory: isLeaf ? entry.directory : true,
          children: new Map(),
        };
        node.children.set(name, child);
      }
      if (isLeaf && entry.directory) {
        child.directory = true;
      }
      node = child;
    }
  }

  const lines: string[] = [];
  const renderChildren = (node: TreeNode, depth: number): void => {
    const children = [...node.children.values()].sort((left, right) => {
      if (left.directory !== right.directory) {
        return left.directory ? -1 : 1;
      }
      return left.name.localeCompare(right.name);
    });
    for (const child of children) {
      lines.push(
        `${"  ".repeat(depth)}${child.name}${child.directory ? "/" : ""}`,
      );
      if (child.directory) {
        renderChildren(child, depth + 1);
      }
    }
  };

  renderChildren(root, 0);
  return lines.length > 0 ? lines.join("\n") : "(empty workspace)";
}

function truncateOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) {
    return text;
  }
  const notice = "\n… [truncated to keep the repo map small]";
  return `${text.slice(0, MAX_OUTPUT_CHARS - notice.length)}${notice}`;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
}
