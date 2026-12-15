import { readFile } from "node:fs/promises";
import type { ReadOnlyTool } from "@mini-agent/core";
import { z } from "zod";
import { resolveInsideWorkspace } from "./safe-path.js";

const schema = z.object({
  path: z.string().min(1).describe("Workspace-relative file path"),
  offset: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("1-based first line to read"),
  limit: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Maximum number of lines to read"),
});

const MAX_CHARS = 100_000;

export const readFileTool: ReadOnlyTool = {
  name: "read_file",
  description:
    "Read a UTF-8 text file with line numbers. Optionally read a line range.",
  schema,
  readOnly: true,
  async execute(args, context) {
    const parsed = schema.parse(args);
    const absolutePath = await resolveInsideWorkspace(
      context.workspaceRoot,
      parsed.path,
    );
    const content = await readFile(absolutePath, "utf8");

    if (content === "") {
      return { content: "(empty file)" };
    }

    const lines = content.split(/\r?\n/);
    const start = (parsed.offset ?? 1) - 1;
    const end =
      parsed.limit !== undefined ? start + parsed.limit : lines.length;
    const selected = lines.slice(start, end);

    const numbered = selected
      .map((line, index) => `${String(start + index + 1).padStart(6)}│ ${line}`)
      .join("\n");

    if (numbered.length <= MAX_CHARS) {
      return { content: numbered };
    }

    return {
      content: `${numbered.slice(0, MAX_CHARS)}\n… [truncated]`,
    };
  },
};
