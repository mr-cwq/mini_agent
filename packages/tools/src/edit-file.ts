import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { ApprovalPreview, Tool } from "@mini-agent/core";
import { createTwoFilesPatch } from "diff";
import { z } from "zod";
import { writeTextAtomically } from "./atomic-write.js";
import {
  MAX_APPROVAL_DIFF_CHARS,
  MAX_TEXT_FILE_BYTES,
  MAX_TOOL_DIFF_CHARS,
} from "./limits.js";
import { normalizeWorkspacePath } from "./paths.js";
import { resolveInsideWorkspace } from "./safe-path.js";

const editSchema = z.object({
  oldText: z.string().min(1).describe("Exact text to replace"),
  newText: z.string().describe("Replacement text"),
  replaceAll: z
    .boolean()
    .optional()
    .describe("Replace every occurrence instead of requiring a unique match"),
});

const schema = z.object({
  path: z.string().min(1).describe("Workspace-relative file path"),
  edits: z.array(editSchema).min(1).describe("Edits applied in order"),
});

type Edit = z.infer<typeof editSchema>;

type AppliedEdits =
  { ok: true; content: string } | { ok: false; error: string };

export const editFileTool: Tool = {
  name: "edit_file",
  description:
    "Apply one or more exact text edits to an existing file atomically and return a unified diff.",
  schema,
  readOnly: false,
  async preview(args, context): Promise<ApprovalPreview> {
    const parsed = schema.parse(args);
    const absolutePath = await resolveInsideWorkspace(
      context.workspaceRoot,
      parsed.path,
    );
    const original = await readTextFile(absolutePath);
    const applied = applyEdits(original, parsed.edits);
    if (!applied.ok) {
      throw new Error(applied.error);
    }

    const workspaceRoot = await realpath(context.workspaceRoot);
    const display = normalizeWorkspacePath(
      path.relative(workspaceRoot, absolutePath),
    );
    const diff = buildDiff(display, original, applied.content);

    return {
      kind: "file",
      path: display,
      diff: truncate(diff, MAX_APPROVAL_DIFF_CHARS),
    };
  },
  async execute(args, context) {
    const parsed = schema.parse(args);
    const absolutePath = await resolveInsideWorkspace(
      context.workspaceRoot,
      parsed.path,
    );
    const original = await readTextFile(absolutePath);
    const applied = applyEdits(original, parsed.edits);
    if (!applied.ok) {
      return { content: applied.error, isError: true };
    }

    const bytes = Buffer.byteLength(applied.content, "utf8");
    if (bytes > MAX_TEXT_FILE_BYTES) {
      return {
        content: `Refusing to write ${bytes} bytes; the limit is ${MAX_TEXT_FILE_BYTES}.`,
        isError: true,
      };
    }

    await writeTextAtomically(absolutePath, applied.content);

    const workspaceRoot = await realpath(context.workspaceRoot);
    const display = normalizeWorkspacePath(
      path.relative(workspaceRoot, absolutePath),
    );
    const diff = truncate(
      buildDiff(display, original, applied.content),
      MAX_TOOL_DIFF_CHARS,
    );

    return {
      content: `Applied ${parsed.edits.length} edit(s) to ${display}.\n\n${diff}`,
    };
  },
};

function applyEdits(content: string, edits: Edit[]): AppliedEdits {
  let current = content;

  for (let index = 0; index < edits.length; index += 1) {
    const edit = edits[index] as Edit;
    const occurrences = countOccurrences(current, edit.oldText);

    if (occurrences === 0) {
      return {
        ok: false,
        error: `Edit ${index + 1}: oldText was not found.`,
      };
    }
    if (occurrences > 1 && !edit.replaceAll) {
      return {
        ok: false,
        error: `Edit ${index + 1}: oldText is ambiguous (${occurrences} matches); set replaceAll or add context.`,
      };
    }

    current = edit.replaceAll
      ? current.split(edit.oldText).join(edit.newText)
      : current.replace(edit.oldText, edit.newText);
  }

  return { ok: true, content: current };
}

function countOccurrences(content: string, text: string): number {
  return content.split(text).length - 1;
}

async function readTextFile(absolutePath: string): Promise<string> {
  const content = await readFile(absolutePath, "utf8");
  if (content.includes("\0")) {
    throw new Error("Refusing to edit binary content containing a NUL byte.");
  }
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_TEXT_FILE_BYTES) {
    throw new Error(
      `Refusing to edit ${bytes} bytes; the limit is ${MAX_TEXT_FILE_BYTES}.`,
    );
  }
  return content;
}

function buildDiff(displayPath: string, before: string, after: string): string {
  return createTwoFilesPatch(
    displayPath,
    displayPath,
    before,
    after,
    "before",
    "after",
    { context: 3 },
  );
}

function truncate(value: string, limit: number): string {
  return value.length <= limit
    ? value
    : `${value.slice(0, limit)}\n… [truncated]`;
}
