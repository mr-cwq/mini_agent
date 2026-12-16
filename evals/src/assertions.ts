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
  expectSequence(toolCallNames(events), expected, "Tool sequence");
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

  expectText(result.content, expected);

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

export function eventTypes(events: AgentEvent[]): string[] {
  return events.map((event) => event.type);
}

/** Asserts the expected event types appear in this order, with extras allowed. */
export function expectEventOrder(
  events: AgentEvent[],
  expected: string[],
): void {
  if (expected.length === 0) {
    return;
  }

  let cursor = 0;
  for (const type of eventTypes(events)) {
    if (type === expected[cursor]) {
      cursor += 1;
      if (cursor === expected.length) {
        return;
      }
    }
  }

  throw new Error(
    `Event order mismatch.\n  expected: ${expected.join(" → ")}\n  actual:   ${eventTypes(events).join(" → ")}`,
  );
}

export function approvalOutcomes(
  events: AgentEvent[],
): Array<"allowed" | "denied"> {
  return events
    .filter(
      (event): event is Extract<AgentEvent, { type: "approval_resolved" }> =>
        event.type === "approval_resolved",
    )
    .map((event) =>
      event.resolution.outcome === "denied" ? "denied" : "allowed",
    );
}

export function expectApprovalOutcomes(
  events: AgentEvent[],
  expected: Array<"allowed" | "denied">,
): void {
  expectSequence(
    approvalOutcomes(events),
    expected,
    "Approval outcome sequence",
  );
}

export interface DelegationEnvelope {
  status: string;
  summary?: string;
  findings?: unknown[];
  transcriptPath?: string;
  error?: string;
  [key: string]: unknown;
}

/** Parses every `task` tool result as the delegation envelope it carries. */
export function delegationEnvelopes(
  events: AgentEvent[],
): DelegationEnvelope[] {
  return events
    .filter(
      (event): event is ToolResultEvent =>
        event.type === "tool_result" && event.name === "task",
    )
    .map((result) => {
      try {
        const parsed: unknown = JSON.parse(result.content);
        if (
          parsed !== null &&
          typeof parsed === "object" &&
          typeof (parsed as { status?: unknown }).status === "string"
        ) {
          return parsed as DelegationEnvelope;
        }
      } catch {
        // Fall through to the readable error below.
      }
      throw new Error(
        `The task tool result is not a delegation envelope: ${result.content.slice(0, 200)}`,
      );
    });
}

export function expectDelegationStatuses(
  events: AgentEvent[],
  expected: string[],
): void {
  expectSequence(
    delegationEnvelopes(events).map((envelope) => envelope.status),
    expected,
    "Delegation status sequence",
  );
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

  expectText(content, expected);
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
 *
 * This decoder is deliberately independent of the product Session reader: if
 * both shared a decoder, a reader regression could change the evidence and the
 * assertion together.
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
  expectSequence(recordTypes(records), expected, "Session record sequence");
}

function expectSequence(
  actual: string[],
  expected: string[],
  label: string,
): void {
  try {
    assert.deepEqual(actual, expected);
  } catch {
    throw new Error(
      `${label} mismatch.\n  expected: ${expected.join(", ") || "(none)"}\n  actual:   ${actual.join(", ") || "(none)"}`,
    );
  }
}

function expectText(actual: string, expected: string | RegExp): void {
  if (typeof expected === "string") {
    assert.equal(actual, expected);
  } else {
    assert.match(actual, expected);
  }
}
