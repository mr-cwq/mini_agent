import {
  type ApprovalRequest,
  normalizeProviderAttemptTrace,
  type TodoItem,
  type Usage,
} from "@mini-agent/core";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import {
  ApprovalDialog,
  approvalDecisionForKey,
  providerAttemptTraceEventLine,
  StatusBar,
  subagentEventLine,
  TodoPanel,
  Transcript,
  transcriptEntriesFromMessages,
} from "./tui.js";

describe("approvalDecisionForKey", () => {
  it("maps keys to approval scopes and defaults to deny", () => {
    expect(approvalDecisionForKey("a")).toEqual({ scope: "once" });
    expect(approvalDecisionForKey("s")).toEqual({ scope: "session" });
    expect(approvalDecisionForKey("p")).toEqual({ scope: "workspace" });
    expect(approvalDecisionForKey("d")).toEqual({ scope: "deny" });
    expect(approvalDecisionForKey("x")).toBeUndefined();
  });
});

describe("ApprovalDialog", () => {
  it("shows the tool, diff, and default deny", () => {
    const request: ApprovalRequest = {
      toolName: "edit_file",
      callId: "call_1",
      preview: {
        kind: "file",
        path: "src/a.ts",
        diff: "--- before\n+++ after\n-old\n+new",
      },
    };

    const frame = render(<ApprovalDialog request={request} />).lastFrame();

    expect(frame).toContain("Approval required: edit_file");
    expect(frame).toContain("src/a.ts");
    expect(frame).toContain("+new");
    expect(frame).toContain("default: deny");
  });

  it("attributes a subagent approval to its type and task call", () => {
    const request: ApprovalRequest = {
      toolName: "write_file",
      callId: "call_write",
      preview: { kind: "file", path: "src/a.ts" },
      subagent: { type: "implementer", taskCallId: "call_task" },
    };

    const frame = render(<ApprovalDialog request={request} />).lastFrame();

    expect(frame).toContain("subagent implementer · call_task");
  });
});

describe("StatusBar", () => {
  it("shows profile, mode, tokens, cost, and session", () => {
    const usage: Usage = {
      inputTokens: 1_000,
      outputTokens: 500,
      totalTokens: 1_500,
    };

    const frame = render(
      <StatusBar
        profileName="main"
        mode="ask"
        usage={usage}
        sessionId="abcdef123456"
        status="ready"
        pricing={{
          inputPerMillion: 1,
          outputPerMillion: 2,
          currency: "USD",
        }}
      />,
    ).lastFrame();

    expect(frame).toContain("main · ask · in 1000 out 500");
    expect(frame).toContain("0.0020 USD");
    expect(frame).toContain("session abcdef12");
  });

  it("includes cache token costs using micro-unit pricing", () => {
    const frame = render(
      <StatusBar
        profileName="main"
        mode="ask"
        usage={{
          inputTokens: 1_000,
          outputTokens: 500,
          totalTokens: 2_001_500,
          cacheReadInputTokens: 1_000_000,
          cacheWriteInputTokens: 1_000_000,
        }}
        status="ready"
        pricing={{
          inputPerMillion: 1,
          outputPerMillion: 2,
          cacheReadPerMillion: 0.1,
          cacheWritePerMillion: 0.2,
          currency: "USD",
        }}
      />,
    ).lastFrame();

    expect(frame).toContain("main · ask · in 1000 out 500");
    expect(frame).toContain("0.3020 USD");
  });

  it("omits cost instead of crashing when usage cannot be costed", () => {
    const frame = render(
      <StatusBar
        profileName="main"
        mode="ask"
        usage={{
          inputTokens: -1,
          outputTokens: 5,
          totalTokens: 4,
        }}
        status="ready"
        pricing={{
          inputPerMillion: 1,
          outputPerMillion: 2,
          currency: "USD",
        }}
      />,
    ).lastFrame();

    expect(frame).toContain("main · ask · in -1 out 5");
    expect(frame).not.toContain("USD");
  });
});

describe("Transcript", () => {
  it("renders user, assistant, and tool entries", () => {
    const frame = render(
      <Transcript
        entries={[
          { id: 1, kind: "user", text: "hi" },
          { id: 2, kind: "assistant", text: "hello" },
          { id: 3, kind: "tool", text: "▸ shell" },
        ]}
      />,
    ).lastFrame();

    expect(frame).toContain("you › hi");
    expect(frame).toContain("hello");
    expect(frame).toContain("▸ shell");
  });
});

