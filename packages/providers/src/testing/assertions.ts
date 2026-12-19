import { inspect } from "node:util";
import {
  type Citation,
  type FinishReason,
  ProviderError,
  type ProviderErrorCategory,
  type ProviderEvent,
  type ProviderMetadata,
  type ProviderRequest,
  type Usage,
} from "@mini-agent/core";
import type { CollectedProviderResult, ProviderEventType } from "./collect.js";
import type { MockCapturedRequest } from "./mock-server.js";

/** Recursive partial used by deep-subset contract expectations. */
export type ContractDeepPartial<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer U)[]
    ? readonly ContractDeepPartial<U>[]
    : T extends object
      ? { readonly [K in keyof T]?: ContractDeepPartial<T[K]> }
      : T;

/** Partial event expectation; arrays must match in length, objects match as subsets. */
export type ContractEventExpectation = {
  [K in ProviderEventType]: ContractDeepPartial<
    Extract<ProviderEvent, { type: K }>
  > & { type: K };
}[ProviderEventType];

export interface ProviderEventsExpectation {
  /** Exact ordered sequence of provider event types. */
  eventTypes?: readonly ProviderEventType[];
  /** Ordered detailed event expectations matched pairwise as deep subsets. */
  events?: readonly ContractEventExpectation[];
  eventCount?: number;
}

export type ProviderEventsExpectationInput =
  | ProviderEventsExpectation
  | readonly ProviderEventType[]
  | readonly ContractEventExpectation[];

export interface ContractToolCallExpectation {
  index?: number;
  id?: string;
  name?: string;
  /**
   * A string matches raw argument text; any other value is matched against
   * the parsed JSON arguments.
   */
  arguments?: unknown;
}

export interface ContractUsageExpectation extends ContractDeepPartial<Usage> {
  /** Require the exact set of usage fields and values. Default: subset match. */
  exact?: boolean;
}

export interface ContractErrorExpectation {
  /** Matches `error.name` (for example `ProviderError` or `AbortError`). */
  name?: string;
  /** Require a `ProviderError` instance. Default true. */
  providerError?: boolean;
  category?: ProviderErrorCategory;
  retryable?: boolean;
  status?: number;
  retryAfterMs?: number;
  provider?: string;
  connection?: string;
  model?: string;
  requestId?: string;
  attempt?: number;
  /** Exact message string or RegExp tested against the message. */
  message?: string | RegExp;
  /** Substring that must appear in the error message. */
  messageIncludes?: string;
  /** Exact detail string or RegExp tested against `ProviderError.detail`. */
  detail?: string | RegExp;
  /** Substring that must appear in `ProviderError.detail`. */
  detailIncludes?: string;
  check?: (error: unknown) => boolean | undefined;
}

export interface ContractHttpRequestExpectation {
  method?: string;
  /** Raw request target including query string. */
  url?: string;
  path?: string;
  query?: string;
  /** Case-insensitive header expectations; values may be exact strings or RegExp. */
  headers?: Readonly<Record<string, string | RegExp>>;
  /** Exact body text or RegExp tested against it. */
  body?: string | RegExp;
  bodyContains?: string;
  /** Deep-subset match against JSON-parsed body. */
  json?: unknown;
  check?: (request: MockCapturedRequest) => boolean | undefined;
}

export type ContractProviderRequestExpectation = ContractDeepPartial<
  Omit<ProviderRequest, "signal">
> & {
  check?: (request: ProviderRequest) => boolean | undefined;
};

export interface ContractRequestsExpectation {
  /** Expected mock-server HTTP requests captured during the scenario. */
  http?: readonly ContractHttpRequestExpectation[];
  /** Expected `provider.stream` requests when the provider exposes `.requests`. */
  provider?: readonly ContractProviderRequestExpectation[];
}

