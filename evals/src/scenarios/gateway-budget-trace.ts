import assert from "node:assert/strict";
import {
  estimateProviderRequestInputTokens,
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
  prepareProviderRequest,
  SessionStore,
} from "@mini-agent/core";
import { FakeProvider } from "@mini-agent/providers";
import { collectProviderStream } from "@mini-agent/providers/testing";
import { createRenderer } from "../../../apps/cli/src/render.ts";
import { readSessionRecords } from "../assertions.ts";
import { createRunSession, loadRuntime } from "../cli-runtime.ts";
import {
  createEvalGatewayHarness,
  evalGatewayProvider,
  gatewayUsageThenError,
  writeEvalGatewayConfig,
} from "../gateway.ts";
import type { EvalScenario } from "../scenario.ts";

const FAILED_USAGE = {
  inputTokens: 810_000,
  outputTokens: 90_000,
  totalTokens: 900_000,
};
const SUCCESS_USAGE = {
  inputTokens: 80_000,
  outputTokens: 20_000,
  totalTokens: 100_000,
};
const PROMPT = "use the budgeted gateway";
const RESERVE_PROMPT = "reserve concurrency probe";
const RESERVE_USAGE = { inputTokens: 3, outputTokens: 1, totalTokens: 4 };

/**
 * Drives a scripted custom adapter through an explicitly injected registry and
 * the CLI runtime: failed-attempt reported usage is charged to the run budget
 * ledger, the first call overshoots and succeeds, the second call fails closed
 * with pre-network `quota`, and stream-json/session surfaces carry the traces.
 */
