import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { StateChangingTool } from "@mini-agent/core";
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
type ParsedEdit = z.infer<typeof schema>;

type AppliedEdits =
  { ok: true; content: string } | { ok: false; error: string };

interface PreparedEdit {
  absolutePath: string;
  displayPath: string;
  original: string;
  applied: string;
  diff: string;
}

type PrepareResult =
  { ok: true; prepared: PreparedEdit } | { ok: false; error: string };

export const editFileTool: StateChangingTool = {
  name: "edit_file",
  description:
    "Apply one or more exact text edits to an existing file atomically and return a unified diff.",
  schema,
  readOnly: false,
  async prepare(args, context) {
    const parsed = schema.parse(args);
    const prepared = await prepareEdit(parsed, context);
    if (!prepared.ok) {
      throw new Error(prepared.error);
    }

    const bytes = Buffer.byteLength(prepared.prepared.applied, "utf8");
    if (bytes > MAX_TEXT_FILE_BYTES) {
      throw new Error(
        `Refusing to write ${bytes} bytes; the limit is ${MAX_TEXT_FILE_BYTES}.`,
      );
    }

    const editCount = parsed.edits.length;
    const { displayPath, original, applied, diff } = prepared.prepared;

    return {
      preview: {
        kind: "file",
        path: displayPath,
        diff: truncate(diff, MAX_APPROVAL_DIFF_CHARS),
      },
      async execute() {
        // Re-confine and re-read at execution: an approval wait must not allow
        // a path swap or a stale edit.
        const target = await resolveInsideWorkspace(
          context.workspaceRoot,
          parsed.path,
        );
        const current = await readTextFile(target);
        if (current !== original) {
          return {
            content: `Refusing to apply edits to ${displayPath}: the file changed after the change was prepared.`,
            isError: true,
          };
        }

        await writeTextAtomically(target, applied);

        return {
          content: `Applied ${editCount} edit(s) to ${displayPath}.\n\n${truncate(
            diff,
            MAX_TOOL_DIFF_CHARS,
          )}`,
        };
      },
    };
  },
};

async function prepareEdit(
  parsed: ParsedEdit,
  context: { workspaceRoot: string },
): Promise<PrepareResult> {
  const absolutePath = await resolveInsideWorkspace(
    context.workspaceRoot,
    parsed.path,
  );
  const original = await readTextFile(absolutePath);
  const applied = applyEdits(original, parsed.edits);
  if (!applied.ok) {
    return { ok: false, error: applied.error };
  }

  const workspaceRoot = await realpath(context.workspaceRoot);
  const displayPath = normalizeWorkspacePath(
    path.relative(workspaceRoot, absolutePath),
  );

  return {
    ok: true,
    prepared: {
      absolutePath,
      displayPath,
      original,
      applied: applied.content,
      diff: buildDiff(displayPath, original, applied.content),
    },
  };
}

function applyEdits(content: string, edits: Edit[]): AppliedEdits {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  let current = content;

  for (let index = 0; index < edits.length; index += 1) {
    const edit = edits[index] as Edit;
    const oldText = normalizeLineEndings(edit.oldText, eol);
    const newText = normalizeLineEndings(edit.newText, eol);
    const occurrences = countOccurrences(current, oldText);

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

    const first = current.indexOf(oldText);
    current = edit.replaceAll
      ? current.split(oldText).join(newText)
      : `${current.slice(0, first)}${newText}${current.slice(first + oldText.length)}`;
  }

  return { ok: true, content: current };
}

function countOccurrences(content: string, text: string): number {
  let count = 0;
  let index = 0;

  while (true) {
    const found = content.indexOf(text, index);
    if (found === -1) {
      return count;
    }
    count += 1;
    index = found + 1;
  }
}

function normalizeLineEndings(value: string, eol: "\r\n" | "\n"): string {
  return eol === "\r\n"
    ? value.replace(/\r?\n/g, "\r\n")
    : value.replace(/\r\n/g, "\n");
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
