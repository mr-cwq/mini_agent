import type { LLMProvider, ProviderRequest } from "@mini-agent/core";
import {
  assertCapturedRequests,
  assertProviderRequests,
  assertProviderResult,
  ContractAssertionError,
  type ContractExpectations,
} from "./assertions.js";
import {
  type CollectedProviderResult,
  collectProviderStream,
} from "./collect.js";
import type { MockCapturedRequest, MockRequestSource } from "./mock-server.js";

export interface ContractScenario {
  /** Human-readable scenario name included in every assertion diagnostic. */
  name: string;
  provider: LLMProvider;
  request: ProviderRequest;
  /** Optional mock server (or request source) used to capture HTTP requests. */
  server?: MockRequestSource;
  expected?: ContractExpectations;
  /** Optional custom assertion invoked after the standard expectations pass. */
  assert?: (result: ContractScenarioResult) => void | Promise<void>;
}

export interface ContractScenarioResult {
  name: string;
  scenario: ContractScenario;
  /** Normalized stream/events/usage/error capture for the scenario. */
  result: CollectedProviderResult;
  /**
   * Requests received by `provider.stream` during this scenario, sliced from
   * `provider.requests` when the provider exposes that capture array.
   */
  providerRequests?: readonly ProviderRequest[];
  /**
   * HTTP requests captured by `scenario.server` during this scenario.
   */
  capturedRequests?: readonly MockCapturedRequest[];
}

/** Alias for {@link ContractScenario}. */
export type ProviderContractScenario = ContractScenario;

/** Alias for {@link ContractScenarioResult}. */
export type ProviderContractScenarioResult = ContractScenarioResult;

/**
 * Runs one provider contract scenario over `LLMProvider.stream`.
 *
 * Captured request arrays are sliced to requests made during this scenario so
 * a shared mock server or provider can run multiple scenarios sequentially.
 * Throws {@link ContractAssertionError} naming the scenario and failing field
 * on any mismatch; returns the structured result on success.
 */
export async function runContractScenario(
  scenario: ContractScenario,
): Promise<ContractScenarioResult> {
  const expected = scenario.expected ?? {};
  const providerRequestsBefore =
    getProviderRequests(scenario.provider)?.length ?? 0;
  const capturedBefore = scenario.server?.requests.length ?? 0;

  const stream = await collectProviderStream(
    scenario.provider,
    scenario.request,
  );

  const providerRequestsAll = getProviderRequests(scenario.provider);
  const providerRequests =
    providerRequestsAll === undefined
      ? undefined
      : providerRequestsAll.slice(providerRequestsBefore);
  const capturedRequests =
    scenario.server === undefined
      ? undefined
      : scenario.server.requests.slice(capturedBefore);

  const result: ContractScenarioResult = {
    name: scenario.name,
    scenario,
    result: stream,
    ...(providerRequests !== undefined ? { providerRequests } : {}),
    ...(capturedRequests !== undefined ? { capturedRequests } : {}),
  };

  const options = { scenario: scenario.name };
  assertProviderResult(stream, expected, options);

  if (expected.requests?.http !== undefined) {
    if (capturedRequests === undefined) {
      throw new ContractAssertionError(
        scenario.name,
        "requests.http",
        "expected HTTP request assertions but the scenario did not provide a mock server",
        { expected: expected.requests.http, actual: undefined },
      );
    }
    assertCapturedRequests(capturedRequests, expected.requests.http, options);
  }
  if (expected.requests?.provider !== undefined) {
    if (providerRequests === undefined) {
      throw new ContractAssertionError(
        scenario.name,
        "requests.provider",
        "expected provider request assertions but the provider does not expose a `.requests` capture array",
        { expected: expected.requests.provider, actual: undefined },
      );
    }
    assertProviderRequests(
      providerRequests,
      expected.requests.provider,
      options,
    );
  }

  if (scenario.assert !== undefined) {
    try {
      await scenario.assert(result);
    } catch (error) {
      if (error instanceof ContractAssertionError) {
        if (error.scenario === scenario.name) {
          throw error;
        }
        throw new ContractAssertionError(
          scenario.name,
          error.field,
          `custom assertion failed: ${error.message}`,
          {
            expected: error.expected,
            actual: error.actual,
            cause: error,
          },
        );
      }
      throw new ContractAssertionError(
        scenario.name,
        "assert",
        `custom assertion failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error, actual: error },
      );
    }
  }

  return result;
}

/** Alias for {@link runContractScenario}. */
export function runProviderContractScenario(
  scenario: ContractScenario,
): Promise<ContractScenarioResult> {
  return runContractScenario(scenario);
}

/** Runs scenarios sequentially and returns each structured result. */
export async function runContractScenarios(
  scenarios: readonly ContractScenario[],
): Promise<ContractScenarioResult[]> {
  const results: ContractScenarioResult[] = [];
  for (const scenario of scenarios) {
    results.push(await runContractScenario(scenario));
  }
  return results;
}

/** Alias for {@link runContractScenarios}. */
export function runProviderContractScenarios(
  scenarios: readonly ContractScenario[],
): Promise<ContractScenarioResult[]> {
  return runContractScenarios(scenarios);
}

function getProviderRequests(
  provider: LLMProvider,
): readonly ProviderRequest[] | undefined {
  if (!("requests" in provider)) {
    return undefined;
  }
  const candidate: unknown = provider.requests;
  if (!Array.isArray(candidate)) {
    return undefined;
  }
  return candidate as readonly ProviderRequest[];
}
