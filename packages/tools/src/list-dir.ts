import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { ReadOnlyTool } from "@mini-agent/core";
import { z } from "zod";
import { resolveInsideWorkspace } from "./safe-path.js";

const schema = z.object({
  path: z.string().default(".").describe("Directory to list"),
  limit: z
    .number()
    .int()
    .positive()
    .max(2_000)
    .default(500)
    .describe("Maximum number of entries"),
});

export const listDirTool: ReadOnlyTool = {
  name: "list_dir",
  description: "List directory entries with their type and size.",
  schema,
  readOnly: true,
  async execute(args, context) {
    const parsed = schema.parse(args);
    const absolutePath = await resolveInsideWorkspace(
      context.workspaceRoot,
      parsed.path,
    );
    const entries = await readdir(absolutePath, { withFileTypes: true });

    const sorted = [...entries].sort((a, b) => {
      const directoryOrder = Number(b.isDirectory()) - Number(a.isDirectory());
      return directoryOrder !== 0
        ? directoryOrder
        : a.name.localeCompare(b.name);
    });

    const selected = sorted.slice(0, parsed.limit);
    const rows = await Promise.all(
      selected.map(async (entry) => {
        const type = entry.isDirectory()
          ? "dir"
          : entry.isSymbolicLink()
            ? "link"
            : "file";

        let size = 0;
        if (entry.isFile()) {
          try {
            size = (await stat(path.join(absolutePath, entry.name))).size;
          } catch {
            size = 0;
          }
        }

        return `${type.padEnd(4)} ${String(size).padStart(10)} ${entry.name}${
          entry.isDirectory() ? "/" : ""
        }`;
      }),
    );

    const remaining = sorted.length - selected.length;
    const suffix = remaining > 0 ? `\n… (${remaining} more entries)` : "";
    return {
      content:
        rows.length === 0 ? "(empty directory)" : `${rows.join("\n")}${suffix}`,
    };
  },
};
