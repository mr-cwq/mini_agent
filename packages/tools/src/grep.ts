import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { ReadOnlyTool, ToolResult } from "@mini-agent/core";
import fg from "fast-glob";
import { z } from "zod";
import { resolveInsideWorkspace } from "./safe-path.js";

const schema = z.object({
  pattern: z.string().min(1).describe("Ripgrep-compatible regular expression"),
  path: z
    .string()
    .default(".")
    .describe("File or directory to search, relative to the workspace"),
  glob: z
    .string()
    .optional()
    .describe("Optional glob filter, for example *.ts"),
  caseSensitive: z.boolean().default(true),
  maxResults: z
    .number()
    .int()
    .positive()
    .max(2_000)
    .default(200)
    .describe("Maximum number of matching lines"),
});

const MAX_OUTPUT_CHARS = 100_000;
const MAX_FILE_BYTES = 1_000_000;
const DEFAULT_IGNORES = [
  "node_modules/**",
  ".git/**",
  "dist/**",
  "coverage/**",
  ".mini-agent/**",
];

export const grepTool: ReadOnlyTool = {
  name: "grep",
  description:
    "Search file contents. Uses ripgrep when available, with a built-in fallback. Returns path:line:match entries.",
  schema,
  readOnly: true,
  async execute(args, context) {
    const parsed = schema.parse(args);
    const target = await resolveInsideWorkspace(
      context.workspaceRoot,
      parsed.path,
    );
    const workspaceRoot = await resolveInsideWorkspace(
      context.workspaceRoot,
      ".",
    );
    const relativeTarget = toPosix(path.relative(workspaceRoot, target)) || ".";

    const rgArgs = [
      "--line-number",
      "--no-heading",
      "--with-filename",
      "--color",
      "never",
      "--max-count",
      String(parsed.maxResults),
      ...(parsed.caseSensitive ? [] : ["--ignore-case"]),
      ...(parsed.glob ? ["--glob", parsed.glob] : []),
      "--",
      parsed.pattern,
      relativeTarget,
    ];

    let result: RipgrepResult;
    try {
      result = await runRipgrep(rgArgs, workspaceRoot, context.signal);
    } catch (error) {
      if (!isMissingRipgrep(error)) {
        throw error;
      }
      return grepWithNode({
        pattern: parsed.pattern,
        ...(parsed.glob ? { glob: parsed.glob } : {}),
        caseSensitive: parsed.caseSensitive,
        maxResults: parsed.maxResults,
        target,
        relativeTarget,
        signal: context.signal,
      });
    }

    if (result.code === 2) {
      return {
        content: result.stderr.trim() || "ripgrep failed.",
        isError: true,
      };
    }

    const lines = result.stdout
      .split(/\r?\n/)
      .filter((line) => line !== "")
      .slice(0, parsed.maxResults);

    if (result.code === 1 || lines.length === 0) {
      return { content: `No matches for ${parsed.pattern}.` };
    }

    return formatLines(lines);
  },
};

interface RipgrepResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface NodeGrepOptions {
  pattern: string;
  glob?: string;
  caseSensitive: boolean;
  maxResults: number;
  target: string;
  relativeTarget: string;
  signal: AbortSignal;
}

async function grepWithNode(options: NodeGrepOptions): Promise<ToolResult> {
  let regex: RegExp;
  try {
    regex = new RegExp(options.pattern, options.caseSensitive ? "" : "i");
  } catch (error) {
    return {
      content: `Invalid pattern: ${(error as Error).message}`,
      isError: true,
    };
  }

  const targetInfo = await stat(options.target);
  const files: Array<{ absolute: string; display: string }> = [];

  if (targetInfo.isFile()) {
    files.push({ absolute: options.target, display: options.relativeTarget });
  } else {
    const matches = await fg("**/*", {
      cwd: options.target,
      onlyFiles: true,
      dot: false,
      followSymbolicLinks: false,
      ignore: DEFAULT_IGNORES,
      suppressErrors: true,
    });

    for (const match of matches) {
      if (
        options.glob &&
        !path.matchesGlob(match.split("/").join(path.sep), options.glob)
      ) {
        continue;
      }
      files.push({
        absolute: path.join(options.target, ...match.split("/")),
        display: path.posix.join(options.relativeTarget, match),
      });
    }
  }

  const matches: string[] = [];

  for (const file of files) {
    if (options.signal.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }

    let content: string;
    try {
      const info = await stat(file.absolute);
      if (info.size > MAX_FILE_BYTES) {
        continue;
      }
      const buffer = await readFile(file.absolute);
      if (buffer.includes(0)) {
        continue;
      }
      content = buffer.toString("utf8");
    } catch {
      continue;
    }

    const lines = content.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (!regex.test(line)) {
        continue;
      }
      matches.push(`${file.display}:${index + 1}:${line}`);
      if (matches.length >= options.maxResults) {
        return formatLines(matches);
      }
    }
  }

  if (matches.length === 0) {
    return { content: `No matches for ${options.pattern}.` };
  }
  return formatLines(matches);
}

function formatLines(lines: string[]): ToolResult {
  const content = lines.join("\n");
  return {
    content:
      content.length <= MAX_OUTPUT_CHARS
        ? content
        : `${content.slice(0, MAX_OUTPUT_CHARS)}\n… [truncated]`,
  };
}

function runRipgrep(
  args: string[],
  cwd: string,
  signal: AbortSignal,
): Promise<RipgrepResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("rg", args, { cwd, signal, windowsHide: true });
    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        reject(new Error("ripgrep (rg) was not found on PATH."));
        return;
      }
      reject(error);
    });
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

function isMissingRipgrep(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes("ripgrep (rg) was not found")
  );
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}
