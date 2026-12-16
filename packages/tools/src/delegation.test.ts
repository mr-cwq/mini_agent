import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentEvent,
  type ApprovalRequest,
  createPermissionPolicy,
  type DelegationContext,
  DelegationRuntime,
  type LLMProvider,
  type ProviderEvent,
  type ProviderRequest,
  type RunExecutionContext,
} from "@mini-agent/core";
import { FakeProvider } from "@mini-agent/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type DelegationRequest,
  runDelegation,
  runDelegationExecution,
} from "./delegation.js";

/**
 * Measures child runs that overlap. Read-only and implementer delegations use
 * different tool sets, so the requested tools identify the delegation kind.
 */
class ConcurrencyProbe implements LLMProvider {
  readonly name = "concurrency-probe";
  maxReadOnly = 0;
  maxImplementer = 0;
  overlap = false;
  private activeReadOnly = 0;
  private activeImplementer = 0;

  constructor(private readonly inner: LLMProvider) {}

  stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    const kind = request.tools.some((tool) => tool.name === "write_file")
      ? "implementer"
      : "read-only";
    return this.probe(kind, request);
  }

  private async *probe(
    kind: "read-only" | "implementer",
    request: ProviderRequest,
  ): AsyncIterable<ProviderEvent> {
    if (kind === "implementer") {
      if (this.activeReadOnly > 0 || this.activeImplementer > 0) {
        this.overlap = true;
      }
      this.activeImplementer += 1;
      this.maxImplementer = Math.max(
        this.maxImplementer,
        this.activeImplementer,
      );
    } else {
      if (this.activeImplementer > 0) {
        this.overlap = true;
      }
      this.activeReadOnly += 1;
      this.maxReadOnly = Math.max(this.maxReadOnly, this.activeReadOnly);
    }

    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      yield* this.inner.stream(request);
    } finally {
      if (kind === "implementer") {
        this.activeImplementer -= 1;
      } else {
        this.activeReadOnly -= 1;
      }
    }
  }
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function withTimeout<T>(
  promise: Promise<T>,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 2_000);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-delegation-"));
  await mkdir(path.join(workspace, "src"));
  await writeFile(
    path.join(workspace, "src", "a.ts"),
    "export const needle = 1;\n",
  );
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

interface DelegationFixture {
  context: DelegationContext;
  events: AgentEvent[];
  controller: AbortController;
}

function delegationFixture(
  provider: LLMProvider,
  overrides: Partial<RunExecutionContext> = {},
): DelegationFixture {
  const events: AgentEvent[] = [];
  const controller = new AbortController();
  return {
    events,
    controller,
    context: {
      execution: {
        provider,
        model: "test-model",
        permissions: createPermissionPolicy("plan"),
        workspaceRoot: workspace,
        ...overrides,
      },
      signal: controller.signal,
      emit: (event) => events.push(event),
      runtime: new DelegationRuntime(),
    },
  };
}

function request(
  overrides: Partial<DelegationRequest> = {},
): DelegationRequest {
  return {
    type: "explore",
    prompt: "Find the needle.",
    sessionId: "session_1",
    toolCallId: "call_task",
    ...overrides,
  };
}

