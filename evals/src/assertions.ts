import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AgentEvent } from "@mini-agent/core";

type ToolCallEvent = Extract<AgentEvent, { type: "tool_call_start" }>;
type ToolResultEvent = Extract<AgentEvent, { type: "tool_result" }>;

export function toolCallNames(events: AgentEvent[]): string[] {
  return events
    .filter((event): event is ToolCallEvent => event.type === "tool_call_start")
    .map((event) => event.name);
}

export function expectToolSequence(
  events: AgentEvent[],
  expected: string[],
): void {
  const actual = toolCallNames(events);
  try {
    assert.deepEqual(actual, expected);
  } catch {
    throw new Error(
      `Tool sequence mismatch.\n  expected: ${expected.join(", ") || "(none)"}\n  actual:   ${actual.join(", ") || "(none)"}`,
    );
  }
}

export function findToolResult(
  events: AgentEvent[],
  name: string,
): ToolResultEvent | undefined {
  return events.find(
    (event): event is ToolResultEvent =>
      event.type === "tool_result" && event.name === name,
  );
}

export function expectToolResult(
  events: AgentEvent[],
  name: string,
  expected: string | RegExp,
): ToolResultEvent {
  const result = findToolResult(events, name);
  if (!result) {
    throw new Error(`No tool result for "${name}" was recorded.`);
  }

  if (typeof expected === "string") {
    assert.equal(result.content, expected);
  } else {
    assert.match(result.content, expected);
  }

  return result;
}

export function expectToolError(
  events: AgentEvent[],
  name: string,
  expected: string | RegExp,
): ToolResultEvent {
  const result = expectToolResult(events, name, expected);
  if (!result.isError) {
    throw new Error(`Expected the "${name}" tool result to be an error.`);
  }
  return result;
}

export function expectNoErrors(events: AgentEvent[]): void {
  const errors = events.filter(
    (event): event is Extract<AgentEvent, { type: "error" }> =>
      event.type === "error",
  );
  if (errors.length > 0) {
    throw new Error(
      `Expected no agent errors, got: ${errors.map((event) => event.error.message).join("; ")}`,
    );
  }
}

export async function expectFile(
  workspace: string,
  relativePath: string,
  expected: string | RegExp,
): Promise<void> {
  const filePath = path.resolve(workspace, relativePath);
  const content = await readFile(filePath, "utf8").catch(() => undefined);

  if (content === undefined) {
    throw new Error(`Expected ${relativePath} to exist in the fixture copy.`);
  }

  if (typeof expected === "string") {
    assert.equal(content, expected);
  } else {
    assert.match(content, expected);
  }
}

export async function expectFileMissing(
  workspace: string,
  relativePath: string,
): Promise<void> {
  const content = await readFile(
    path.resolve(workspace, relativePath),
    "utf8",
  ).catch(() => undefined);

  if (content !== undefined) {
    throw new Error(`Expected ${relativePath} to be absent.`);
  }
}

export interface SessionRecords {
  records: Array<Record<string, unknown>>;
  malformedLines: number;
}

/**
 * Reads a JSONL session without throwing on a malformed line. Scenarios assert
 * on the records a product path actually wrote.
 */
export async function readSessionRecords(
  filePath: string,
): Promise<SessionRecords> {
  const content = await readFile(filePath, "utf8");
  const records: Array<Record<string, unknown>> = [];
  let malformedLines = 0;

  for (const line of content.split(/\r?\n/)) {
    if (line.trim() === "") {
      continue;
    }
    try {
      records.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      malformedLines += 1;
    }
  }

  return { records, malformedLines };
}

export function recordTypes(records: Array<Record<string, unknown>>): string[] {
  return records
    .map((record) => record.type)
    .filter((type): type is string => typeof type === "string");
}

export function expectRecordTypes(
  records: Array<Record<string, unknown>>,
  expected: string[],
): void {
  const actual = recordTypes(records);
  try {
    assert.deepEqual(actual, expected);
  } catch {
    throw new Error(
      `Session record sequence mismatch.\n  expected: ${expected.join(", ") || "(none)"}\n  actual:   ${actual.join(", ") || "(none)"}`,
    );
  }
}