export interface ContractExpectations extends ProviderEventsExpectation {
  text?: string;
  reasoning?: string;
  reasoningSummary?: string;
  citations?: readonly ContractDeepPartial<Citation>[];
  toolCalls?: readonly ContractToolCallExpectation[];
  usage?: ContractUsageExpectation;
  finishReason?: FinishReason | null;
  rawFinishReason?: string;
  providerMetadata?: ContractDeepPartial<ProviderMetadata>;
  /**
   * Expected thrown error. `null` asserts no error; omitting the field does
   * not assert on error outcome.
   */
  error?: ContractErrorExpectation | null;
  requests?: ContractRequestsExpectation;
}

/** Alias for {@link ContractExpectations}. */
export type ProviderContractExpectations = ContractExpectations;

export interface ContractAssertionOptions {
  /** Scenario name included in diagnostics. Defaults to `<standalone>`. */
  scenario?: string;
}

export interface ContractAssertionErrorDetails {
  expected?: unknown;
  actual?: unknown;
  cause?: unknown;
}

/** Thrown when a contract scenario or standalone assertion does not match. */
export class ContractAssertionError extends Error {
  readonly scenario: string;
  readonly field: string;
  readonly expected: unknown;
  readonly actual: unknown;

  constructor(
    scenario: string,
    field: string,
    message: string,
    details: ContractAssertionErrorDetails = {},
  ) {
    const parts = [message];
    if ("expected" in details) {
      parts.push(`expected ${formatValue(details.expected)}`);
    }
    if ("actual" in details) {
      parts.push(`actual ${formatValue(details.actual)}`);
    }
    super(
      `Contract scenario "${scenario}" failed at "${field}": ${parts.join("; ")}`,
      details.cause === undefined ? undefined : { cause: details.cause },
    );
    this.name = "ContractAssertionError";
    this.scenario = scenario;
    this.field = field;
    this.expected = details.expected;
    this.actual = details.actual;
  }
}

export function assertProviderEvents(
  events: readonly ProviderEvent[],
  expected: ProviderEventsExpectationInput,
  options: ContractAssertionOptions = {},
): void {
  const expectation = normalizeEventsExpectation(expected);
  if (
    expectation.eventCount !== undefined &&
    events.length !== expectation.eventCount
  ) {
    throw new ContractAssertionError(
      scenarioOf(options),
      "eventCount",
      `expected ${expectation.eventCount} events but received ${events.length}`,
      {
        expected: expectation.eventCount,
        actual: events.length,
      },
    );
  }
  if (expectation.eventTypes !== undefined) {
    assertMatch(
      events.map((event) => event.type),
      expectation.eventTypes,
      "eventTypes",
      options,
    );
  }
  if (expectation.events !== undefined) {
    if (events.length !== expectation.events.length) {
      throw new ContractAssertionError(
        scenarioOf(options),
        "events",
        `expected ${expectation.events.length} events but received ${events.length}`,
        {
          expected: expectation.events.map((event) => event.type),
          actual: events.map((event) => event.type),
        },
      );
    }
    for (const [index, expectedEvent] of expectation.events.entries()) {
      assertMatch(events[index], expectedEvent, `events[${index}]`, options);
    }
  }
}

