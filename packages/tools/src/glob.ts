import path from "node:path";
import type { ReadOnlyTool } from "@mini-agent/core";
import fg from "fast-glob";
import { z } from "zod";
import { resolveInsideWorkspace } from "./safe-path.js";

const schema = z.object({
  pattern: z.string().min(1).describe("Glob pattern, for example **/*.ts"),
  cwd: z
    .string()
    .optional()
    .describe("Directory to search from, relative to the workspace"),
  limit: z
    .number()
    .int()
    .positive()
    .max(5_000)
    .default(500)
    .describe("Maximum number of matches"),
});

const IGNORED = [
  "node_modules/**",
  ".git/**",
  "dist/**",
  "coverage/**",
  ".mini-agent/**",
];

export const globTool: ReadOnlyTool = {
  name: "glob",
  description: "Find files and directories by glob pattern.",
  schema,
  readOnly: true,
  async execute(args, context) {
    const parsed = schema.parse(args);

    if (path.isAbsolute(parsed.pattern)) {
      return { content: "Glob patterns must be relative.", isError: true };
    }

    const searchRoot = await resolveInsideWorkspace(
      context.workspaceRoot,
      parsed.cwd ?? ".",
    );
    const matches = await fg(parsed.pattern, {
      cwd: searchRoot,
      dot: false,
      onlyFiles: false,
      followSymbolicLinks: false,
      ignore: IGNORED,
      suppressErrors: true,
    });

    if (matches.length === 0) {
      return { content: `No matches for ${parsed.pattern}.` };
    }

    const workspaceRoot = await resolveInsideWorkspace(
      context.workspaceRoot,
      ".",
    );
    const limited = matches.slice(0, parsed.limit).sort();
    const display = limited.map((match) => {
      const absolute = path.resolve(searchRoot, match);
      return (
        path.relative(workspaceRoot, absolute).split(path.sep).join("/") || "."
      );
    });

    const remaining = matches.length - limited.length;
    const suffix = remaining > 0 ? `\n… (${remaining} more matches)` : "";
    return { content: `${display.join("\n")}${suffix}` };
  },
};
