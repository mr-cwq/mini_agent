import {
  type AgentEvent,
  type AgentRunResult,
  buildGraphReport,
  type GraphResult,
  normalizeProviderAttemptTrace,
  type ProviderAttemptTrace,
} from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import { createRenderer, type RendererIO } from "./render.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const USAGE = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const stamp = {
  planId: PLAN_ID,
  graphAttempt: 1,
  graphSeq: 1,
  at: "2026-12-18T00:00:01.000Z",
};

function captureIO(): {
  io: RendererIO;
  stdout: () => string;
  stderr: () => string;
} {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
    },
    stdout: () => out,
    stderr: () => err,
  };
}

function graphResultOf(): GraphResult {
  return {
    protocolVersion: 1,
    planId: PLAN_ID,
    status: "completed",
    counts: {
      total: 1,
      nodes: {
        pending: 0,
        ready: 0,
        running: 0,
        completed: 1,
        failed: 0,
        blocked: 0,
        cancelled: 0,
        budget_exceeded: 0,
        interrupted: 0,
      },
      apply: {
        not_applicable: 1,
        pending: 0,
        running: 0,
        applied: 0,
        conflict: 0,
        failed: 0,
        skipped: 0,
      },
    },
    usage: USAGE,
    timings: {
      startedAt: "2026-12-18T00:00:01.000Z",
      finishedAt: "2026-12-18T00:00:02.000Z",
      durationMs: 1_000,
    },
    summary: `Plan ${PLAN_ID}: completed`,
    nodes: [],
  };
}

function reportOf(result: GraphResult) {
  return buildGraphReport({
    planId: PLAN_ID,
    graphAttempt: 1,
    status: "completed",
    usage: result.usage,
    timings: result.timings,
    budgets: { tokens: 500_000, timeMs: 1_800_000 },
    warnings: [],
    nodes: [],
  });
}

function runResult(): AgentRunResult {
  return {
    messages: [],
    reason: "completed",
    usage: USAGE,
  };
}

function attemptTrace(
  overrides: Record<string, unknown> = {},
): ProviderAttemptTrace {
  return normalizeProviderAttemptTrace({
    callId: "call_trace_1",
    operation: "stream",
    outcome: "success",
    durationMs: 25,
    usage: USAGE,
    costs: [],
    attempts: [
      {
        profile: "main",
        connection: "openai",
        adapter: "openai-compatible",
        model: "gpt-test",
        attempt: 1,
        outcome: "success",
        decision: "completed",
        latencyMs: 25,
      },
    ],
    filtered: [],
    ...overrides,
  });
}