export function assertProviderUsage(
  actual: Usage | undefined,
  expected: ContractUsageExpectation,
  options: ContractAssertionOptions = {},
): void {
  if (actual === undefined) {
    throw new ContractAssertionError(
      scenarioOf(options),
      "usage",
      "expected a usage event but no usage was emitted",
      { expected, actual: undefined },
    );
  }
  const usageFields = [
    "inputTokens",
    "outputTokens",
    "totalTokens",
    "cacheReadInputTokens",
    "cacheWriteInputTokens",
    "reasoningTokens",
    "source",
  ] as const;
  const expectedRecord = expected as Readonly<Record<string, unknown>>;
  for (const field of usageFields) {
    if (!Object.hasOwn(expectedRecord, field)) {
      continue;
    }
    const expectedValue = expectedRecord[field];
    if (expectedValue === undefined) {
      continue;
    }
    assertMatch(actual[field], expectedValue, `usage.${field}`, options);
  }
  if (expected.exact === true) {
    const expectedKeys = usageFields.filter(
      (field) => expectedRecord[field] !== undefined,
    );
    const actualKeys = usageFields.filter(
      (field) => actual[field] !== undefined,
    );
    if (
      expectedKeys.length !== actualKeys.length ||
      expectedKeys.some((field) => !actualKeys.includes(field))
    ) {
      throw new ContractAssertionError(
        scenarioOf(options),
        "usage",
        "usage fields do not match the expected exact key set",
        {
          expected: expectedKeys,
          actual: actualKeys,
        },
      );
    }
  }
}

export function assertProviderError(
  actualError: unknown,
  expected: ContractErrorExpectation | null,
  options: ContractAssertionOptions = {},
): void {
  if (expected === null) {
    if (actualError !== undefined) {
      throw new ContractAssertionError(
        scenarioOf(options),
        "error",
        "expected no error but the provider threw",
        { expected: null, actual: actualError },
      );
    }
    return;
  }
  if (actualError === undefined) {
    throw new ContractAssertionError(
      scenarioOf(options),
      "error",
      "expected an error but the provider completed without throwing",
      { expected, actual: undefined },
    );
  }
  assertErrorMatches(actualError, expected, options);
}

export function assertCapturedRequests(
  actual: readonly MockCapturedRequest[] | undefined,
  expected: readonly ContractHttpRequestExpectation[],
  options: ContractAssertionOptions = {},
): void {
  const baseField = "requests.http";
  if (actual === undefined) {
    throw new ContractAssertionError(
      scenarioOf(options),
      baseField,
      "no mock server was provided to capture HTTP requests",
      { expected, actual: undefined },
    );
  }
  if (actual.length !== expected.length) {
    throw new ContractAssertionError(
      scenarioOf(options),
      baseField,
      `expected ${expected.length} captured HTTP request(s) but received ${actual.length}`,
      {
        expected: expected.map((request) => ({
          method: request.method,
          path: request.path ?? request.url,
        })),
        actual: actual.map((request) => ({
          method: request.method,
          url: request.url,
        })),
      },
    );
  }
  for (const [index, expectation] of expected.entries()) {
    const request = actual[index];
    if (request === undefined) {
      continue;
    }
    assertHttpRequest(request, expectation, `${baseField}[${index}]`, options);
  }
}

export function assertProviderRequests(
  actual: readonly ProviderRequest[] | undefined,
  expected: readonly ContractProviderRequestExpectation[],
  options: ContractAssertionOptions = {},
): void {
  const baseField = "requests.provider";
  if (actual === undefined) {
    throw new ContractAssertionError(
      scenarioOf(options),
      baseField,
      "provider does not expose a `.requests` capture array",
      { expected, actual: undefined },
    );
  }
  if (actual.length !== expected.length) {
    throw new ContractAssertionError(
      scenarioOf(options),
      baseField,
      `expected ${expected.length} provider request(s) but received ${actual.length}`,
      {
        expected: expected.map((request) => request.model),
        actual: actual.map((request) => request.model),
      },
    );
  }
  for (const [index, expectation] of expected.entries()) {
    const request = actual[index];
    if (request === undefined) {
      continue;
    }
    const { check, ...fields } = expectation;
    assertMatch(request, fields, `${baseField}[${index}]`, options);
    invokeCustomCheck(
      check,
      request,
      `${baseField}[${index}].check`,
      "provider request check",
      options,
    );
  }
}

/**
 * Runs all stream-result assertions from a contract expectation. Request
 * capture assertions (`requests.http`/`requests.provider`) are handled by the
 * scenario runner and are ignored here.
 */
