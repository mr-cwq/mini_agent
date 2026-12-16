import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentEvent, ApprovalRequest } from "@mini-agent/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  delegationEnvelopes,
  expectApprovalOutcomes,
  expectDelegationStatuses,
  expectEventOrder,
  expectFile,
  expectFileMissing,
  expectNoErrors,
  expectRecordTypes,
  expectToolError,
  expectToolResult,
  expectToolSequence,
  readSessionRecords,
  recordTypes,
} from "./assertions.ts";

const events: AgentEvent[] = [
  { type: "tool_call_start", id: "call-1", name: "read_file" },
  {
    type: "tool_result",
    toolCallId: "call-1",
    name: "read_file",
    content: "hello from the eval fixture",
    isError: false,
  },
  { type: "done", reason: "completed" },
];

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-eval-assert-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

describe("semantic assertions", () => {
  it("matches the tool-call sequence in order", () => {
    expect(() => {
      expectToolSequence(events, ["read_file"]);
    }).not.toThrow();

    expect(() => {
      expectToolSequence(events, ["shell"]);
    }).toThrow(/expected: shell\n {2}actual: {3}read_file/);
  });

  it("finds a tool result by name and checks its content", () => {
    expect(expectToolResult(events, "read_file", /hello/).isError).toBe(false);
    expect(() => {
      expectToolResult(events, "read_file", "goodbye");
    }).toThrow();
  });

  it("requires an error flag for expectToolError", () => {
    expect(() => {
      expectToolError(events, "read_file", /hello/);
    }).toThrow(/expected the "read_file" tool result to be an error/i);
  });

  it("reports agent error events", () => {
    const withError: AgentEvent[] = [
      ...events,
      { type: "error", error: new Error("provider exploded") },
    ];
    expect(() => {
      expectNoErrors(withError);
    }).toThrow(/provider exploded/);
  });

  it("checks file content and absence in the fixture copy", async () => {
    await writeFile(path.join(workspace, "kept.txt"), "kept\n", "utf8");

    await expect(expectFile(workspace, "kept.txt", "kept\n")).resolves.toBe(
      undefined,
    );
    await expect(expectFileMissing(workspace, "missing.txt")).resolves.toBe(
      undefined,
    );
    await expect(expectFile(workspace, "missing.txt", "")).rejects.toThrow(
      /expected missing.txt to exist/i,
    );
  });
});

describe("event, approval, and delegation assertions", () => {
  it("checks event order as a subsequence", () => {
    expect(() => {
      expectEventOrder(events, ["tool_call_start", "tool_result", "done"]);
    }).not.toThrow();

    expect(() => {
      expectEventOrder(events, ["done", "tool_call_start"]);
    }).toThrow(/event order mismatch/i);
  });

  it("normalizes approval outcomes", () => {
    const request = {
      toolName: "write_file",
      preview: { kind: "tool", summary: "write" },
    } as unknown as ApprovalRequest;
    const approvals: AgentEvent[] = [
      {
        type: "approval_resolved",
        resolution: { request, outcome: "allowed-by-rule" },
      },
      {
        type: "approval_resolved",
        resolution: { request, outcome: "denied" },
      },
    ];

    expect(() => {
      expectApprovalOutcomes(approvals, ["allowed", "denied"]);
    }).not.toThrow();
    expect(() => {
      expectApprovalOutcomes(approvals, ["denied"]);
    }).toThrow(/approval outcome sequence mismatch/i);
  });

  it("parses delegation envelopes and their statuses", () => {
    const delegations: AgentEvent[] = [
      {
        type: "tool_result",
        toolCallId: "task-1",
        name: "task",
        content: JSON.stringify({ status: "completed", summary: "ok" }),
        isError: false,
      },
      {
        type: "tool_result",
        toolCallId: "task-2",
        name: "task",
        content: JSON.stringify({
          status: "budget_exceeded",
          summary: "partial",
        }),
        isError: true,
      },
    ];

    expect(
      delegationEnvelopes(delegations).map((item) => item.summary),
    ).toEqual(["ok", "partial"]);
    expect(() => {
      expectDelegationStatuses(delegations, ["completed", "budget_exceeded"]);
    }).not.toThrow();
    expect(() => {
      expectDelegationStatuses(delegations, ["completed"]);
    }).toThrow(/delegation status sequence mismatch/i);

    expect(() =>
      delegationEnvelopes([
        {
          type: "tool_result",
          toolCallId: "task-3",
          name: "task",
          content: "not json",
          isError: true,
        },
      ]),
    ).toThrow(/not a delegation envelope/i);
  });
});

describe("session record assertions", () => {
  it("reads CRLF JSONL and counts malformed lines", async () => {
    const filePath = path.join(workspace, "session.jsonl");
    await writeFile(
      filePath,
      '{"type":"session_start"}\r\nnot json\r\n{"type":"run_start"}\r\n',
      "utf8",
    );

    const parsed = await readSessionRecords(filePath);

    expect(parsed.malformedLines).toBe(1);
    expect(recordTypes(parsed.records)).toEqual(["session_start", "run_start"]);
  });

  it("matches a record type sequence", async () => {
    const filePath = path.join(workspace, "session.jsonl");
    await writeFile(
      filePath,
      '{"type":"session_start"}\n{"type":"run_start"}\n',
      "utf8",
    );
    const parsed = await readSessionRecords(filePath);

    expect(() => {
      expectRecordTypes(parsed.records, ["session_start", "run_start"]);
    }).not.toThrow();
    expect(() => {
      expectRecordTypes(parsed.records, ["run_start"]);
    }).toThrow(/session record sequence mismatch/i);
  });
});