describe("createRenderer", () => {
  it("EV-05 writes graph events and graph_result unchanged before one outer result", () => {
    const output = captureIO();
    const renderer = createRenderer("stream-json", output.io);
    const started: AgentEvent = {
      ...stamp,
      type: "graph_started",
      protocolVersion: 1,
      nodeIds: ["scan"],
      nodeCount: 1,
      nodes: [{ id: "scan", type: "explore", dependsOn: [] }],
      budgets: { tokens: 500_000, timeMs: 1_800_000 },
      permissionMode: "ask",
    };
    const result = graphResultOf();
    const report = reportOf(result);
    const graphResult: AgentEvent = {
      type: "graph_result",
      planId: PLAN_ID,
      result,
      report,
    };

    renderer.event(started);
    renderer.event(graphResult);
    renderer.event({ type: "text_delta", text: "hi" });
    renderer.finish(runResult(), "session_1", "/tmp/session.jsonl");

    const lines = output
      .stdout()
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toEqual(started);
    expect(lines[1]).toEqual(graphResult);
    expect(lines[2]).toEqual({ type: "text_delta", text: "hi" });
    expect(lines[3]).toEqual({
      type: "result",
      reason: "completed",
      usage: USAGE,
      sessionId: "session_1",
      sessionPath: "/tmp/session.jsonl",
    });
    expect(output.stderr()).toBe("");
  });

  it("EV-05 emits one graph_result line per graph without accumulating results", () => {
    const output = captureIO();
    const renderer = createRenderer("stream-json", output.io);
    const result = graphResultOf();
    const report = reportOf(result);
    renderer.event({
      type: "graph_result",
      planId: PLAN_ID,
      result,
      report,
    });
    renderer.event({
      type: "graph_result",
      planId: "plan_0123456789ABCDEFGHJKMNPQRT",
      result,
      report,
    });
    renderer.finish(runResult());

    const lines = output
      .stdout()
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((line) => line.type)).toEqual([
      "graph_result",
      "graph_result",
      "result",
    ]);
    expect(lines.at(-1)).toEqual({
      type: "result",
      reason: "completed",
      usage: USAGE,
    });
    expect(lines.at(-1)).not.toHaveProperty("graphResults");
  });

  it("hides reasoning from text output while rendering assistant text", () => {
    const output = captureIO();
    const renderer = createRenderer("text", output.io);

    renderer.event({ type: "reasoning_delta", text: "hidden thinking" });
    renderer.event({ type: "reasoning_end", summary: "hidden summary" });
    renderer.event({ type: "text_delta", text: "answer" });
    renderer.event({ type: "done", reason: "completed" });
    renderer.finish(runResult());

    expect(output.stdout()).toBe("answer\n");
    expect(output.stdout()).not.toContain("hidden");
    expect(output.stderr()).not.toContain("hidden");
  });

  it("emits normalized reasoning events on stream-json without opaque metadata", () => {
    const output = captureIO();
    const renderer = createRenderer("stream-json", output.io);
    const reasoningEndWithMetadata = {
      type: "reasoning_end",
      summary: "brief",
      providerMetadata: [
        { adapter: "a", model: "m", data: { signature: "SECRET_SIG" } },
      ],
    } as unknown as AgentEvent;

    renderer.event({ type: "reasoning_delta", text: "think" });
    renderer.event(reasoningEndWithMetadata);
    renderer.event({ type: "reasoning_end" });
    renderer.event({ type: "text_delta", text: "answer" });
    renderer.finish(runResult());

    const lines = output
      .stdout()
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toEqual([
      { type: "reasoning_delta", text: "think" },
      { type: "reasoning_end", summary: "brief" },
      { type: "reasoning_end" },
      { type: "text_delta", text: "answer" },
      {
        type: "result",
        reason: "completed",
        usage: USAGE,
      },
    ]);
    expect(output.stdout()).not.toContain("providerMetadata");
    expect(output.stdout()).not.toContain("SECRET_SIG");
  });

  it("keeps json output answer-only when reasoning is present", () => {
    const output = captureIO();
    const renderer = createRenderer("json", output.io);

    renderer.event({ type: "reasoning_delta", text: "hidden thinking" });
    renderer.event({ type: "reasoning_end", summary: "hidden summary" });
    renderer.event({ type: "text_delta", text: "answer" });
    renderer.finish(runResult());

    const parsed = JSON.parse(output.stdout()) as { text: string };
    expect(parsed.text).toBe("answer");
    expect(output.stdout()).not.toContain("hidden");
  });

  it("stream-json emits normalized citations while text and json stay answer-only", () => {
    const citation = {
      url: "https://example.test/source",
      title: "Source",
      startIndex: 0,
      endIndex: 2,
    };
    const events: AgentEvent[] = [
      { type: "text_delta", text: "answer" },
      { type: "citations", citations: [citation] },
      { type: "done", reason: "completed" },
    ];

    const streamJson = captureIO();
    const streamRenderer = createRenderer("stream-json", streamJson.io);
    for (const event of events) {
      streamRenderer.event(event);
    }
    streamRenderer.finish(runResult());
    const lines = streamJson
      .stdout()
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toContainEqual({
      type: "citations",
      citations: [citation],
    });
    expect(JSON.stringify(lines)).not.toContain("providerMetadata");

    const text = captureIO();
    const textRenderer = createRenderer("text", text.io);
    for (const event of events) {
      textRenderer.event(event);
    }
    textRenderer.finish(runResult());
    expect(text.stdout()).toBe("answer\n");
    expect(text.stderr()).not.toContain("Source");

    const json = captureIO();
    const jsonRenderer = createRenderer("json", json.io);
    for (const event of events) {
      jsonRenderer.event(event);
    }
    jsonRenderer.finish(runResult());
    expect(JSON.parse(json.stdout())).toMatchObject({ text: "answer" });
    expect(json.stdout()).not.toContain("citations");
    expect(json.stdout()).not.toContain("Source");
  });

  it("stream-json emits the full normalized provider attempt trace for every call", () => {
    const output = captureIO();
    const renderer = createRenderer("stream-json", output.io);
    const first = attemptTrace();
    const second = attemptTrace({
      callId: "call_trace_2",
      outcome: "error",
      attempts: [
        {
          profile: "main",
          connection: "openai",
          adapter: "openai-compatible",
          model: "gpt-test",
          attempt: 1,
          outcome: "error",
          category: "rate_limit",
          status: 429,
          retryable: true,
          decision: "fallback",
          requestId: "req_2",
          latencyMs: 40,
        },
        {
          profile: "backup",
          connection: "anthropic",
          adapter: "anthropic",
          model: "claude-test",
          attempt: 1,
          outcome: "error",
          category: "server",
          status: 503,
          retryable: false,
          decision: "fail",
          latencyMs: 30,
        },
      ],
      filtered: [
        {
          profile: "vision",
          reason: "capability",
          missingCapabilities: ["input.image"],
        },
      ],
    });
    const withHiddenFields = {
      ...second,
      prompt: "STREAM_PROMPT_SECRET",
      responseBody: "STREAM_BODY_SECRET",
      headers: { authorization: "STREAM_HEADER_SECRET" },
    } as unknown as ProviderAttemptTrace;

    renderer.event({ type: "provider_attempt_trace", trace: first });
    renderer.event({ type: "provider_attempt_trace", trace: withHiddenFields });
    renderer.event({ type: "text_delta", text: "answer" });
    renderer.finish(runResult());

    const lines = output
      .stdout()
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toEqual({ type: "provider_attempt_trace", trace: first });
    expect(lines[1]).toEqual({ type: "provider_attempt_trace", trace: second });
    expect(lines[2]).toEqual({ type: "text_delta", text: "answer" });
    expect(output.stderr()).toBe("");
    const serialized = output.stdout();
    expect(serialized).not.toContain("STREAM_PROMPT_SECRET");
    expect(serialized).not.toContain("STREAM_BODY_SECRET");
    expect(serialized).not.toContain("STREAM_HEADER_SECRET");
  });

  it("text prints a compact attempt-trace diagnostic only for anomalous calls", () => {
    const output = captureIO();
    const renderer = createRenderer("text", output.io);
    const multiAttempt = attemptTrace({
      callId: "call_multi",
      attemptCount: 2,
      attempts: [
        {
          profile: "main",
          connection: "openai",
          adapter: "openai-compatible",
          model: "gpt-test",
          attempt: 1,
          outcome: "error",
          category: "timeout",
          retryable: true,
          decision: "retry",
          waitMs: 50,
          latencyMs: 20,
        },
        {
          profile: "main",
          connection: "openai",
          adapter: "openai-compatible",
          model: "gpt-test",
          attempt: 2,
          outcome: "success",
          decision: "completed",
          requestId: "req_retry_ok",
          latencyMs: 15,
        },
      ],
    });
    const failed = attemptTrace({
      callId: "call_failed",
      outcome: "error",
      attempts: [
        {
          profile: "main",
          connection: "openai",
          adapter: "openai-compatible",
          model: "gpt-test",
          attempt: 1,
          outcome: "error",
          category: "authentication",
          status: 401,
          retryable: false,
          decision: "fail",
          latencyMs: 12,
        },
      ],
    });
    const filteredOnly = attemptTrace({
      callId: "call_filtered",
      outcome: "error",
      attempts: [],
      attemptCount: 0,
      filtered: [
        {
          profile: "vision",
          reason: "capability",
          missingCapabilities: ["input.image"],
        },
        { profile: "cheap", reason: "budget" },
      ],
      filteredCount: 2,
    });

    renderer.event({ type: "provider_attempt_trace", trace: attemptTrace() });
    renderer.event({ type: "provider_attempt_trace", trace: multiAttempt });
    renderer.event({ type: "provider_attempt_trace", trace: failed });
    renderer.event({ type: "provider_attempt_trace", trace: filteredOnly });
    renderer.event({ type: "text_delta", text: "answer" });
    renderer.event({ type: "done", reason: "completed" });

    const stderr = output.stderr();
    expect(stderr).not.toContain("call_trace_1");
    expect(stderr).toContain(
      "[provider] call_multi outcome=success attempts=2",
    );
    expect(stderr).toContain("decision=completed");
    expect(stderr).toContain("requestId=req_retry_ok");
    expect(stderr).toContain("[provider] call_failed outcome=error attempts=1");
    expect(stderr).toContain("category=authentication");
    expect(stderr).toContain("status=401");
    expect(stderr).toContain(
      "[provider] call_filtered outcome=error attempts=0",
    );
    expect(stderr).toContain("filtered=2");
    expect(stderr).toContain("reasons=capability,budget");
    expect(output.stdout()).toBe("answer\n");
  });

  it("keeps json output answer-only for attempt trace events", () => {
    const output = captureIO();
    const renderer = createRenderer("json", output.io);
    const trace = attemptTrace({
      callId: "call_json_trace",
      outcome: "error",
      attempts: [
        {
          profile: "main",
          connection: "openai",
          adapter: "openai-compatible",
          model: "gpt-test",
          attempt: 1,
          outcome: "error",
          category: "network",
          retryable: true,
          decision: "fail",
          latencyMs: 15,
        },
      ],
    });

    renderer.event({ type: "provider_attempt_trace", trace });
    renderer.event({ type: "text_delta", text: "answer" });
    renderer.finish(runResult());

    expect(JSON.parse(output.stdout())).toMatchObject({ text: "answer" });
    expect(output.stdout()).not.toContain("call_json_trace");
    expect(output.stdout()).not.toContain("provider_attempt_trace");
    expect(output.stderr()).toBe("");
  });

  it("EV-06 prints compact graph lines and the report summary on stderr in text mode", () => {
    const output = captureIO();
    const renderer = createRenderer("text", output.io);
    const result = graphResultOf();
    const report = reportOf(result);
    const events: AgentEvent[] = [
      {
        ...stamp,
        type: "graph_started",
        protocolVersion: 1,
        nodeIds: ["scan"],
        nodeCount: 1,
        nodes: [{ id: "scan", type: "explore", dependsOn: [] }],
        budgets: { tokens: 500_000, timeMs: 1_800_000 },
        permissionMode: "ask",
      },
      {
        ...stamp,
        graphSeq: 2,
        type: "node_ready",
        nodeId: "scan",
        attempt: 1,
        dependencyIds: [],
      },
      {
        ...stamp,
        graphSeq: 3,
        type: "node_started",
        nodeId: "scan",
        attempt: 1,
        subagentType: "explore",
        kind: "read-only",
        resumed: false,
      },
      {
        ...stamp,
        graphSeq: 4,
        type: "node_finished",
        nodeId: "scan",
        attempt: 1,
        status: "completed",
        usage: USAGE,
        durationMs: 100,
        finishedAt: "2026-12-18T00:00:02.000Z",
        applyStatus: "not_applicable",
      },
      {
        ...stamp,
        graphSeq: 5,
        type: "graph_finished",
        status: "completed",
        counts: result.counts,
        usage: USAGE,
        durationMs: 1_000,
        finishedAt: "2026-12-18T00:00:02.000Z",
      },
      { type: "graph_result", planId: PLAN_ID, result, report },
    ];

    for (const event of events) {
      renderer.event(event);
    }
    renderer.event({ type: "text_delta", text: "assistant text" });
    renderer.event({ type: "done", reason: "completed" });
    renderer.finish(runResult(), "session_1");

    expect(output.stdout()).toBe("assistant text\n");
    expect(output.stderr()).toContain(
      `[graph] started ${PLAN_ID} attempt=1 nodes=1`,
    );
    expect(output.stderr()).toContain("[node] ready scan attempt=1 deps=none");
    expect(output.stderr()).toContain(
      "[node] finished scan attempt=1 status=completed",
    );
    expect(output.stderr()).toContain(
      `[graph] finished ${PLAN_ID} attempt=1 status=completed`,
    );
    expect(output.stderr()).toContain(
      `[graph] report ${PLAN_ID} attempt=1 status=completed tokens=15/500000`,
    );
    expect(output.stderr()).toContain("[done] completed");
  });
});