export function assertProviderResult(
  result: CollectedProviderResult,
  expected: ContractExpectations,
  options: ContractAssertionOptions = {},
): void {
  if (
    expected.eventCount !== undefined ||
    expected.eventTypes !== undefined ||
    expected.events !== undefined
  ) {
    assertProviderEvents(
      result.events,
      {
        ...(expected.eventCount !== undefined
          ? { eventCount: expected.eventCount }
          : {}),
        ...(expected.eventTypes !== undefined
          ? { eventTypes: expected.eventTypes }
          : {}),
        ...(expected.events !== undefined ? { events: expected.events } : {}),
      },
      options,
    );
  }
  if (expected.text !== undefined) {
    assertMatch(result.text, expected.text, "text", options);
  }
  if (expected.reasoning !== undefined) {
    assertMatch(result.reasoning, expected.reasoning, "reasoning", options);
  }
  if (expected.reasoningSummary !== undefined) {
    assertMatch(
      result.reasoningSummary,
      expected.reasoningSummary,
      "reasoningSummary",
      options,
    );
  }
  if (expected.citations !== undefined) {
    assertMatch(result.citations, expected.citations, "citations", options);
  }
  if (expected.toolCalls !== undefined) {
    assertToolCalls(result.toolCalls, expected.toolCalls, options);
  }
  if (expected.usage !== undefined) {
    assertProviderUsage(result.usage, expected.usage, options);
  }
  if (expected.finishReason !== undefined) {
    assertMatch(
      result.finishReason,
      expected.finishReason,
      "finishReason",
      options,
    );
  }
  if (expected.rawFinishReason !== undefined) {
    assertMatch(
      result.rawFinishReason,
      expected.rawFinishReason,
      "rawFinishReason",
      options,
    );
  }
  if (expected.providerMetadata !== undefined) {
    assertMatch(
      result.providerMetadata,
      expected.providerMetadata,
      "providerMetadata",
      options,
    );
  }
  if (expected.error !== undefined) {
    if (expected.error === null) {
      if (result.failed) {
        throw new ContractAssertionError(
          scenarioOf(options),
          "error",
          "expected no error but the provider threw",
          { expected: null, actual: result.error },
        );
      }
    } else if (!result.failed) {
      throw new ContractAssertionError(
        scenarioOf(options),
        "error",
        "expected an error but the provider completed without throwing",
        { expected: expected.error, actual: undefined },
      );
    } else if (result.error === undefined) {
      throw new ContractAssertionError(
        scenarioOf(options),
        "error",
        "expected an error but the provider threw an undefined value",
        { expected: expected.error, actual: undefined },
      );
    } else {
      assertProviderError(result.error, expected.error, options);
    }
  }
}

function assertToolCalls(
  actual: readonly CollectedProviderResult["toolCalls"][number][],
  expected: readonly ContractToolCallExpectation[],
  options: ContractAssertionOptions,
): void {
  if (actual.length !== expected.length) {
    throw new ContractAssertionError(
      scenarioOf(options),
      "toolCalls",
      `expected ${expected.length} tool call(s) but received ${actual.length}`,
      {
        expected: expected.map((call) => ({
          id: call.id,
          name: call.name,
        })),
        actual: actual.map((call) => ({
          index: call.index,
          id: call.id,
          name: call.name,
        })),
      },
    );
  }
  for (const [index, expectation] of expected.entries()) {
    const call = actual[index];
    if (call === undefined) {
      continue;
    }
    const base = `toolCalls[${index}]`;
    if (expectation.index !== undefined) {
      assertMatch(call.index, expectation.index, `${base}.index`, options);
    }
    if (expectation.id !== undefined) {
      assertMatch(call.id, expectation.id, `${base}.id`, options);
    }
    if (expectation.name !== undefined) {
      assertMatch(call.name, expectation.name, `${base}.name`, options);
    }
    if (expectation.arguments !== undefined) {
      if (typeof expectation.arguments === "string") {
        assertMatch(
          call.arguments,
          expectation.arguments,
          `${base}.arguments`,
          options,
        );
      } else {
        let parsed: unknown;
        try {
          parsed = JSON.parse(call.arguments);
        } catch {
          throw new ContractAssertionError(
            scenarioOf(options),
            `${base}.arguments`,
            "expected parsed JSON arguments but captured arguments are not valid JSON",
            { expected: expectation.arguments, actual: call.arguments },
          );
        }
        assertMatch(
          parsed,
          expectation.arguments,
          `${base}.arguments`,
          options,
        );
      }
    }
  }
}

