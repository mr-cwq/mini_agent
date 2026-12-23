import {
  boundRawFinishReason,
  type CapabilityDescriptor,
  type Citation,
  ConfigError,
  isValidProviderBatchId,
  MAX_CITATIONS_PER_MESSAGE,
  MAX_PROVIDER_BATCH_CUSTOM_ID_LENGTH,
  MAX_PROVIDER_BATCH_ITEMS,
  MAX_PROVIDER_BATCH_JSONL_BYTES,
  MAX_PROVIDER_BATCH_LINE_BYTES,
  MAX_PROVIDER_BATCH_LIST_LIMIT,
  MAX_PROVIDER_BATCH_RESULT_BYTES,
  MAX_PROVIDER_ERROR_METADATA_LENGTH,
  MAX_PROVIDER_ERROR_TEXT_LENGTH,
  MAX_REASONING_MESSAGE_BYTES,
  normalizeCitations,
  type ProviderBatchJob,
  type ProviderBatchJobError,
  type ProviderBatchJobRequestCounts,
  type ProviderBatchJobStatus,
  type ProviderBatchListRequest,
  type ProviderBatchListResponse,
  type ProviderBatchRequest,
  type ProviderBatchResult,
  type ProviderBatchResultRef,
  type ProviderBatchResults,
  type ProviderCompletion,
  type ProviderError,
  type ProviderRequest,
  ProviderRequestError,
  type ProviderValidationIssue,
  preflightProviderBatchId,
  preflightProviderBatchListRequest,
  preflightProviderBatchRequest,
  preflightProviderBatchResultRef,
  sanitizeProviderErrorText,
  type ToolCallPart,
  type Usage,
} from "@mini-agent/core";
import {
  requireValidProviderBaseURL,
  requireValidProviderCredential,
  requireValidProviderHeaders,
} from "../adapters/resolution.js";
import {
  hasControlCharacters,
  mergeProviderRequestHeaders,
  PROVIDER_REDIRECT_POLICY,
} from "../adapters/security.js";
import type {
  ProviderAdapterOperationContext,
  ProviderAuthStrategyId,
} from "../adapters/types.js";
import {
  createProtocolError,
  type ProviderTransportErrorMetadata,
} from "../transport/errors.js";
import { ProviderHttpTransport } from "../transport/index.js";
import { ANTHROPIC_CAPABILITIES } from "./capabilities.js";
import {
  ANTHROPIC_ADAPTER_ID,
  ANTHROPIC_RESERVED_HEADERS,
} from "./constants.js";
import { type AnthropicFields, resolveAnthropicConfig } from "./fields.js";
import { mapAnthropicStopReason } from "./finish.js";
import {
  type AnthropicPreflightContext,
  buildAnthropicRequestBody,
  preflightAnthropicRequest,
} from "./request.js";
import { type AnthropicRoutes, createAnthropicRoutes } from "./routes.js";
import { MAX_ANTHROPIC_CONTENT_BLOCKS } from "./stream.js";
import { MAX_ANTHROPIC_REDACTED_THINKING_BYTES } from "./thinking.js";
import {
  type AnthropicUsageSnapshot,
  anthropicUsageToUsage,
  isJsonRecord,
  isNonNegativeSafeInteger,
  type JsonRecord,
  parseAnthropicUsage,
} from "./usage.js";

const UTF8_ENCODER = new TextEncoder();
const ANTHROPIC_BATCH_AUTH_STRATEGIES: readonly ProviderAuthStrategyId[] = [
  "x-api-key",
  "bearer",
];
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const EMPTY_REQUEST_BODY_BYTES = UTF8_ENCODER.encode(
  JSON.stringify({ requests: [] }),
).byteLength;

export interface AnthropicBatchRequestEntry {
  readonly custom_id: string;
  readonly params: Record<string, unknown>;
}

export interface AnthropicBatchRequestBody {
  readonly requests: AnthropicBatchRequestEntry[];
}

export interface AnthropicBatchBuildContext {
  readonly capabilities?: CapabilityDescriptor;
  readonly adapterName?: string;
  readonly apiVersion?: string;
  readonly model: string;
}

function failProtocol(
  message: string,
  metadata: ProviderTransportErrorMetadata,
): ProviderError {
  return createProtocolError(message, metadata);
}

function sanitizeBounded(
  value: string,
  knownSecrets: readonly string[],
  maxLength: number,
): string {
  const sanitized = sanitizeProviderErrorText(value, { knownSecrets });
  if (sanitized.length <= maxLength) {
    return sanitized;
  }
  return `${sanitized.slice(0, maxLength - 1)}…`;
}

