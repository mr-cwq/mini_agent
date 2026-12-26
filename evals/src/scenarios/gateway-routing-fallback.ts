import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type AgentEvent,
  type Message,
  ProviderError,
  SessionStore,
} from "@mini-agent/core";
import { FakeProvider } from "@mini-agent/providers";
import { collectProviderStream } from "@mini-agent/providers/testing";
import {
  createRunSession,
  loadRuntime,
} from "../../../apps/cli/src/runtime.ts";
import { readSessionRecords } from "../assertions.ts";
import {
  createEvalGatewayHarness,
  evalGatewayProvider,
  gatewayError,
  gatewayText,
  gatewayTextThenError,
} from "../gateway.ts";
import type { EvalScenario } from "../scenario.ts";

const SECRET_PROMPT = "SECRET_ROUTING_PROMPT_MARKER";

function directRequest() {
  return {
    model: "baseline-model",
    messages: [
      {
        role: "user" as const,
        parts: [{ type: "text" as const, text: SECRET_PROMPT }],
      },
    ],
    tools: [],
  };
}

/**
 * Drives the gateway through the CLI runtime and public ModelGateway API:
 * capability/modality/context/budget/health filtering, deterministic config
 * order, pre-output fallback, pin stickiness, post-output terminal failure,
 * aggregate sanitized errors, and trace event/session facts.
 */