function assertHttpRequest(
  request: MockCapturedRequest,
  expectation: ContractHttpRequestExpectation,
  field: string,
  options: ContractAssertionOptions,
): void {
  if (
    expectation.method !== undefined &&
    request.method.toUpperCase() !== expectation.method.toUpperCase()
  ) {
    throw new ContractAssertionError(
      scenarioOf(options),
      `${field}.method`,
      "HTTP method differs",
      { expected: expectation.method, actual: request.method },
    );
  }
  if (expectation.url !== undefined) {
    assertMatch(request.url, expectation.url, `${field}.url`, options);
  }
  if (expectation.path !== undefined) {
    assertMatch(request.path, expectation.path, `${field}.path`, options);
  }
  if (expectation.query !== undefined) {
    assertMatch(request.query, expectation.query, `${field}.query`, options);
  }
  for (const [name, expectedValue] of Object.entries(
    expectation.headers ?? {},
  )) {
    const actualValue = request.header(name);
    const headerField = appendPath(`${field}.headers`, name.toLowerCase());
    if (expectedValue instanceof RegExp) {
      if (actualValue === undefined) {
        throw new ContractAssertionError(
          scenarioOf(options),
          headerField,
          "expected header was not captured",
          { expected: expectedValue, actual: undefined },
        );
      }
      expectedValue.lastIndex = 0;
      if (!expectedValue.test(actualValue)) {
        throw new ContractAssertionError(
          scenarioOf(options),
          headerField,
          `header does not match ${String(expectedValue)}`,
          { expected: expectedValue, actual: actualValue },
        );
      }
    } else if (actualValue !== expectedValue) {
      throw new ContractAssertionError(
        scenarioOf(options),
        headerField,
        "header value differs",
        { expected: expectedValue, actual: actualValue },
      );
    }
  }
  if (expectation.body !== undefined) {
    assertMatch(request.body, expectation.body, `${field}.body`, options);
  }
  if (
    expectation.bodyContains !== undefined &&
    !request.body.includes(expectation.bodyContains)
  ) {
    throw new ContractAssertionError(
      scenarioOf(options),
      `${field}.body`,
      `expected body to contain ${formatValue(expectation.bodyContains)}`,
      { expected: expectation.bodyContains, actual: request.body },
    );
  }
  if (expectation.json !== undefined) {
    if (request.body.trim() === "") {
      throw new ContractAssertionError(
        scenarioOf(options),
        `${field}.json`,
        "expected a JSON body but the captured body was empty",
        { expected: expectation.json, actual: request.body },
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(request.body);
    } catch {
      throw new ContractAssertionError(
        scenarioOf(options),
        `${field}.json`,
        "expected a JSON body but the captured body is not valid JSON",
        { expected: expectation.json, actual: request.body },
      );
    }
    assertMatch(parsed, expectation.json, `${field}.json`, options);
  }
  invokeCustomCheck(
    expectation.check,
    request,
    `${field}.check`,
    "request check",
    options,
  );
}

function assertErrorMatches(
  actualError: unknown,
  expected: ContractErrorExpectation,
  options: ContractAssertionOptions,
): void {
  const requireProviderError = expected.providerError ?? true;
  if (requireProviderError && !(actualError instanceof ProviderError)) {
    throw new ContractAssertionError(
      scenarioOf(options),
      "error",
      `expected a ProviderError but received ${errorName(actualError)}`,
      { expected: "ProviderError", actual: actualError },
    );
  }
  if (expected.name !== undefined) {
    const actualName = errorName(actualError);
    if (actualName !== expected.name) {
      throw new ContractAssertionError(
        scenarioOf(options),
        "error.name",
        "error name differs",
        { expected: expected.name, actual: actualName },
      );
    }
  }
  const record: Readonly<Record<string, unknown>> = isRecord(actualError)
    ? actualError
    : {};
  const scalarFields = [
    "category",
    "retryable",
    "status",
    "retryAfterMs",
    "provider",
    "connection",
    "model",
    "requestId",
    "attempt",
  ] as const;
  for (const field of scalarFields) {
    if (!Object.hasOwn(expected, field)) {
      continue;
    }
    const expectedValue = expected[field];
    if (expectedValue === undefined) {
      continue;
    }
    assertMatch(record[field], expectedValue, `error.${field}`, options);
  }
  const actualMessage = errorMessageOf(actualError);
  if (expected.message !== undefined) {
    if (expected.message instanceof RegExp) {
      if (actualMessage === undefined) {
        throw new ContractAssertionError(
          scenarioOf(options),
          "error.message",
          `expected a message matching ${String(expected.message)} but no message was present`,
          { expected: expected.message, actual: undefined },
        );
      }
      expected.message.lastIndex = 0;
      if (!expected.message.test(actualMessage)) {
        throw new ContractAssertionError(
          scenarioOf(options),
          "error.message",
          `message does not match ${String(expected.message)}`,
          { expected: expected.message, actual: actualMessage },
        );
      }
    } else {
      assertMatch(actualMessage, expected.message, "error.message", options);
    }
  }
  if (expected.messageIncludes !== undefined) {
    if (
      actualMessage === undefined ||
      !actualMessage.includes(expected.messageIncludes)
    ) {
      throw new ContractAssertionError(
        scenarioOf(options),
        "error.message",
        `expected message to include ${formatValue(expected.messageIncludes)}`,
        { expected: expected.messageIncludes, actual: actualMessage },
      );
    }
  }
  if (expected.detail !== undefined) {
    assertMatch(record.detail, expected.detail, "error.detail", options);
  }
  if (expected.detailIncludes !== undefined) {
    const actualDetail = record.detail;
    if (
      typeof actualDetail !== "string" ||
      !actualDetail.includes(expected.detailIncludes)
    ) {
      throw new ContractAssertionError(
        scenarioOf(options),
        "error.detail",
        `expected detail to include ${formatValue(expected.detailIncludes)}`,
        { expected: expected.detailIncludes, actual: actualDetail },
      );
    }
  }
  invokeCustomCheck(
    expected.check,
    actualError,
    "error.check",
    "error check",
    options,
  );
}

function normalizeEventsExpectation(
  expected: ProviderEventsExpectationInput,
): ProviderEventsExpectation {
  if (!Array.isArray(expected)) {
    return expected as ProviderEventsExpectation;
  }
  const items: readonly unknown[] = expected;
  if (items.every((item) => typeof item === "string")) {
    return { eventTypes: items as readonly ProviderEventType[] };
  }
  return { events: items as readonly ContractEventExpectation[] };
}

function assertMatch(
  actual: unknown,
  expected: unknown,
  field: string,
  options: ContractAssertionOptions,
): void {
  const mismatch = matchValue(actual, expected, field);
  if (mismatch !== undefined) {
    throw new ContractAssertionError(
      scenarioOf(options),
      mismatch.path || field,
      mismatch.message,
      { expected: mismatch.expected, actual: mismatch.actual },
    );
  }
}

interface MatchMismatch {
  path: string;
  message: string;
  expected: unknown;
  actual: unknown;
}

function matchValue(
  actual: unknown,
  expected: unknown,
  path: string,
): MatchMismatch | undefined {
  if (expected instanceof RegExp) {
    if (typeof actual !== "string") {
      return {
        path,
        message: `expected a string matching ${String(expected)}`,
        expected,
        actual,
      };
    }
    expected.lastIndex = 0;
    if (!expected.test(actual)) {
      return {
        path,
        message: `expected a string matching ${String(expected)}`,
        expected,
        actual,
      };
    }
    return undefined;
  }

  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) {
      return {
        path,
        message: "expected an array",
        expected,
        actual,
      };
    }
    const expectedItems: readonly unknown[] = expected;
    const actualItems: readonly unknown[] = actual;
    if (actualItems.length !== expectedItems.length) {
      return {
        path,
        message: `expected array of length ${expectedItems.length} but received ${actualItems.length}`,
        expected: expectedItems,
        actual: actualItems,
      };
    }
    for (let index = 0; index < expectedItems.length; index += 1) {
      const mismatch = matchValue(
        actualItems[index],
        expectedItems[index],
        `${path}[${index}]`,
      );
      if (mismatch !== undefined) {
        return mismatch;
      }
    }
    return undefined;
  }

  if (isRecord(expected)) {
    if (!isRecord(actual)) {
      return {
        path,
        message: "expected an object",
        expected,
        actual,
      };
    }
    for (const [key, expectedValue] of Object.entries(expected)) {
      const childPath = appendPath(path, key);
      const actualValue = actual[key];
      if (expectedValue === undefined) {
        if (actualValue !== undefined) {
          return {
            path: childPath,
            message: "expected value to be undefined",
            expected: expectedValue,
            actual: actualValue,
          };
        }
        continue;
      }
      if (!Object.hasOwn(actual, key)) {
        return {
          path: childPath,
          message: `missing expected property "${key}"`,
          expected: expectedValue,
          actual: undefined,
        };
      }
      const mismatch = matchValue(actualValue, expectedValue, childPath);
      if (mismatch !== undefined) {
        return mismatch;
      }
    }
    return undefined;
  }

  if (!Object.is(actual, expected)) {
    return {
      path,
      message: "values differ",
      expected,
      actual,
    };
  }
  return undefined;
}