function sanitizeNonEmpty(
  value: string,
  knownSecrets: readonly string[],
  maxLength: number,
): string | undefined {
  const sanitized = sanitizeBounded(value, knownSecrets, maxLength);
  return sanitized === "" ? undefined : sanitized;
}

function prefixItemIssues(
  error: ProviderRequestError,
  index: number,
): ProviderValidationIssue[] {
  return error.issues.map((issue) => ({
    ...issue,
    path:
      issue.path === ""
        ? `items.${index}.request`
        : `items.${index}.request.${issue.path}`,
  }));
}

/**
 * Builds the inline Message Batches request body in memory. Each normalized
 * item is mapped through the shared Anthropic request builder with the profile
 * model injected and stream fields omitted.
 *
 * Limit decisions: one serialized `{custom_id, params}` request entry must be
 * at most `MAX_PROVIDER_BATCH_LINE_BYTES` (1 MiB), and the complete serialized
 * `{requests: [...]}` body must be at most `MAX_PROVIDER_BATCH_JSONL_BYTES`
 * (16 MiB). Core batch preflight enforces the 50,000-item cap and custom-id
 * uniqueness before any Anthropic-specific per-item preflight runs.
 */
export function buildAnthropicBatchRequestBody(
  request: ProviderBatchRequest,
  context: AnthropicBatchBuildContext,
): AnthropicBatchRequestBody {
  const capabilities = context.capabilities ?? ANTHROPIC_CAPABILITIES;
  preflightProviderBatchRequest(request, { capabilities });
  const preflightContext: AnthropicPreflightContext = {
    capabilities,
    adapterName: context.adapterName ?? ANTHROPIC_ADAPTER_ID,
    ...(context.apiVersion !== undefined
      ? { apiVersion: context.apiVersion }
      : {}),
  };
  const issues: ProviderValidationIssue[] = [];
  const requests: AnthropicBatchRequestEntry[] = [];
  let totalBytes = EMPTY_REQUEST_BODY_BYTES;
  for (const [index, item] of request.items.entries()) {
    const fullRequest: ProviderRequest = {
      ...item.request,
      model: context.model,
    };
    try {
      preflightAnthropicRequest(fullRequest, preflightContext);
    } catch (error) {
      if (error instanceof ProviderRequestError) {
        issues.push(...prefixItemIssues(error, index));
        continue;
      }
      throw error;
    }
    const params = buildAnthropicRequestBody(fullRequest, preflightContext, {
      includeStreamFields: false,
    });
    const entry: AnthropicBatchRequestEntry = {
      custom_id: item.customId,
      params,
    };
    const entryBytes = UTF8_ENCODER.encode(JSON.stringify(entry)).byteLength;
    if (entryBytes > MAX_PROVIDER_BATCH_LINE_BYTES) {
      issues.push({
        path: `items.${index}`,
        message: `Batch item serialized request exceeds the maximum of ${MAX_PROVIDER_BATCH_LINE_BYTES} bytes.`,
        code: "invalid_request",
      });
      continue;
    }
    totalBytes += entryBytes + (requests.length > 0 ? 1 : 0);
    if (totalBytes > MAX_PROVIDER_BATCH_JSONL_BYTES) {
      issues.push({
        path: "items",
        message: `Batch request body exceeds the maximum of ${MAX_PROVIDER_BATCH_JSONL_BYTES} bytes.`,
        code: "invalid_request",
      });
      break;
    }
    requests.push(entry);
  }
  if (issues.length > 0) {
    throw new ProviderRequestError(issues);
  }
  const body: AnthropicBatchRequestBody = { requests };
  if (
    UTF8_ENCODER.encode(JSON.stringify(body)).byteLength >
    MAX_PROVIDER_BATCH_JSONL_BYTES
  ) {
    throw new ProviderRequestError([
      {
        path: "items",
        message: `Batch request body exceeds the maximum of ${MAX_PROVIDER_BATCH_JSONL_BYTES} bytes.`,
        code: "invalid_request",
      },
    ]);
  }
  return body;
}

interface BatchClient {
  readonly routes: AnthropicRoutes;
  readonly headers: Record<string, string>;
  readonly knownSecrets: readonly string[];
  readonly transport: ProviderHttpTransport;
  readonly model: string;
  readonly connection: string;
}

