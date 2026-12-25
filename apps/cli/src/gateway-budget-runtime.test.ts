import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ProviderError, type ProviderRequest } from "@mini-agent/core";
import { collectProviderStream } from "@mini-agent/providers/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createRuntimeScriptedHarness,
  RUNTIME_TEST_ADAPTER_ID,
  RUNTIME_TEST_CREDENTIAL_ENV,
  type RuntimeScriptedHarness,
  scriptedText,
} from "./gateway-test-support.js";
import { createRuntimeRunScope, loadRuntime, type Runtime } from "./runtime.js";

let workspace: string;

const BUDGET_ENV_KEYS = [
  "MINI_AGENT_BUDGET_MAX_TOKENS",
  "MINI_AGENT_BUDGET_MAX_COST_MICROS",
  "MINI_AGENT_BUDGET_CURRENCY",
] as const;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-gateway-budget-"));
});

afterEach(async () => {
  for (const key of BUDGET_ENV_KEYS) {
    Reflect.deleteProperty(process.env, key);
  }
  await rm(workspace, { recursive: true, force: true });
});

function providerEntry() {
  return {
    adapter: RUNTIME_TEST_ADAPTER_ID,
    baseURL: "https://example.com/v1",
    apiKeyEnv: RUNTIME_TEST_CREDENTIAL_ENV,
  };
}

async function writeConfig(value: Record<string, unknown>): Promise<void> {
  const directory = path.join(workspace, ".mini-agent");
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "config.json"),
    JSON.stringify(value),
    "utf8",
  );
}

function baseConfig(budget?: Record<string, unknown>) {
  return {
    providers: { primary: providerEntry() },
    models: {
      primary: {
        connection: "primary",
        model: "primary-model",
        maxOutputTokens: 10,
      },
    },
    roles: { orchestrator: { candidates: ["primary"] } },
    permissions: "ask",
    ...(budget !== undefined ? { budget } : {}),
  };
}

function streamRequest(model: string): ProviderRequest {
  return {
    model,
    messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    tools: [],
  };
}

async function loadTestRuntime(
  harness: RuntimeScriptedHarness,
  options: { modelProfile?: string } = {},
): Promise<Runtime> {
  return loadRuntime({
    cwd: workspace,
    persistSession: false,
    registry: harness.registry,
    credentialService: harness.credentialService,
    ...(options.modelProfile !== undefined
      ? { modelProfile: options.modelProfile }
      : {}),
  });
}

const RUN_USAGE = { inputTokens: 5, outputTokens: 5, totalTokens: 10 };

describe("CLI runtime budget wiring", () => {
  it("loads file budget config into the run ledger shared by role and explicit-profile calls", async () => {
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "primary-model": scriptedText("role answer", { usage: RUN_USAGE }),
      },
    });
    await writeConfig(baseConfig({ maxTokens: 100_000 }));
    const runtime = await loadTestRuntime(harness);
    expect(runtime.config.budget).toEqual({ maxTokens: 100_000 });

    const scope = createRuntimeRunScope(runtime);
    expect(scope.gatewayRun?.budgetLedger.limits).toEqual({
      maxTokens: 100_000,
    });

    const roleResult = await collectProviderStream(
      scope.execution.provider,
      streamRequest(scope.baseline.model),
    );
    expect(roleResult.text).toBe("role answer");
    expect(scope.gatewayRun?.budgetLedger.consumedTokens).toBe(10);

    const explicitProfile = scope.gatewayRun?.profile("primary");
    expect(explicitProfile).toBeDefined();
    if (explicitProfile === undefined) {
      return;
    }
    const explicitResult = await collectProviderStream(
      explicitProfile,
      streamRequest(scope.baseline.model),
    );
    expect(explicitResult.text).toBe("role answer");
    expect(scope.gatewayRun?.budgetLedger.consumedTokens).toBe(20);
    expect(harness.calls).toHaveLength(2);

    // Every top-level Run opens a fresh gateway scope with an empty ledger.
    const freshScope = createRuntimeRunScope(runtime);
    expect(freshScope.gatewayRun?.budgetLedger.consumedTokens).toBe(0);
    const freshResult = await collectProviderStream(
      freshScope.execution.provider,
      streamRequest(freshScope.baseline.model),
    );
    expect(freshResult.text).toBe("role answer");
    expect(freshScope.gatewayRun?.budgetLedger.consumedTokens).toBe(10);
    expect(harness.calls).toHaveLength(3);
  });

  it("applies the configured budget when an explicit model profile is selected", async () => {
    const harness = createRuntimeScriptedHarness({
      behaviors: {
        "primary-model": scriptedText("chosen answer", { usage: RUN_USAGE }),
      },
    });
    await writeConfig(baseConfig({ maxTokens: 100_000 }));
    const runtime = await loadTestRuntime(harness, {
      modelProfile: "primary",
    });
    const scope = createRuntimeRunScope(runtime);
    expect(scope.baseline.profileName).toBe("primary");
    expect(scope.gatewayRun?.budgetLedger.limits).toEqual({
      maxTokens: 100_000,
    });

    const result = await collectProviderStream(
      scope.execution.provider,
      streamRequest(scope.baseline.model),
    );
    expect(result.text).toBe("chosen answer");
    expect(scope.gatewayRun?.budgetLedger.consumedTokens).toBe(10);
  });

  it("applies budget environment aliases to the run ledger and fails quota pre-network", async () => {
    process.env.MINI_AGENT_BUDGET_MAX_TOKENS = "1";
    process.env.MINI_AGENT_BUDGET_MAX_COST_MICROS = "500";
    process.env.MINI_AGENT_BUDGET_CURRENCY = "USD";
    const harness = createRuntimeScriptedHarness({
      behaviors: { "primary-model": scriptedText("unreachable") },
    });
    await writeConfig(baseConfig());

    const runtime = await loadTestRuntime(harness);
    expect(runtime.config.budget).toEqual({
      maxTokens: 1,
      maxCostMicros: 500,
      currency: "USD",
    });
    const scope = createRuntimeRunScope(runtime);
    expect(scope.gatewayRun?.budgetLedger.limits).toEqual({
      maxTokens: 1,
      maxCostMicros: 500,
      currency: "USD",
    });

    const result = await collectProviderStream(
      scope.execution.provider,
      streamRequest(scope.baseline.model),
    );
    expect(result.failed).toBe(true);
    const error = result.error as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.category).toBe("quota");
    expect(error.retryable).toBe(false);
    expect(harness.calls).toHaveLength(0);
  });
});