async function readTranscript(
  sessionId: string,
  toolCallId: string,
): Promise<Array<Record<string, unknown>>> {
  const filePath = path.join(
    workspace,
    ".mini-agent",
    "subagents",
    sessionId,
    `${toolCallId}.jsonl`,
  );
  const content = await readFile(filePath, "utf8");
  return content
    .trim()
    .split(/\r?\n/)
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function submitTurn(
  summary = "Found the needle.",
  findings = ["src/a.ts contains the needle"],
) {
  return {
    toolCalls: [
      {
        id: "call_submit",
        name: "submit_result",
        arguments: { summary, findings },
      },
    ],
  };
}

describe("runDelegation", () => {
  it("runs a subagent and returns a completed envelope with its transcript", async () => {
    const provider = new FakeProvider([submitTurn()]);
    const test = delegationFixture(provider);

    const envelope = await runDelegation(request(), test.context);

    expect(envelope).toEqual({
      status: "completed",
      summary: "Found the needle.",
      findings: ["src/a.ts contains the needle"],
      transcriptPath: ".mini-agent/subagents/session_1/call_task.jsonl",
    });

    // Fresh context and the fixed read-only tool set plus the result tool.
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.messages).toEqual([
      { role: "user", parts: [{ type: "text", text: "Find the needle." }] },
    ]);
    const toolNames = provider.requests[0]?.tools
      .map((tool) => tool.name)
      .sort();
    expect(toolNames).toEqual([
      "glob",
      "grep",
      "list_dir",
      "read_file",
      "repo_map",
      "submit_result",
    ]);

    // Start, prompt, usage, assistant call, tool result, result envelope.
    const transcript = await readTranscript("session_1", "call_task");
    expect(transcript.map((record) => record.type)).toEqual([
      "subagent_start",
      "message",
      "usage",
      "message",
      "message",
      "subagent_result",
    ]);
    expect(transcript[0]).toMatchObject({
      type: "subagent_start",
      subagentType: "explore",
      sessionId: "session_1",
      toolCallId: "call_task",
      prompt: "Find the needle.",
    });
    expect(transcript.at(-1)).toMatchObject({
      type: "subagent_result",
      result: {
        status: "completed",
        summary: "Found the needle.",
      },
    });

    const phases = test.events
      .filter((event) => event.type === "subagent_event")
      .map((event) => event.phase);
    expect(phases).toContain("started");
    expect(phases).toContain("completed");
  });

  it("reminds once when a subagent never submits, then returns an error", async () => {
    const provider = new FakeProvider([
      { text: "I found nothing." },
      { text: "Still nothing to report." },
    ]);
    const test = delegationFixture(provider);

    const envelope = await runDelegation(
      request({ prompt: "Look around." }),
      test.context,
    );

    expect(envelope).toMatchObject({
      status: "error",
      transcriptPath: ".mini-agent/subagents/session_1/call_task.jsonl",
    });
    expect(envelope.status === "error" ? envelope.error : "").toContain(
      "submit_result",
    );
    expect(provider.requests).toHaveLength(2);

    const reminderMessages = provider.requests[1]?.messages ?? [];
    const reminder = reminderMessages.at(-1);
    expect(reminder?.role).toBe("user");
    expect(reminder?.parts[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("submit_result"),
    });

    const transcript = await readTranscript("session_1", "call_task");
    expect(transcript.at(-1)).toMatchObject({
      type: "subagent_result",
      result: { status: "error" },
    });
  });

  it("returns a budget_exceeded envelope with the partial result", async () => {
    const provider = new FakeProvider([
      {
        text: "Partial finding before the budget ran out.",
        usage: { inputTokens: 90, outputTokens: 60, totalTokens: 150 },
      },
    ]);
    const test = delegationFixture(provider, {
      subagentBudget: { maxTokens: 100, timeoutMs: 10_000 },
    });

    const envelope = await runDelegation(
      request({ prompt: "Look around." }),
      test.context,
    );

    expect(envelope).toMatchObject({
      status: "budget_exceeded",
      summary: "Partial finding before the budget ran out.",
      findings: [],
      transcriptPath: ".mini-agent/subagents/session_1/call_task.jsonl",
    });
    expect(provider.requests).toHaveLength(1);

    const transcript = await readTranscript("session_1", "call_task");
    expect(transcript.some((record) => record.type === "usage")).toBe(true);
    expect(transcript.at(-1)).toMatchObject({
      type: "subagent_result",
      result: { status: "budget_exceeded" },
    });
  });

  it("returns a cancelled envelope when the parent run aborts the child", async () => {
    const provider = new FakeProvider([
      { text: "This response should be cancelled.", delayMs: 5_000 },
    ]);
    const test = delegationFixture(provider);
    const timer = setTimeout(
      () => test.controller.abort(new Error("parent cancelled")),
      20,
    );

    try {
      const envelope = await runDelegation(
        request({ prompt: "Look around." }),
        test.context,
      );

      expect(envelope).toMatchObject({
        status: "cancelled",
        transcriptPath: ".mini-agent/subagents/session_1/call_task.jsonl",
      });
      expect(envelope.status === "cancelled" ? envelope.error : "").toContain(
        "cancel",
      );

      const transcript = await readTranscript("session_1", "call_task");
      expect(transcript.at(-1)).toMatchObject({
        type: "subagent_result",
        result: { status: "cancelled" },
      });
    } finally {
      clearTimeout(timer);
    }
  });

  it("returns an error envelope when the subagent throws", async () => {
    const provider = new FakeProvider([
      { error: { message: "subagent exploded", retryable: false } },
    ]);
    const test = delegationFixture(provider);

    const envelope = await runDelegation(
      request({ prompt: "Look around." }),
      test.context,
    );

    expect(envelope).toMatchObject({
      status: "error",
      transcriptPath: ".mini-agent/subagents/session_1/call_task.jsonl",
    });
    expect(envelope.status === "error" ? envelope.error : "").toContain(
      "subagent exploded",
    );
  });

  it("writes no transcript when the parent has no session", async () => {
    const provider = new FakeProvider([submitTurn()]);
    const test = delegationFixture(provider);

    const envelope = await runDelegation(
      request({ sessionId: undefined }),
      test.context,
    );

    expect(envelope).toMatchObject({ status: "completed" });
    expect(envelope.transcriptPath).toBeUndefined();
  });

  it("attributes approvals to the subagent type and task call", async () => {
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_write",
            name: "write_file",
            arguments: { path: "src/b.ts", content: "export const b = 2;\n" },
          },
        ],
      },
      submitTurn("Wrote src/b.ts.", ["src/b.ts now exports b"]),
    ]);
    const approvals: ApprovalRequest[] = [];
    const test = delegationFixture(provider, {
      permissions: createPermissionPolicy("ask"),
      approver: {
        async request(approval) {
          approvals.push(approval);
          return { scope: "once" };
        },
      },
    });

    const envelope = await runDelegation(
      request({ type: "implementer", prompt: "Write src/b.ts." }),
      test.context,
    );

    expect(envelope.status).toBe("completed");
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      toolName: "write_file",
      subagent: { type: "implementer", taskCallId: "call_task" },
    });
    await expect(
      readFile(path.join(workspace, "src", "b.ts"), "utf8"),
    ).resolves.toBe("export const b = 2;\n");
  });

  it("limits concurrent read-only delegations through the shared scheduler", async () => {
    const provider = new ConcurrencyProbe(
      new FakeProvider(Array.from({ length: 4 }, () => submitTurn())),
    );
    const test = delegationFixture(provider);

    const envelopes = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        runDelegation(
          request({
            prompt: `Find ${index}.`,
            toolCallId: `call_task_${index}`,
          }),
          test.context,
        ),
      ),
    );

    expect(envelopes.map((envelope) => envelope.status)).toEqual([
      "completed",
      "completed",
      "completed",
      "completed",
    ]);
    expect(provider.maxReadOnly).toBe(3);
  });

  it("runs implementer delegations exclusively through the shared scheduler", async () => {
    const provider = new ConcurrencyProbe(
      new FakeProvider(Array.from({ length: 3 }, () => submitTurn())),
    );
    const test = delegationFixture(provider);

    const envelopes = await Promise.all([
      runDelegation(
        request({ toolCallId: "call_read_only", prompt: "Find something." }),
        test.context,
      ),
      runDelegation(
        request({
          type: "implementer",
          toolCallId: "call_impl_1",
          prompt: "Change one thing.",
        }),
        test.context,
      ),
      runDelegation(
        request({
          type: "implementer",
          toolCallId: "call_impl_2",
          prompt: "Change another thing.",
        }),
        test.context,
      ),
    ]);

    expect(envelopes.map((envelope) => envelope.status)).toEqual([
      "completed",
      "completed",
      "completed",
    ]);
    expect(provider.maxImplementer).toBe(1);
    expect(provider.overlap).toBe(false);
  });
});