export const gatewayBudgetTraceScenario: EvalScenario = {
  name: "gateway-budget-trace",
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
        usage: SUCCESS_USAGE,
      },
    ]);
    let releaseReserve: (() => void) | undefined;
    const reserveRelease = new Promise<void>((resolve) => {
      releaseReserve = resolve;
    });
    let markReserveEntered: (() => void) | undefined;
    const reserveEntered = new Promise<void>((resolve) => {
      markReserveEntered = resolve;
    });
    const primaryFailure = gatewayUsageThenError(
      FAILED_USAGE,
      new ProviderError("primary failed after reporting usage", {
        category: "server",
        retryable: false,
        status: 503,
      }),
    );
    const harness = createEvalGatewayHarness({
      behaviors: {
        "primary-model": (request: ProviderRequest) => {
          if (containsPrompt(request, RESERVE_PROMPT)) {
            return heldReserveStream(() => {
              markReserveEntered?.();
            }, reserveRelease);
          }
          return primaryFailure(request);
        },
        "backup-model": (request) => backupTurns.stream(request),
      },
    });
    await writeEvalGatewayConfig(workspace, {
      providers: {
        primary: evalGatewayProvider(),
        backup: evalGatewayProvider(),
      },
      models: {
        primary: {
          connection: "primary",
          model: "primary-model",
          temperature: 0.1,
          maxOutputTokens: 10,
          pricing: {
            inputPerMillion: 10,
            outputPerMillion: 20,
            currency: "USD",
          },
        },
        backup: {
          connection: "backup",
          model: "backup-model",
          temperature: 0.9,
          maxOutputTokens: 10,
          pricing: {
            inputPerMillion: 5,
            outputPerMillion: 10,
            currency: "USD",
          },
        },
      },
      roles: {
        orchestrator: { candidates: ["primary", "backup"] },
        compact: { candidates: ["backup"] },
        subagent: { candidates: ["backup"] },
      },
      compaction: { threshold: 0.99, keepMessages: 6 },
      permissions: "plan",
      budget: {
        maxTokens: 1_000_000,
        maxCostMicros: 10_000_000,
        currency: "USD",
      },
    });

    const runtime = await loadRuntime({
      cwd: workspace,
      persistSession: true,
      registry: harness.registry,
      credentialService: harness.credentialService,
    });
    assert.deepEqual(runtime.config.budget, {
      maxTokens: 1_000_000,
      maxCostMicros: 10_000_000,
      currency: "USD",
    });

    let stdout = "";
    let stderr = "";
    const renderer = createRenderer("stream-json", {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    let thrown: unknown;
    try {
      await createRunSession(runtime).run(PROMPT, {
        signal: new AbortController().signal,
        onEvent: (event) => renderer.event(event),
      });
    } catch (error) {
      thrown = error;
      renderer.error(error);
    }

    assert.ok(thrown instanceof ProviderError);
    assert.equal(thrown.category, "quota");
    assert.equal(thrown.retryable, false);
    assert.match(thrown.message, /"primary" \(budget\)/);
    assert.match(thrown.message, /"backup" \(budget\)/);
    assert.ok(!thrown.message.includes(PROMPT));
    assert.deepEqual(
      harness.calls.map((call) => call.model),
      ["primary-model", "backup-model"],
    );
    assert.equal(stderr, "");

    const lines = stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const traceLines = lines.filter(
      (line) => line.type === "provider_attempt_trace",
    );
    assert.equal(traceLines.length, 2);
    const successTrace = traceLines.find(
      (line) => (line.trace as { outcome?: string }).outcome === "success",
    )?.trace as {
      usage: unknown;
      costs: unknown;
      attempts: Array<{
        profile: string;
        outcome: string;
        decision: string;
        usage?: unknown;
        cost?: unknown;
      }>;
    };
    const errorTrace = traceLines.find(
      (line) => (line.trace as { outcome?: string }).outcome === "error",
    )?.trace as {
      attemptCount: number;
      filtered: Array<{ profile: string; reason: string }>;
    };
    assert.ok(successTrace, "Expected a success trace in stream-json output.");
    assert.ok(errorTrace, "Expected an error trace in stream-json output.");
    assert.deepEqual(successTrace.usage, {
      inputTokens: 890_000,
      outputTokens: 110_000,
      totalTokens: 1_000_000,
    });
    assert.equal(successTrace.attempts.length, 2);
    assert.deepEqual(
      successTrace.attempts.map((attempt) => ({
        profile: attempt.profile,
        outcome: attempt.outcome,
        decision: attempt.decision,
      })),
      [
        { profile: "primary", outcome: "error", decision: "fallback" },
        { profile: "backup", outcome: "success", decision: "completed" },
      ],
    );
    assert.deepEqual(successTrace.attempts[0]?.usage, FAILED_USAGE);
    assert.deepEqual(successTrace.attempts[0]?.cost, {
      currency: "USD",
      inputMicros: 8_100_000,
      outputMicros: 1_800_000,
      cacheReadMicros: 0,
      cacheWriteMicros: 0,
      totalMicros: 9_900_000,
    });
    assert.deepEqual(successTrace.attempts[1]?.usage, SUCCESS_USAGE);
    assert.deepEqual(successTrace.attempts[1]?.cost, {
      currency: "USD",
      inputMicros: 400_000,
      outputMicros: 200_000,
      cacheReadMicros: 0,
      cacheWriteMicros: 0,
      totalMicros: 600_000,
    });
    assert.deepEqual(successTrace.costs, [
      {
        currency: "USD",
        inputMicros: 8_500_000,
        outputMicros: 2_000_000,
        cacheReadMicros: 0,
        cacheWriteMicros: 0,
        totalMicros: 10_500_000,
      },
    ]);
    assert.equal(errorTrace.attemptCount, 0);
    assert.deepEqual(errorTrace.filtered, [
      { profile: "primary", reason: "budget" },
      { profile: "backup", reason: "budget" },
    ]);
    assert.ok(!JSON.stringify(traceLines).includes(PROMPT));
    assert.ok(!JSON.stringify(traceLines).includes("primary failed after"));

    assert.ok(runtime.sessionStore, "Expected a persisted session.");
    const { records, malformedLines } = await readSessionRecords(
      runtime.sessionStore.path,
    );
    assert.equal(malformedLines, 0);
    const recordTypes = records.map((record) => String(record.type));
    assert.ok(recordTypes.includes("session_start"));
    assert.ok(recordTypes.includes("run_start"));
    assert.ok(recordTypes.includes("run_end"));
    const traceRecords = records.filter(
      (record) => record.type === "provider_attempt_trace",
    );
    assert.equal(traceRecords.length, 2);
    assert.deepEqual(
      traceRecords.map((record) => (record as { trace?: unknown }).trace),
      traceLines.map((line) => line.trace),
    );
    const runEnd = records.find((record) => record.type === "run_end");
    assert.equal(runEnd?.reason, "error");
    assert.equal(typeof runEnd?.error, "string");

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
    const probeRequest: ProviderRequest = {
      model: "primary-model",
      messages: [
        { role: "user", parts: [{ type: "text", text: RESERVE_PROMPT }] },
      ],
      tools: [],
    };
    const projection = estimateProviderRequestInputTokens(probeRequest) + 10;
    const reserveRun = gateway.createRun({
      budget: { maxTokens: projection + 5 },
    });
    const reserveRole = reserveRun.role("orchestrator");
    const preparedFirst = await prepareProviderRequest(
      reserveRole,
      probeRequest,
    );
    const preparedSecond = await prepareProviderRequest(
      reserveRole,
      probeRequest,
    );
    const reserveCallsBefore = harness.calls.length;
    const firstCall = collectProviderStream(reserveRole, preparedFirst);
    await reserveEntered;
    const blocked = await collectProviderStream(reserveRole, preparedSecond);
    assert.equal(blocked.failed, true);
    assert.ok(blocked.error instanceof ProviderError);
    assert.equal(blocked.error.category, "quota");
    assert.equal(blocked.error.retryable, false);
    assert.match(blocked.error.message, /"primary" \(budget\)/);
    assert.match(blocked.error.message, /"backup" \(budget\)/);
    assert.deepEqual(
      harness.calls.slice(reserveCallsBefore).map((call) => call.model),
      ["primary-model"],
    );
    releaseReserve?.();
    const firstResult = await firstCall;
    assert.equal(firstResult.failed, false);
    assert.equal(firstResult.text, "reserved");
    assert.equal(reserveRun.budgetLedger.reservedTokens, 0);
    assert.equal(reserveRun.budgetLedger.consumedTokens, 4);
    assert.equal(reserveRun.budgetLedger.settledCandidateCount, 1);
  },
};

function containsPrompt(request: ProviderRequest, marker: string): boolean {
  return request.messages.some((message) =>
    message.parts.some(
      (part) => part.type === "text" && part.text.includes(marker),
    ),
  );
}

async function* heldReserveStream(
  onEntered: () => void,
  release: Promise<void>,
): AsyncGenerator<ProviderEvent> {
  onEntered();
  await release;
  yield { type: "text_delta", text: "reserved" };
  yield { type: "usage", usage: RESERVE_USAGE };
  yield { type: "done", finishReason: "stop" };
}