function invokeCustomCheck<T>(
  check: ((value: T) => boolean | undefined) | undefined,
  value: T,
  field: string,
  label: string,
  options: ContractAssertionOptions,
): void {
  if (check === undefined) {
    return;
  }
  let outcome: boolean | undefined;
  try {
    outcome = check(value);
  } catch (error) {
    throw new ContractAssertionError(
      scenarioOf(options),
      field,
      `${label} threw: ${errorText(error)}`,
      { actual: value, cause: error },
    );
  }
  if (outcome === false) {
    throw new ContractAssertionError(
      scenarioOf(options),
      field,
      `${label} returned false`,
      { actual: value },
    );
  }
}

function appendPath(base: string, key: string): string {
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) {
    return base === "" ? key : `${base}.${key}`;
  }
  return `${base}[${JSON.stringify(key)}]`;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorName(error: unknown): string {
  if (error instanceof Error) {
    return error.name;
  }
  if (isRecord(error) && typeof error.name === "string") {
    return error.name;
  }
  return typeof error;
}

function errorMessageOf(error: unknown): string | undefined {
  if (error instanceof Error) {
    return error.message;
  }
  if (isRecord(error) && typeof error.message === "string") {
    return error.message;
  }
  return typeof error === "string" ? error : undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function scenarioOf(options: ContractAssertionOptions): string {
  return options.scenario ?? "<standalone>";
}

function formatValue(value: unknown): string {
  try {
    return inspect(value, {
      depth: 6,
      breakLength: 100,
      maxArrayLength: 50,
      maxStringLength: 2000,
      compact: 3,
    });
  } catch {
    return String(value);
  }
}