describe("runDelegationExecution", () => {
  it("returns the envelope with its usage, transcript, and no failure", async () => {
    const provider = new FakeProvider([
      {
        ...submitTurn(),
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      },
    ]);
    const test = delegationFixture(provider);

    const facts = await runDelegationExecution(request(), test.context);

    expect(facts.envelope).toEqual({
      status: "completed",
      summary: "Found the needle.",
      findings: ["src/a.ts contains the needle"],
      transcriptPath: ".mini-agent/subagents/session_1/call_task.jsonl",
    });
    expect(facts.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });
    expect(facts.transcriptPath).toBe(
      ".mini-agent/subagents/session_1/call_task.jsonl",
    );
    expect(facts.failure).toBeUndefined();
    expect(facts.budgetExceededBy).toBeUndefined();
  });

  it("classifies a missing submit_result as its own failure", async () => {
    const provider = new FakeProvider([
      { text: "I found nothing." },
      { text: "Still nothing to report." },
    ]);
    const test = delegationFixture(provider);

    const facts = await runDelegationExecution(
      request({ prompt: "Look around." }),
      test.context,
    );

    expect(facts.envelope.status).toBe("error");
    expect(facts.failure).toMatchObject({ code: "missing_subagent_result" });
    expect(facts.failure?.message).toContain("submit_result");
  });

  it("classifies a subagent error as a generic failure", async () => {
    const provider = new FakeProvider([
      { error: { message: "subagent exploded", retryable: false } },
    ]);
    const test = delegationFixture(provider);

    const facts = await runDelegationExecution(
      request({ prompt: "Look around." }),
      test.context,
    );

    expect(facts.envelope.status).toBe("error");
    expect(facts.failure).toMatchObject({ code: "subagent_error" });
    expect(facts.failure?.message).toContain("subagent exploded");
  });

  it("reports the budget dimension that stopped the subagent", async () => {
    const provider = new FakeProvider([
      {
        text: "Partial finding before the budget ran out.",
        usage: { inputTokens: 90, outputTokens: 60, totalTokens: 150 },
      },
    ]);
    const test = delegationFixture(provider, {
      subagentBudget: { maxTokens: 100, timeoutMs: 10_000 },
    });

    const facts = await runDelegationExecution(
      request({ prompt: "Look around." }),
      test.context,
    );

    expect(facts.envelope.status).toBe("budget_exceeded");
    expect(facts.budgetExceededBy).toBe("tokens");
    expect(facts.usage.totalTokens).toBe(150);
    expect(facts.failure).toBeUndefined();
  });

  it("keeps the task wrapper byte-identical to the facts envelope", async () => {
    const provider = new FakeProvider([submitTurn(), submitTurn()]);
    const test = delegationFixture(provider);

    const wrapped = await runDelegation(request(), test.context);
    const facts = await runDelegationExecution(request(), test.context);

    expect(JSON.stringify(wrapped)).toBe(JSON.stringify(facts.envelope));
  });

  it("runs a delegation under a pre-acquired lease without another queue slot", async () => {
    const provider = new FakeProvider([submitTurn()]);
    const test = delegationFixture(provider);
    const runtime = test.context.runtime;
    const signal = test.context.signal;

    const leases = await Promise.all([
      runtime.acquire("read-only", signal),
      runtime.acquire("read-only", signal),
      runtime.acquire("read-only", signal),
    ]);
    let exclusiveAcquired = false;
    const exclusive = runtime.acquire("exclusive", signal).then((lease) => {
      exclusiveAcquired = true;
      return lease;
    });
    await tick();
    expect(exclusiveAcquired).toBe(false);

    const facts = await withTimeout(
      runDelegationExecution(request(), test.context, leases[0]),
      "the pre-acquired delegation re-entered the scheduler queue",
    );

    expect(facts.envelope).toEqual({
      status: "completed",
      summary: "Found the needle.",
      findings: ["src/a.ts contains the needle"],
      transcriptPath: ".mini-agent/subagents/session_1/call_task.jsonl",
    });

    leases[1].release();
    leases[2].release();
    const exclusiveLease = await withTimeout(
      exclusive,
      "the pre-acquired lease leaked capacity",
    );
    expect(exclusiveAcquired).toBe(true);
    exclusiveLease.release();
  });

  it("releases a pre-acquired lease when the delegation errors", async () => {
    const provider = new FakeProvider([
      { error: { message: "subagent exploded", retryable: false } },
    ]);
    const test = delegationFixture(provider);
    const runtime = test.context.runtime;
    const lease = await runtime.acquire("read-only", test.context.signal);

    const facts = await runDelegationExecution(request(), test.context, lease);

    expect(facts.envelope.status).toBe("error");
    const exclusive = await withTimeout(
      runtime.acquire("exclusive", new AbortController().signal),
      "the pre-acquired lease leaked capacity after an error",
    );
    exclusive.release();
  });

  it("rejects a lease for the wrong delegation kind and releases it", async () => {
    const provider = new FakeProvider([submitTurn()]);
    const test = delegationFixture(provider);
    const runtime = test.context.runtime;
    const lease = await runtime.acquire("read-only", test.context.signal);

    const facts = await runDelegationExecution(
      request({ type: "implementer" }),
      test.context,
      lease,
    );

    expect(facts.envelope.status).toBe("error");
    expect(
      facts.envelope.status === "error" ? facts.envelope.error : "",
    ).toContain("read-only lease");
    const exclusive = await withTimeout(
      runtime.acquire("exclusive", new AbortController().signal),
      "the wrong-kind lease leaked capacity",
    );
    exclusive.release();
  });

  it("releases a pre-acquired lease when the delegation aborts", async () => {
    const provider = new FakeProvider([
      { text: "This response should be cancelled.", delayMs: 5_000 },
    ]);
    const test = delegationFixture(provider);
    const runtime = test.context.runtime;
    const lease = await runtime.acquire("read-only", test.context.signal);
    const timer = setTimeout(
      () => test.controller.abort(new Error("parent cancelled")),
      20,
    );

    try {
      const facts = await runDelegationExecution(
        request(),
        test.context,
        lease,
      );

      expect(facts.envelope.status).toBe("cancelled");
      const exclusive = await withTimeout(
        runtime.acquire("exclusive", new AbortController().signal),
        "the pre-acquired lease leaked capacity after an abort",
      );
      exclusive.release();
    } finally {
      clearTimeout(timer);
    }
  });
});