function createBatchClient(
  context: ProviderAdapterOperationContext<AnthropicFields>,
): BatchClient {
  if (!ANTHROPIC_BATCH_AUTH_STRATEGIES.includes(context.auth.id)) {
    throw new ConfigError(
      `Adapter "${ANTHROPIC_ADAPTER_ID}" supports only ${ANTHROPIC_BATCH_AUTH_STRATEGIES.join(" or ")} auth.`,
    );
  }
  const config = resolveAnthropicConfig(context.fields);
  const credential = requireValidProviderCredential(context.credential);
  const connectionHeaders = requireValidProviderHeaders(context.headers, [
    ...ANTHROPIC_RESERVED_HEADERS,
    ...context.auth.reservedHeaders,
  ]);
  const authHeaders = context.auth.createHeaders(credential);
  const knownSecrets = [
    credential,
    ...Object.values(authHeaders),
    ...Object.values(connectionHeaders),
  ].filter((value) => value.length > 0);
  const headers = mergeProviderRequestHeaders(connectionHeaders, {
    ...authHeaders,
    "anthropic-version": config.apiVersion,
    accept: "application/json",
  });
  const baseURL = requireValidProviderBaseURL(context.baseURL);
  const routes = createAnthropicRoutes(baseURL);
  const transport = new ProviderHttpTransport({
    ...(context.fetchImpl !== undefined
      ? { fetchImpl: context.fetchImpl }
      : {}),
    redirect: PROVIDER_REDIRECT_POLICY,
    provider: ANTHROPIC_ADAPTER_ID,
    connection: context.connectionName,
    knownSecrets,
    ...(context.now !== undefined ? { now: context.now } : {}),
  });
  return {
    routes,
    headers,
    knownSecrets,
    transport,
    model: context.model,
    connection: context.connectionName,
  };
}

function metadataFor(
  client: BatchClient,
  context: ProviderAdapterOperationContext<AnthropicFields>,
  requestId?: string,
): ProviderTransportErrorMetadata {
  return {
    provider: ANTHROPIC_ADAPTER_ID,
    connection: client.connection,
    model: client.model,
    attempt: context.attempt.attempt,
    ...(requestId !== undefined ? { requestId } : {}),
    knownSecrets: client.knownSecrets,
  };
}

function parseBatchId(
  value: unknown,
  metadata: ProviderTransportErrorMetadata,
  label: string,
): string {
  if (!isValidProviderBatchId(value)) {
    throw failProtocol(
      `Provider batch response contained an invalid ${label} id.`,
      metadata,
    );
  }
  return value;
}

function parseRequiredCount(
  rawCounts: JsonRecord,
  key: string,
  metadata: ProviderTransportErrorMetadata,
): number {
  const value = rawCounts[key];
  if (!isNonNegativeSafeInteger(value)) {
    throw failProtocol(
      `Provider batch response contained an invalid request_counts.${key} value.`,
      metadata,
    );
  }
  return value;
}

function sumCounts(
  values: readonly number[],
  metadata: ProviderTransportErrorMetadata,
): number {
  let total = 0;
  for (const value of values) {
    total += value;
    if (!Number.isSafeInteger(total)) {
      throw failProtocol(
        "Provider batch response request_counts total exceeds safe bounds.",
        metadata,
      );
    }
  }
  return total;
}

/**
 * Parses one Anthropic timestamp. ISO-8601 date-time strings are required;
 * undefined/null are omitted. Date.parse failures never leak as NaN.
 */
function parseTimestamp(
  value: unknown,
  wireKey: string,
  metadata: ProviderTransportErrorMetadata,
): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string" || !ISO_TIMESTAMP_PATTERN.test(value)) {
    throw failProtocol(
      `Provider batch response contained an invalid ${wireKey} timestamp.`,
      metadata,
    );
  }
  const parsed = Date.parse(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw failProtocol(
      `Provider batch response contained an invalid ${wireKey} timestamp.`,
      metadata,
    );
  }
  return parsed;
}

