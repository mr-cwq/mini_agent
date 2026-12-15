import type {
  AgentRunResult,
  ApprovalRequest,
  Message,
  TodoItem,
  Usage,
} from "@mini-agent/core";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import {
  ApprovalDialog,
  approvalDecisionForKey,
  replaceSystemPromptBase,
  type SessionContext,
  StatusBar,
  sessionContextAfterRun,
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

describe("sessionContextAfterRun", () => {
  const previous: SessionContext = {
    messages: [
      { role: "user", parts: [{ type: "text", text: "first" }] },
      { role: "assistant", parts: [{ type: "text", text: "answer" }] },
    ],
    system: "base system",
  };
  const usage: Usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

  it("commits the messages and system of a completed run", () => {
    const messages: Message[] = [
      ...previous.messages,
      { role: "user", parts: [{ type: "text", text: "second" }] },
    ];
    const result: AgentRunResult = {
      messages,
      reason: "completed",
      usage,
      system: "compacted system",
    };

    expect(sessionContextAfterRun(previous, result)).toEqual({
      messages,
      system: "compacted system",
    });
  });

  it("keeps the previous conversation when a run is cancelled", () => {
    const result: AgentRunResult = {
      messages: [
        ...previous.messages,
        { role: "user", parts: [{ type: "text", text: "partial" }] },
      ],
      reason: "cancelled",
      usage,
    };

    expect(sessionContextAfterRun(previous, result)).toBe(previous);
  });

  it("keeps the previous conversation when a run stops at max steps", () => {
    const result: AgentRunResult = {
      messages: [
        ...previous.messages,
        { role: "user", parts: [{ type: "text", text: "partial" }] },
      ],
      reason: "max_steps",
      usage,
    };

    expect(sessionContextAfterRun(previous, result)).toBe(previous);
  });
});

describe("replaceSystemPromptBase", () => {
  it("replaces a base prompt without inventing a summary", () => {
    expect(replaceSystemPromptBase("old base", "new base")).toBe("new base");
    expect(replaceSystemPromptBase(undefined, "new base")).toBe("new base");
  });

  it("keeps an existing compaction summary below the new base", () => {
    expect(
      replaceSystemPromptBase(
        "old base\n\n## Compaction summary\nGoal: keep me",
        "new base",
      ),
    ).toBe("new base\n\n## Compaction summary\nGoal: keep me");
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