export const gatewayRoutingFallbackScenario: EvalScenario = {
  name: "gateway-routing-fallback",
  fixture: "gateway-project",
  async run({ workspace }) {
    const backupTurns = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_read_readme",
            name: "read_file",
            arguments: { path: "README.md" },
          },
        ],
        usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
      },
      {
        text: "routing complete",
        usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 },
      },
    ]);
    const harness = createEvalGatewayHarness({
      behaviors: {
        "primary-model": gatewayError(
          new ProviderError("primary unavailable", {
            category: "server",
            retryable: false,
            status: 500,
          }),
        ),
        "backup-model": (request) => backupTurns.stream(request),
        "failA-model": gatewayError(
          new ProviderError("failA unavailable", {
            category: "server",
            retryable: false,
            status: 500,
          }),
        ),
        "failB-model": gatewayError(
          new ProviderError("failB bad gateway", {
            category: "server",
            retryable: false,
            status: 502,
          }),
        ),
        "postA-model": gatewayTextThenError(
          "partial output",
          new ProviderError("post output failed", {
            category: "server",
            retryable: false,
            status: 500,
          }),
        ),
        "postB-model": gatewayText("should not run"),
      },
    });
    await writeConfig(workspace);

    const runtime = await loadRuntime({
      cwd: workspace,
      persistSession: true,
      registry: harness.registry,
      credentialService: harness.credentialService,
    });
    const executionRuntime = runtime.executionRuntime;
    assert.ok(
      executionRuntime,
      "Expected a shared provider execution runtime.",
    );
    const breakerPolicy = executionRuntime.policy.circuitBreaker;
    for (
      let attempt = 0;
      attempt < breakerPolicy.failureThreshold;
      attempt += 1
    ) {
      const gate = executionRuntime.beginCircuitAttempt(
        "health",
        breakerPolicy,
      );
      assert.equal(gate.allowed, true);
      if (gate.allowed) {
        gate.lease.complete("retryable_failure");
      }
    }
    assert.equal(executionRuntime.circuitState("health"), "open");

    const initialMessages: Message[] = [
      {
        role: "user",
        parts: [
          { type: "text", text: "inspect the attached image" },
          {
            type: "image",
            source: {
              type: "inline",
              base64: "iVBORw0KGgo=",
              mediaType: "image/png",
              bytes: 8,
            },
          },
        ],
      },
    ];
    const events: AgentEvent[] = [];
    const runSession = createRunSession(runtime);
    const result = await runSession.run("route this request", {
      signal: new AbortController().signal,
      initialMessages,
      onEvent: (event) => events.push(event),
    });

    assert.equal(result.reason, "completed");
    assert.equal(harness.calls.length, 3);
    assert.deepEqual(
      harness.calls.map((call) => call.model),
      ["primary-model", "backup-model", "backup-model"],
    );
    assert.equal(harness.calls[0]?.request.model, "primary-model");
    assert.equal(harness.calls[1]?.request.model, "backup-model");
    assert.equal(harness.calls[1]?.request.temperature, 0.9);

    const traceEvents = events.filter(
      (
        event,
      ): event is Extract<AgentEvent, { type: "provider_attempt_trace" }> =>
        event.type === "provider_attempt_trace",
    );
    assert.equal(traceEvents.length, 2);
    const firstTrace = traceEvents[0]?.trace;
    const secondTrace = traceEvents[1]?.trace;
    assert.ok(firstTrace, "Expected a trace for the first logical call.");
    assert.ok(secondTrace, "Expected a trace for the second logical call.");
    assert.deepEqual(
      firstTrace.filtered.map((entry) => ({
        profile: entry.profile,
        reason: entry.reason,
      })),
      [
        { profile: "capability", reason: "capability" },
        { profile: "modality", reason: "modality" },
        { profile: "context", reason: "context_window" },
        { profile: "budget", reason: "budget" },
        { profile: "health", reason: "health" },
      ],
    );
    assert.deepEqual(firstTrace.filtered[0]?.missingCapabilities, ["tools"]);
    assert.deepEqual(firstTrace.filtered[1]?.missingCapabilities, [
      "inputModalities.image",
    ]);
    assert.equal(firstTrace.outcome, "success");
    assert.equal(firstTrace.attemptCount, 2);
    assert.deepEqual(
      firstTrace.attempts.map((attempt) => ({
        profile: attempt.profile,
        outcome: attempt.outcome,
        decision: attempt.decision,
      })),
      [
        { profile: "primary", outcome: "error", decision: "fallback" },
        { profile: "backup", outcome: "success", decision: "completed" },
      ],
    );
    assert.equal(secondTrace.outcome, "success");
    assert.equal(secondTrace.attemptCount, 1);
    assert.deepEqual(
      secondTrace.attempts.map((attempt) => attempt.profile),
      ["backup"],
    );
    assert.equal(secondTrace.filtered.length, 5);
    assert.ok(!JSON.stringify(traceEvents).includes("route this request"));
    assert.ok(!JSON.stringify(traceEvents).includes("iVBORw0KGgo="));

    assert.ok(runtime.sessionStore, "Expected a persisted session.");
    const { records, malformedLines } = await readSessionRecords(
      runtime.sessionStore.path,
    );
    assert.equal(malformedLines, 0);
    const traceRecords = records.filter(
      (record) => record.type === "provider_attempt_trace",
    );
    assert.equal(traceRecords.length, 2);
    assert.deepEqual(
      traceRecords.map((record) => (record as { trace?: unknown }).trace),
      traceEvents.map((event) => event.trace),
    );
    const loaded = await SessionStore.load(
      runtime.sessionDirectory,
      runtime.sessionStore.id,
      {
        cwd: workspace,
        workspaceRoot: workspace,
        model: runtime.profile.model,
        profile: runtime.profileName,
      },
    );
    assert.deepEqual(loaded.warnings, []);

    const gateway = runtime.modelGateway;
    assert.ok(gateway, "Expected the runtime's public model gateway.");

    const postCallsBefore = harness.calls.length;
    const postTraces: Array<{ attempts: Array<{ decision: string }> }> = [];
    const postRun = gateway.createRun({
      onTrace: (trace) => {
        postTraces.push(trace);
      },
    });
    const postResult = await collectProviderStream(
      postRun.role("post-output"),
      directRequest(),
    );
    assert.equal(postResult.failed, true);
    assert.equal(postResult.text, "partial output");
    assert.ok(postResult.error instanceof ProviderError);
    assert.equal(postResult.error.category, "server");
    assert.deepEqual(
      harness.calls.slice(postCallsBefore).map((call) => call.model),
      ["postA-model"],
    );
    assert.equal(postTraces.length, 1);
    assert.equal(postTraces[0]?.attempts.length, 1);
    assert.equal(postTraces[0]?.attempts[0]?.decision, "fail");
    assert.ok(!JSON.stringify(postTraces[0]).includes(SECRET_PROMPT));

    const failCallsBefore = harness.calls.length;
    const failTraces: Array<{
      outcome: string;
      attempts: Array<{ decision: string }>;
    }> = [];
    const failRun = gateway.createRun({
      onTrace: (trace) => {
        failTraces.push(trace);
      },
    });
    const allFail = await collectProviderStream(
      failRun.role("all-fail"),
      directRequest(),
    );
    assert.equal(allFail.failed, true);
    assert.ok(allFail.error instanceof ProviderError);
    assert.equal(allFail.error.category, "server");
    assert.equal(allFail.error.retryable, false);
    assert.equal(allFail.error.status, 502);
    assert.match(allFail.error.message, /"failA" \(server, status 500\)/);
    assert.match(allFail.error.message, /"failB" \(server, status 502\)/);
    assert.ok(!allFail.error.message.includes(SECRET_PROMPT));
    assert.deepEqual(
      harness.calls.slice(failCallsBefore).map((call) => call.model),
      ["failA-model", "failB-model"],
    );
    assert.equal(failTraces.length, 1);
    assert.equal(failTraces[0]?.outcome, "error");
    assert.deepEqual(
      failTraces[0]?.attempts.map((attempt) => attempt.decision),
      ["fallback", "fail"],
    );
    assert.ok(!JSON.stringify(failTraces[0]).includes(SECRET_PROMPT));

    const noneCallsBefore = harness.calls.length;
    const noneTraces: Array<{
      outcome: string;
      attempts: unknown[];
      filtered: Array<{ profile: string; reason: string }>;
    }> = [];
    const noneRun = gateway.createRun({
      onTrace: (trace) => {
        noneTraces.push(trace);
      },
    });
    const noneEligible = await collectProviderStream(
      noneRun.role("none-eligible"),
      directRequest(),
    );
    assert.equal(noneEligible.failed, true);
    assert.ok(noneEligible.error instanceof ProviderError);
    assert.equal(noneEligible.error.category, "unsupported_capability");
    assert.equal(noneEligible.error.retryable, false);
    assert.match(noneEligible.error.message, /"capability"/);
    assert.match(noneEligible.error.message, /citations/);
    assert.equal(harness.calls.length, noneCallsBefore);
    assert.equal(noneTraces.length, 1);
    assert.equal(noneTraces[0]?.outcome, "error");
    assert.equal(noneTraces[0]?.attempts.length, 0);
    assert.deepEqual(noneTraces[0]?.filtered, [
      {
        profile: "capability",
        reason: "capability",
        missingCapabilities: ["citations"],
      },
    ]);
  },
};