function parseBatchJobError(
  raw: unknown,
  metadata: ProviderTransportErrorMetadata,
): ProviderBatchJobError | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!isJsonRecord(raw)) {
    throw failProtocol(
      "Provider batch response contained an invalid error field.",
      metadata,
    );
  }
  let source: JsonRecord = raw;
  if (
    raw.message === undefined &&
    raw.code === undefined &&
    raw.type === undefined &&
    Array.isArray(raw.data) &&
    raw.data.length > 0 &&
    isJsonRecord(raw.data[0])
  ) {
    source = raw.data[0];
  }
  const knownSecrets = metadata.knownSecrets ?? [];
  const rawCode =
    typeof source.code === "string" && source.code !== ""
      ? source.code
      : typeof source.type === "string" && source.type !== ""
        ? source.type
        : undefined;
  const code =
    rawCode === undefined
      ? undefined
      : sanitizeNonEmpty(
          rawCode,
          knownSecrets,
          MAX_PROVIDER_ERROR_METADATA_LENGTH,
        );
  const message =
    typeof source.message === "string" && source.message !== ""
      ? sanitizeNonEmpty(
          source.message,
          knownSecrets,
          MAX_PROVIDER_ERROR_TEXT_LENGTH,
        )
      : undefined;
  if (code === undefined && message === undefined) {
    return undefined;
  }
  return {
    ...(code !== undefined ? { code } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

function mapEndedBatchStatus(input: {
  readonly succeeded: number;
  readonly errored: number;
  readonly canceled: number;
  readonly expired: number;
  readonly cancelInitiatedAt: number | undefined;
  readonly hasError: boolean;
}): ProviderBatchJobStatus {
  if (input.canceled > 0 || input.cancelInitiatedAt !== undefined) {
    return "cancelled";
  }
  if (input.expired > 0 && input.succeeded === 0 && input.errored === 0) {
    return "expired";
  }
  if (input.succeeded === 0 && (input.errored > 0 || input.hasError)) {
    return "failed";
  }
  return "completed";
}

/**
 * Parses one Anthropic Message Batch job into bounded normalized metadata.
 *
 * Terminal mapping for `processing_status: "ended"` uses this precedence:
 * 1. `cancelled` when `canceled > 0` or `cancel_initiated_at` is present.
 * 2. `expired` when `expired > 0` and no request succeeded or errored.
 * 3. `failed` when no request succeeded and either `errored > 0` or a job
 *    error payload is present.
 * 4. `completed` otherwise (mixed succeeded+errored stays completed because
 *    per-item failures are reported in results).
 *
 * Request counts always expose all mapped optional buckets (processing,
 * cancelled, expired), including zeros. `ended_at` maps to `completedAt` when
 * present and also to `failedAt` when the mapped status is `failed`.
 */
export function parseAnthropicBatchJob(
  payload: unknown,
  metadata: ProviderTransportErrorMetadata,
): ProviderBatchJob {
  if (!isJsonRecord(payload)) {
    throw failProtocol(
      "Provider batch response must be a JSON object.",
      metadata,
    );
  }
  const id = parseBatchId(payload.id, metadata, "batch");
  if (payload.type !== undefined && payload.type !== "message_batch") {
    throw failProtocol(
      "Provider batch response contained an invalid type.",
      metadata,
    );
  }
  const processingStatus = payload.processing_status;
  if (
    processingStatus !== "in_progress" &&
    processingStatus !== "canceling" &&
    processingStatus !== "ended"
  ) {
    throw failProtocol(
      "Provider batch response contained an invalid processing_status.",
      metadata,
    );
  }
  const rawCounts = payload.request_counts;
  if (!isJsonRecord(rawCounts)) {
    throw failProtocol(
      "Provider batch response contained invalid request_counts.",
      metadata,
    );
  }
  const processing = parseRequiredCount(rawCounts, "processing", metadata);
  const succeeded = parseRequiredCount(rawCounts, "succeeded", metadata);
  const errored = parseRequiredCount(rawCounts, "errored", metadata);
  const canceled = parseRequiredCount(rawCounts, "canceled", metadata);
  const expired = parseRequiredCount(rawCounts, "expired", metadata);
  const total = sumCounts(
    [processing, succeeded, errored, canceled, expired],
    metadata,
  );
  const requestCounts: ProviderBatchJobRequestCounts = {
    total,
    completed: succeeded,
    failed: errored,
    processing,
    cancelled: canceled,
    expired,
  };

  const createdAt = parseTimestamp(payload.created_at, "created_at", metadata);
  const expiresAt = parseTimestamp(payload.expires_at, "expires_at", metadata);
  const endedAt = parseTimestamp(payload.ended_at, "ended_at", metadata);
  const cancelInitiatedAt = parseTimestamp(
    payload.cancel_initiated_at,
    "cancel_initiated_at",
    metadata,
  );

  const rawError =
    payload.error !== undefined && payload.error !== null
      ? payload.error
      : payload.errors;
  const error = parseBatchJobError(rawError, metadata);

  let status: ProviderBatchJobStatus;
  if (processingStatus === "in_progress") {
    status = "in_progress";
  } else if (processingStatus === "canceling") {
    status = "cancelling";
  } else {
    status = mapEndedBatchStatus({
      succeeded,
      errored,
      canceled,
      expired,
      cancelInitiatedAt,
      hasError: error !== undefined,
    });
  }

  return {
    id,
    status,
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(endedAt !== undefined ? { completedAt: endedAt } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(cancelInitiatedAt !== undefined
      ? { cancellingAt: cancelInitiatedAt }
      : {}),
    ...(status === "failed" && endedAt !== undefined
      ? { failedAt: endedAt }
      : {}),
    requestCounts,
    ...(error !== undefined ? { error } : {}),
  };
}

async function readBatchJobResponse(
  client: BatchClient,
  context: ProviderAdapterOperationContext<AnthropicFields>,
  response: Awaited<ReturnType<ProviderHttpTransport["send"]>>,
): Promise<ProviderBatchJob> {
  const metadata = metadataFor(client, context, response.requestId);
  const payload = await client.transport.readJson<unknown>(
    response,
    context.attempt,
  );
  return parseAnthropicBatchJob(payload, metadata);
}

async function sendBatchJson(
  client: BatchClient,
  context: ProviderAdapterOperationContext<AnthropicFields>,
  options: {
    readonly method: "GET" | "POST";
    readonly url: string;
    readonly body?: unknown;
    readonly headers?: Record<string, string>;
  },
): Promise<Awaited<ReturnType<ProviderHttpTransport["send"]>>> {
  const headers = mergeProviderRequestHeaders(client.headers, {
    ...(options.headers ?? {}),
    ...(options.method === "POST" || options.body !== undefined
      ? { "content-type": "application/json" }
      : {}),
  });
  return client.transport.send(
    {
      url: options.url,
      method: options.method,
      headers,
      ...(options.body !== undefined
        ? { body: JSON.stringify(options.body) }
        : {}),
      model: client.model,
    },
    context.attempt,
  );
}

/** Submits inline Message Batch requests and returns the normalized job. */
export async function submitAnthropicBatch(
  context: ProviderAdapterOperationContext<AnthropicFields>,
  request: ProviderBatchRequest,
): Promise<ProviderBatchJob> {
  const config = resolveAnthropicConfig(context.fields);
  const body = buildAnthropicBatchRequestBody(request, {
    capabilities: ANTHROPIC_CAPABILITIES,
    adapterName: ANTHROPIC_ADAPTER_ID,
    apiVersion: config.apiVersion,
    model: context.model,
  });
  const client = createBatchClient(context);
  const response = await sendBatchJson(client, context, {
    method: "POST",
    url: client.routes.batches(),
    body,
  });
  return readBatchJobResponse(client, context, response);
}

/** Retrieves one Message Batch job by id. */
export async function getAnthropicBatch(
  context: ProviderAdapterOperationContext<AnthropicFields>,
  batchId: string,
): Promise<ProviderBatchJob> {
  const id = preflightProviderBatchId(batchId, {
    path: "batchId",
    label: "batch id",
  });
  const client = createBatchClient(context);
  const response = await sendBatchJson(client, context, {
    method: "GET",
    url: client.routes.batch(id),
  });
  return readBatchJobResponse(client, context, response);
}

/** Lists Message Batch jobs with bounded paging options. */
export async function listAnthropicBatches(
  context: ProviderAdapterOperationContext<AnthropicFields>,
  request: ProviderBatchListRequest = {},
): Promise<ProviderBatchListResponse> {
  preflightProviderBatchListRequest(request);
  const client = createBatchClient(context);
  const response = await sendBatchJson(client, context, {
    method: "GET",
    url: client.routes.batches({
      ...(request.limit !== undefined ? { limit: request.limit } : {}),
      ...(request.after !== undefined ? { afterId: request.after } : {}),
    }),
  });
  const metadata = metadataFor(client, context, response.requestId);
  const payload = await client.transport.readJson<unknown>(
    response,
    context.attempt,
  );
  if (!isJsonRecord(payload) || !Array.isArray(payload.data)) {
    throw failProtocol(
      "Provider batch list response must contain a data array.",
      metadata,
    );
  }
  if (payload.data.length > MAX_PROVIDER_BATCH_LIST_LIMIT) {
    throw failProtocol(
      `Provider batch list response exceeded the maximum of ${MAX_PROVIDER_BATCH_LIST_LIMIT} jobs.`,
      metadata,
    );
  }
  const jobs = payload.data.map((entry) =>
    parseAnthropicBatchJob(entry, metadata),
  );
  const firstId = parseOptionalListId(payload.first_id, metadata, "first_id");
  const lastId = parseOptionalListId(payload.last_id, metadata, "last_id");
  let hasMore: boolean | undefined;
  if (payload.has_more !== undefined && payload.has_more !== null) {
    if (typeof payload.has_more !== "boolean") {
      throw failProtocol(
        "Provider batch list response contained an invalid has_more field.",
        metadata,
      );
    }
    hasMore = payload.has_more;
  }
  return {
    jobs,
    ...(hasMore !== undefined ? { hasMore } : {}),
    ...(firstId !== undefined ? { firstId } : {}),
    ...(lastId !== undefined ? { lastId } : {}),
  };
}

function parseOptionalListId(
  value: unknown,
  metadata: ProviderTransportErrorMetadata,
  label: string,
): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  return parseBatchId(value, metadata, label);
}

/** Cancels one Message Batch job by id. */
export async function cancelAnthropicBatch(
  context: ProviderAdapterOperationContext<AnthropicFields>,
  batchId: string,
): Promise<ProviderBatchJob> {
  const id = preflightProviderBatchId(batchId, {
    path: "batchId",
    label: "batch id",
  });
  const client = createBatchClient(context);
  const response = await sendBatchJson(client, context, {
    method: "POST",
    url: client.routes.cancelBatch(id),
  });
  return readBatchJobResponse(client, context, response);
}

/**
 * Downloads and parses bounded NDJSON batch results from the fixed
 * `/v1/messages/batches/{id}/results` route. Provider-supplied `results_url`
 * values are never used or fetched.
 */
export async function downloadAnthropicBatchResults(
  context: ProviderAdapterOperationContext<AnthropicFields>,
  resultRef: ProviderBatchResultRef,
): Promise<ProviderBatchResults> {
  const ref = preflightProviderBatchResultRef(resultRef, {
    path: "resultRef",
  });
  if (ref.kind !== "batch") {
    throw new ProviderRequestError([
      {
        path: "resultRef.kind",
        message:
          'Anthropic batch result downloads require a "batch" result reference.',
        code: "invalid_request",
      },
    ]);
  }
  const client = createBatchClient(context);
  const response = await sendBatchJson(client, context, {
    method: "GET",
    url: client.routes.batchResults(ref.id),
  });
  const metadata = metadataFor(client, context, response.requestId);
  const text = await client.transport.readText(response, context.attempt, {
    maxBytes: MAX_PROVIDER_BATCH_RESULT_BYTES,
  });
  return parseAnthropicBatchResults(text, metadata);
}

/** Parses bounded Anthropic Message Batch result NDJSON into normalized results. */
export function parseAnthropicBatchResults(
  text: string,
  metadata: ProviderTransportErrorMetadata,
  options: { readonly maxItems?: number } = {},
): ProviderBatchResults {
  if (UTF8_ENCODER.encode(text).byteLength > MAX_PROVIDER_BATCH_RESULT_BYTES) {
    throw failProtocol(
      `Batch result body exceeded the maximum of ${MAX_PROVIDER_BATCH_RESULT_BYTES} bytes.`,
      metadata,
    );
  }
  const maxItems = options.maxItems ?? MAX_PROVIDER_BATCH_ITEMS;
  const rawLines = text.split(/\r?\n/);
  const results: ProviderBatchResult[] = [];
  for (const [lineIndex, rawLine] of rawLines.entries()) {
    if (rawLine.trim() === "") {
      continue;
    }
    if (
      UTF8_ENCODER.encode(rawLine).byteLength > MAX_PROVIDER_BATCH_LINE_BYTES
    ) {
      throw failProtocol(
        `Batch result line exceeded the maximum of ${MAX_PROVIDER_BATCH_LINE_BYTES} bytes.`,
        metadata,
      );
    }
    if (results.length >= maxItems) {
      throw failProtocol(
        `Batch result file exceeded the maximum of ${maxItems} entries.`,
        metadata,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      throw failProtocol(
        `Batch result line ${lineIndex + 1} was not valid JSON.`,
        metadata,
      );
    }
    if (!isJsonRecord(parsed)) {
      throw failProtocol(
        `Batch result line ${lineIndex + 1} must be a JSON object.`,
        metadata,
      );
    }
    results.push(parseBatchResultEntry(parsed, metadata));
  }
  return { results };
}

function parseBatchResultEntry(
  entry: JsonRecord,
  metadata: ProviderTransportErrorMetadata,
): ProviderBatchResult {
  const customId = entry.custom_id;
  if (
    typeof customId !== "string" ||
    customId.length === 0 ||
    customId.length > MAX_PROVIDER_BATCH_CUSTOM_ID_LENGTH ||
    hasControlCharacters(customId)
  ) {
    throw failProtocol(
      "Batch result entry contained an invalid custom_id.",
      metadata,
    );
  }
  const result = entry.result;
  if (!isJsonRecord(result)) {
    throw failProtocol(
      "Batch result entry is missing a result object.",
      metadata,
    );
  }
  const type = result.type;
  if (typeof type !== "string" || type === "") {
    throw failProtocol(
      "Batch result entry contained an invalid result type.",
      metadata,
    );
  }
  switch (type) {
    case "succeeded": {
      const message = result.message;
      if (!isJsonRecord(message)) {
        throw failProtocol(
          "Batch result succeeded entry is missing a message object.",
          metadata,
        );
      }
      return {
        customId,
        status: "succeeded",
        response: parseAnthropicBatchMessage(message, metadata),
      };
    }
    case "errored": {
      const rawError = result.error;
      if (
        rawError !== undefined &&
        rawError !== null &&
        !isJsonRecord(rawError)
      ) {
        throw failProtocol(
          "Batch result errored entry contained a malformed error field.",
          metadata,
        );
      }
      return {
        customId,
        status: "error",
        error: normalizeAnthropicBatchItemError(rawError, metadata),
      };
    }
    case "canceled": {
      return {
        customId,
        status: "error",
        error: {
          code: "canceled",
          message: "Batch request was canceled.",
        },
      };
    }
    case "expired": {
      return {
        customId,
        status: "error",
        error: {
          code: "expired",
          message: "Batch request expired.",
        },
      };
    }
    default: {
      throw failProtocol(
        "Batch result entry contained an unsupported result type.",
        metadata,
      );
    }
  }
}

function normalizeAnthropicBatchItemError(
  raw: unknown,
  metadata: ProviderTransportErrorMetadata,
): ProviderBatchJobError {
  const knownSecrets = metadata.knownSecrets ?? [];
  if (!isJsonRecord(raw)) {
    return {
      code: "batch_item_failed",
      message: "Batch item failed.",
    };
  }
  const rawCode =
    typeof raw.code === "string" && raw.code !== ""
      ? raw.code
      : typeof raw.type === "string" && raw.type !== ""
        ? raw.type
        : undefined;
  const code =
    rawCode === undefined
      ? "batch_item_failed"
      : (sanitizeNonEmpty(
          rawCode,
          knownSecrets,
          MAX_PROVIDER_ERROR_METADATA_LENGTH,
        ) ?? "batch_item_failed");
  const message =
    typeof raw.message === "string" && raw.message !== ""
      ? (sanitizeNonEmpty(
          raw.message,
          knownSecrets,
          MAX_PROVIDER_ERROR_TEXT_LENGTH,
        ) ?? "Batch item failed.")
      : "Batch item failed.";
  return { code, message };
}

function parseAnthropicBatchMessage(
  message: JsonRecord,
  metadata: ProviderTransportErrorMetadata,
): ProviderCompletion {
  if (message.type !== "message") {
    throw failProtocol(
      'Batch result message must have type "message".',
      metadata,
    );
  }
  if (message.role !== "assistant") {
    throw failProtocol(
      'Batch result message must have role "assistant".',
      metadata,
    );
  }
  const content = message.content;
  if (!Array.isArray(content)) {
    throw failProtocol(
      "Batch result message must contain a content array.",
      metadata,
    );
  }
  if (content.length > MAX_ANTHROPIC_CONTENT_BLOCKS) {
    throw failProtocol(
      `Batch result message exceeded the maximum of ${MAX_ANTHROPIC_CONTENT_BLOCKS} content blocks.`,
      metadata,
    );
  }
  let text = "";
  const thinkingParts: string[] = [];
  const citations: Citation[] = [];
  const toolCalls: ToolCallPart[] = [];
  const toolCallIds = new Set<string>();
  for (const [blockIndex, block] of content.entries()) {
    if (!isJsonRecord(block)) {
      throw failProtocol(
        `Batch result message content block ${blockIndex} must be a JSON object.`,
        metadata,
      );
    }
    const blockType = block.type;
    if (typeof blockType !== "string" || blockType === "") {
      throw failProtocol(
        `Batch result message content block ${blockIndex} has an invalid type.`,
        metadata,
      );
    }
    switch (blockType) {
      case "text": {
        if (typeof block.text !== "string") {
          throw failProtocol(
            `Batch result message content block ${blockIndex} has an invalid text field.`,
            metadata,
          );
        }
        text += block.text;
        appendAnthropicCitations(citations, block.citations, metadata);
        break;
      }
      case "tool_use": {
        const id = block.id;
        const name = block.name;
        if (typeof id !== "string" || id.length === 0) {
          throw failProtocol(
            `Batch result message content block ${blockIndex} has an invalid tool_use id.`,
            metadata,
          );
        }
        if (typeof name !== "string" || name.length === 0) {
          throw failProtocol(
            `Batch result message content block ${blockIndex} has an invalid tool_use name.`,
            metadata,
          );
        }
        if (!isJsonRecord(block.input)) {
          throw failProtocol(
            `Batch result message content block ${blockIndex} has an invalid tool_use input.`,
            metadata,
          );
        }
        if (toolCallIds.has(id)) {
          throw failProtocol(
            "Batch result message contained duplicate tool_use ids.",
            metadata,
          );
        }
        toolCallIds.add(id);
        const serializedInput = JSON.stringify(block.input);
        if (typeof serializedInput !== "string") {
          throw failProtocol(
            `Batch result message content block ${blockIndex} has an invalid tool_use input.`,
            metadata,
          );
        }
        toolCalls.push({
          type: "tool_call",
          id,
          name,
          arguments: serializedInput,
        });
        break;
      }
      case "thinking": {
        if (typeof block.thinking !== "string") {
          throw failProtocol(
            `Batch result message content block ${blockIndex} has an invalid thinking field.`,
            metadata,
          );
        }
        if (
          block.signature !== undefined &&
          block.signature !== null &&
          typeof block.signature !== "string"
        ) {
          throw failProtocol(
            `Batch result message content block ${blockIndex} has an invalid thinking signature.`,
            metadata,
          );
        }
        if (block.thinking !== "") {
          thinkingParts.push(block.thinking);
        }
        break;
      }
      case "redacted_thinking": {
        if (
          typeof block.data !== "string" ||
          block.data.length === 0 ||
          UTF8_ENCODER.encode(block.data).byteLength >
            MAX_ANTHROPIC_REDACTED_THINKING_BYTES
        ) {
          throw failProtocol(
            `Batch result message content block ${blockIndex} has an invalid redacted_thinking payload.`,
            metadata,
          );
        }
        break;
      }
      default: {
        throw failProtocol(
          "Batch result message contained an unsupported content block type.",
          metadata,
        );
      }
    }
  }
  const reasoning = thinkingParts.join("");
  if (UTF8_ENCODER.encode(reasoning).byteLength > MAX_REASONING_MESSAGE_BYTES) {
    throw failProtocol(
      `Batch result message reasoning exceeded the maximum of ${MAX_REASONING_MESSAGE_BYTES} bytes.`,
      metadata,
    );
  }
  const rawStopReason = message.stop_reason;
  if (
    rawStopReason !== undefined &&
    rawStopReason !== null &&
    typeof rawStopReason !== "string"
  ) {
    throw failProtocol(
      "Batch result message contained an invalid stop_reason.",
      metadata,
    );
  }
  if (typeof rawStopReason === "string" && rawStopReason.trim() === "") {
    throw failProtocol(
      "Batch result message contained an invalid stop_reason.",
      metadata,
    );
  }
  const finishReason =
    typeof rawStopReason === "string"
      ? mapAnthropicStopReason(rawStopReason)
      : null;
  const boundedRawFinishReason = boundRawFinishReason(rawStopReason);
  let usage: Usage | undefined;
  if (message.usage !== undefined) {
    const fail = (detail: string): ProviderError =>
      failProtocol(detail, metadata);
    const snapshot: AnthropicUsageSnapshot = parseAnthropicUsage(
      message.usage,
      fail,
    );
    usage = anthropicUsageToUsage(snapshot, fail);
  }
  return {
    text,
    ...(reasoning !== "" ? { reasoning } : {}),
    ...(citations.length > 0 ? { citations } : {}),
    toolCalls,
    finishReason,
    ...(boundedRawFinishReason !== undefined
      ? { rawFinishReason: boundedRawFinishReason }
      : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

function appendAnthropicCitations(
  citations: Citation[],
  rawCitations: unknown,
  metadata: ProviderTransportErrorMetadata,
): void {
  if (rawCitations === undefined || rawCitations === null) {
    return;
  }
  if (!Array.isArray(rawCitations)) {
    throw failProtocol(
      "Batch result message contained an invalid citations field.",
      metadata,
    );
  }
  for (const rawCitation of rawCitations) {
    if (citations.length >= MAX_CITATIONS_PER_MESSAGE) {
      break;
    }
    const candidate = mapAnthropicCitation(rawCitation);
    if (candidate === undefined) {
      continue;
    }
    const normalized = normalizeCitations([candidate], { limit: 1 });
    const citation = normalized[0];
    if (citation !== undefined) {
      citations.push(citation);
    }
  }
}

function mapAnthropicCitation(
  entry: unknown,
): Record<string, unknown> | undefined {
  if (!isJsonRecord(entry)) {
    return undefined;
  }
  const candidate: Record<string, unknown> = {};
  if (entry.url !== undefined && entry.url !== null) {
    if (typeof entry.url !== "string" || entry.url === "") {
      return undefined;
    }
    candidate.url = entry.url;
  }
  const rawTitle =
    entry.title !== undefined && entry.title !== null
      ? entry.title
      : entry.document_title;
  if (rawTitle !== undefined && rawTitle !== null) {
    if (typeof rawTitle !== "string") {
      return undefined;
    }
    if (rawTitle !== "") {
      candidate.title = rawTitle;
    }
  }
  const rawQuote =
    entry.cited_text !== undefined && entry.cited_text !== null
      ? entry.cited_text
      : entry.quote;
  if (rawQuote !== undefined && rawQuote !== null) {
    if (typeof rawQuote !== "string") {
      return undefined;
    }
    if (rawQuote !== "") {
      candidate.quote = rawQuote;
    }
  }
  return Object.keys(candidate).length > 0 ? candidate : undefined;
}
