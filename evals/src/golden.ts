import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const VOLATILE_KEYS = new Set([
  "createdAt",
  "endedAt",
  "id",
  "runId",
  "sessionId",
  "startedAt",
  "timestamp",
  "toolCallId",
]);

const ISO_TIMESTAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;

export interface GoldenOptions {
  update: boolean;
  workspaceRoot?: string;
}

/**
 * Removes values that change between identical runs: timestamps, ids, and the
 * absolute workspace path. Everything else is compared exactly.
 */
export function sanitizeGolden(
  value: unknown,
  workspaceRoot?: string,
): unknown {
  if (typeof value === "string") {
    let text = value
      .replaceAll("\r\n", "\n")
      .replace(ISO_TIMESTAMP, "<timestamp>");
    if (workspaceRoot) {
      for (const variant of workspaceVariants(workspaceRoot)) {
        text = text.split(variant).join("<workspace>");
      }
    }
    return text;
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeGolden(item, workspaceRoot));
  }

  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (VOLATILE_KEYS.has(key)) {
        continue;
      }
      result[key] = sanitizeGolden(child, workspaceRoot);
    }
    return result;
  }

  return value;
}

export function stableStringify(value: unknown): string {
  return `${JSON.stringify(sortKeys(value), null, 2)}\n`;
}

export async function compareGolden(
  filePath: string,
  actual: unknown,
  options: GoldenOptions,
): Promise<void> {
  const sanitized = sanitizeGolden(actual, options.workspaceRoot);

  if (options.update) {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, stableStringify(sanitized), "utf8");
    return;
  }

  const stored = await readFile(filePath, "utf8").catch(() => undefined);
  if (stored === undefined) {
    throw new Error(
      `Missing golden expectation ${filePath}. Run the eval with --update to create it.`,
    );
  }

  let expected: unknown;
  try {
    expected = JSON.parse(stored);
  } catch {
    throw new Error(`Golden expectation ${filePath} is not valid JSON.`);
  }

  try {
    assert.deepEqual(sanitized, expected);
  } catch {
    throw new Error(
      `Golden expectation mismatch for ${filePath}. Review the behavior change, then rerun with --update if it is intended.`,
    );
  }
}

function workspaceVariants(workspaceRoot: string): string[] {
  return [
    ...new Set([
      workspaceRoot,
      workspaceRoot.replaceAll("\\", "/"),
      workspaceRoot.replaceAll("/", "\\"),
    ]),
  ].filter((variant) => variant !== "");
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, sortKeys(child)]),
    );
  }
  return value;
}
