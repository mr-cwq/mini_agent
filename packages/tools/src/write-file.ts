import { realpath } from "node:fs/promises";
import path from "node:path";
import type { ApprovalPreview, Tool } from "@mini-agent/core";
import { z } from "zod";
import { writeTextAtomically } from "./atomic-write.js";
import { MAX_TEXT_FILE_BYTES } from "./limits.js";
import { normalizeWorkspacePath } from "./paths.js";
import { resolveInsideWorkspace } from "./safe-path.js";

const schema = z.object({
  path: z.string().min(1).describe("Workspace-relative file path"),
  content: z.string().describe("Complete UTF-8 file content"),
});

export const writeFileTool: Tool = {
  name: "write_file",
  description:
    "Create or overwrite a UTF-8 text file atomically. Creates parent directories.",
  schema,
  readOnly: false,
  async preview(args, context): Promise<ApprovalPreview> {
    const parsed = schema.parse(args);
    const absolutePath = await resolveInsideWorkspace(
      context.workspaceRoot,
      parsed.path,
    );
    const workspaceRoot = await realpath(context.workspaceRoot);
    const bytes = Buffer.byteLength(parsed.content, "utf8");
    const contentPreview =
      parsed.content.length > 400
        ? `${parsed.content.slice(0, 400)}…`
        : parsed.content;

    return {
      kind: "file",
      path: normalizeWorkspacePath(path.relative(workspaceRoot, absolutePath)),
      bytes,
      contentPreview,
    };
  },
  async execute(args, context) {
    const parsed = schema.parse(args);

    if (parsed.content.includes("\0")) {
      return {
        content: "Refusing to write binary content containing a NUL byte.",
        isError: true,
      };
    }

    const bytes = Buffer.byteLength(parsed.content, "utf8");
    if (bytes > MAX_TEXT_FILE_BYTES) {
      return {
        content: `Refusing to write ${bytes} bytes; the limit is ${MAX_TEXT_FILE_BYTES}.`,
        isError: true,
      };
    }

    const absolutePath = await resolveInsideWorkspace(
      context.workspaceRoot,
      parsed.path,
    );
    await writeTextAtomically(absolutePath, parsed.content);

    const workspaceRoot = await realpath(context.workspaceRoot);
    const display = normalizeWorkspacePath(
      path.relative(workspaceRoot, absolutePath),
    );
    return { content: `Wrote ${display} (${bytes} bytes).` };
  },
};
