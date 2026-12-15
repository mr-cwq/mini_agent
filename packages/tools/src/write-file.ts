import { realpath } from "node:fs/promises";
import path from "node:path";
import type { StateChangingTool } from "@mini-agent/core";
import { z } from "zod";
import { writeTextAtomically } from "./atomic-write.js";
import { MAX_TEXT_FILE_BYTES } from "./limits.js";
import { normalizeWorkspacePath } from "./paths.js";
import { resolveInsideWorkspace } from "./safe-path.js";

const schema = z.object({
  path: z.string().min(1).describe("Workspace-relative file path"),
  content: z.string().describe("Complete UTF-8 file content"),
});

export const writeFileTool: StateChangingTool = {
  name: "write_file",
  description:
    "Create or overwrite a UTF-8 text file atomically. Creates parent directories.",
  schema,
  readOnly: false,
  async prepare(args, context) {
    const parsed = schema.parse(args);

    if (parsed.content.includes("\0")) {
      throw new Error(
        "Refusing to write binary content containing a NUL byte.",
      );
    }

    const bytes = Buffer.byteLength(parsed.content, "utf8");
    if (bytes > MAX_TEXT_FILE_BYTES) {
      throw new Error(
        `Refusing to write ${bytes} bytes; the limit is ${MAX_TEXT_FILE_BYTES}.`,
      );
    }

    const absolutePath = await resolveInsideWorkspace(
      context.workspaceRoot,
      parsed.path,
    );
    const workspaceRoot = await realpath(context.workspaceRoot);
    const display = normalizeWorkspacePath(
      path.relative(workspaceRoot, absolutePath),
    );
    const content = parsed.content;
    const contentPreview =
      content.length > 400 ? `${content.slice(0, 400)}…` : content;

    return {
      preview: {
        kind: "file",
        path: display,
        bytes,
        contentPreview,
      },
      async execute() {
        // Re-confine at execution: an approval wait must not allow a path swap
        // outside the workspace.
        const target = await resolveInsideWorkspace(
          context.workspaceRoot,
          parsed.path,
        );
        await writeTextAtomically(target, content);
        return { content: `Wrote ${display} (${bytes} bytes).` };
      },
    };
  },
};