async function writeConfig(workspace: string): Promise<void> {
  const directory = path.join(workspace, ".mini-agent");
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "config.json"),
    JSON.stringify(
      {
        providers: {
          primary: evalGatewayProvider(),
          backup: evalGatewayProvider(),
          health: evalGatewayProvider(),
        },
        models: {
          capability: {
            connection: "primary",
            model: "capability-model",
            capabilityOverrides: { tools: false },
          },
          modality: {
            connection: "primary",
            model: "modality-model",
            capabilityOverrides: { inputModalities: { image: false } },
          },
          context: {
            connection: "primary",
            model: "context-model",
            contextWindow: 50,
          },
          budget: {
            connection: "primary",
            model: "budget-model",
            contextWindow: 1_000_000,
            maxOutputTokens: 500_000,
          },
          health: {
            connection: "health",
            model: "health-model",
            maxOutputTokens: 5,
          },
          primary: {
            connection: "primary",
            model: "primary-model",
            temperature: 0.1,
            maxOutputTokens: 5,
          },
          backup: {
            connection: "backup",
            model: "backup-model",
            temperature: 0.9,
            maxOutputTokens: 5,
          },
          failA: { connection: "primary", model: "failA-model" },
          failB: { connection: "backup", model: "failB-model" },
          postA: { connection: "primary", model: "postA-model" },
          postB: { connection: "backup", model: "postB-model" },
        },
        roles: {
          orchestrator: {
            candidates: [
              "capability",
              "modality",
              "context",
              "budget",
              "health",
              "primary",
              "backup",
            ],
            require: ["tools"],
          },
          "post-output": { candidates: ["postA", "postB"] },
          "all-fail": { candidates: ["failA", "failB"] },
          "none-eligible": {
            candidates: ["capability"],
            require: ["citations"],
          },
        },
        compaction: { threshold: 0.99, keepMessages: 6 },
        permissions: "plan",
        budget: { maxTokens: 100_000 },
      },
      null,
      2,
    ),
    "utf8",
  );
}