describe("transcriptEntriesFromMessages", () => {
  it("renders a resumed conversation in order", () => {
    const entries = transcriptEntriesFromMessages([
      { role: "user", parts: [{ type: "text", text: "hello" }] },
      {
        role: "assistant",
        parts: [
          { type: "text", text: "reading" },
          {
            type: "tool_call",
            id: "call_1",
            name: "read_file",
            arguments: "{}",
          },
        ],
      },
      {
        role: "tool",
        parts: [
          {
            type: "tool_result",
            toolCallId: "call_1",
            content: "contents",
            isError: false,
          },
        ],
      },
    ]);

    expect(entries.map((entry) => entry.kind)).toEqual([
      "user",
      "assistant",
      "tool",
      "tool",
    ]);
    expect(entries[0]?.text).toBe("hello");
    expect(entries[1]?.text).toBe("reading");
    expect(entries[2]?.text).toBe("▸ read_file");
    expect(entries[3]?.text).toBe("↳ ok — contents");
  });

  it("skips reasoning parts when reconstructing the transcript", () => {
    const entries = transcriptEntriesFromMessages([
      {
        role: "user",
        parts: [
          { type: "text", text: "question" },
          { type: "reasoning", text: "user reasoning is not user text" },
        ],
      },
      {
        role: "assistant",
        parts: [
          {
            type: "reasoning",
            text: "SECRET_THINKING",
            summary: "SECRET_SUMMARY",
            providerMetadata: [
              { adapter: "a", model: "m", data: { signature: "SECRET_SIG" } },
            ],
          },
          { type: "text", text: "answer" },
          {
            type: "tool_call",
            id: "call_1",
            name: "read_file",
            arguments: "{}",
          },
        ],
      },
    ]);

    expect(entries.map((entry) => entry.kind)).toEqual([
      "user",
      "assistant",
      "tool",
    ]);
    expect(entries.map((entry) => entry.text)).toEqual([
      "question",
      "answer",
      "▸ read_file",
    ]);
    const rendered = entries.map((entry) => entry.text).join("\n");
    expect(rendered).not.toContain("SECRET");
    expect(rendered).not.toContain("reasoning");

    const frame = render(<Transcript entries={entries} />).lastFrame();
    expect(frame).toContain("answer");
    expect(frame).not.toContain("SECRET_THINKING");
  });
});

describe("TodoPanel", () => {
  it("renders todo statuses", () => {
    const todos: TodoItem[] = [
      { content: "done", status: "completed" },
      { content: "working", status: "in_progress" },
      { content: "later", status: "pending" },
    ];

    const frame = render(<TodoPanel todos={todos} />).lastFrame();

    expect(frame).toContain("✓ done");
    expect(frame).toContain("◐ working");
    expect(frame).toContain("○ later");
  });
});

describe("subagent progress", () => {
  it("renders one-line subagent progress", () => {
    const line = subagentEventLine({
      type: "subagent_event",
      toolCallId: "call_task",
      subagentType: "explore",
      phase: "tool_call",
      message: "▸ read_file",
    });

    expect(line).toBe("subagent explore · ▸ read_file");

    const frame = render(
      <Transcript entries={[{ id: 1, kind: "subagent", text: line }]} />,
    ).lastFrame();

    expect(frame).toContain("subagent explore");
    expect(frame).toContain("read_file");
  });
});

describe("provider attempt traces", () => {
  const usage: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
  const baseAttempt = {
    profile: "main",
    connection: "openai",
    adapter: "openai-compatible",
    model: "gpt-test",
    attempt: 1,
    outcome: "success" as const,
    decision: "completed" as const,
    latencyMs: 20,
  };
  const baseTrace = {
    callId: "call_1",
    operation: "stream" as const,
    outcome: "success" as const,
    durationMs: 25,
    usage,
    costs: [],
    attempts: [baseAttempt],
    filtered: [],
  };

  it("stays quiet for normal and retry-only successes", () => {
    expect(
      providerAttemptTraceEventLine({
        type: "provider_attempt_trace",
        trace: normalizeProviderAttemptTrace(baseTrace),
      }),
    ).toBeUndefined();

    const retryOnly = normalizeProviderAttemptTrace({
      ...baseTrace,
      attemptCount: 2,
      attempts: [
        {
          ...baseAttempt,
          outcome: "error",
          category: "timeout",
          retryable: true,
          decision: "retry",
        },
        { ...baseAttempt, attempt: 2 },
      ],
    });
    expect(
      providerAttemptTraceEventLine({
        type: "provider_attempt_trace",
        trace: retryOnly,
      }),
    ).toBeUndefined();
  });

  it("renders a compact system line for fallback and failure traces", () => {
    const fallback = normalizeProviderAttemptTrace({
      ...baseTrace,
      attemptCount: 2,
      attempts: [
        {
          ...baseAttempt,
          outcome: "error",
          category: "overloaded",
          decision: "fallback",
        },
        {
          ...baseAttempt,
          profile: "backup",
          connection: "anthropic",
          adapter: "anthropic",
          model: "claude-test",
          requestId: "req_backup",
        },
      ],
    });
    const fallbackLine = providerAttemptTraceEventLine({
      type: "provider_attempt_trace",
      trace: fallback,
    });
    expect(fallbackLine).toBeDefined();
    expect(fallbackLine).toContain("provider: success");
    expect(fallbackLine).toContain("fallbacks=1");
    expect(fallbackLine).toContain("backup/claude-test");

    const frame = render(
      <Transcript
        entries={[
          {
            id: 1,
            kind: "system",
            text: fallbackLine ?? "",
          },
        ]}
      />,
    ).lastFrame();
    expect(frame).toContain("provider: success");
    expect(frame).toContain("backup/claude-test");

    const failed = normalizeProviderAttemptTrace({
      ...baseTrace,
      outcome: "error",
      attempts: [
        {
          ...baseAttempt,
          outcome: "error",
          category: "authentication",
          status: 401,
          retryable: false,
          decision: "fail_fast",
        },
      ],
    });
    const failedLine = providerAttemptTraceEventLine({
      type: "provider_attempt_trace",
      trace: failed,
    });
    expect(failedLine).toContain("provider: error");
    expect(failedLine).toContain("category=authentication");
    expect(failedLine).toContain("status=401");
  });
});
