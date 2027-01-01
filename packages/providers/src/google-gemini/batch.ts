import {
  boundRawFinishReason,
  type CapabilityDescriptor,
  isValidProviderBatchId,
  isValidProviderBatchListCursor,
  MAX_PROVIDER_BATCH_CUSTOM_ID_LENGTH,
  MAX_PROVIDER_BATCH_ITEMS,
  MAX_PROVIDER_BATCH_JSONL_BYTES,
  MAX_PROVIDER_BATCH_LINE_BYTES,
  MAX_PROVIDER_BATCH_LIST_LIMIT,
  MAX_PROVIDER_BATCH_RESULT_BYTES,
  MAX_PROVIDER_ERROR_METADATA_LENGTH,
  MAX_PROVIDER_ERROR_TEXT_LENGTH,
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
  ProviderError,
  type ProviderRequest,
  ProviderRequestError,
  type ProviderValidationIssue,
  preflightProviderBatchId,
  preflightProviderBatchListRequest,
  preflightProviderBatchRequest,
  preflightProviderBatchResultRef,
  sanitizeProviderErrorText,
  type ToolCallPart,
} from "@mini-agent/core";
import {
  hasControlCharacters,
  mergeProviderRequestHeaders,
} from "../adapters/security.js";
import type { ProviderAdapterOperationContext } from "../adapters/types.js";
import {
  createProtocolError,
  type ProviderTransportErrorMetadata,
} from "../transport/errors.js";
import type { ProviderHttpTransport } from "../transport/index.js";
import { GOOGLE_GEMINI_CAPABILITIES } from "./capabilities.js";
import {
  accumulateGoogleGeminiCitationMetadata,
  createGoogleGeminiCitationState,
  finalizeGoogleGeminiCitations,
  recordGoogleGeminiCitationResponsePart,
} from "./citations.js";
import {
  GOOGLE_GEMINI_ADAPTER_ID,
  MAX_GOOGLE_GEMINI_OUTPUT_TEXT_BYTES,
  MAX_GOOGLE_GEMINI_PARTS_PER_CHUNK,
  MAX_GOOGLE_GEMINI_REASONING_BYTES,
  MAX_GOOGLE_GEMINI_STREAM_PARTS,
} from "./constants.js";
import type { GoogleGeminiFields } from "./fields.js";
import { mapGoogleGeminiFinishReason } from "./finish.js";
import {
  isJsonRecord,
  isNonNegativeSafeInteger,
  type JsonRecord,
  utf8ByteLength,
} from "./json.js";
import { normalizeGoogleGeminiModelId } from "./models.js";
import {
  createGoogleGeminiHttpClient,
  createGoogleGeminiTransportMetadata,
  type GoogleGeminiHttpClient,
} from "./operation-client.js";
import {
  buildGoogleGeminiRequestBody,
  type GoogleGeminiGenerateContentRequest,
  type GoogleGeminiPreflightContext,
  preflightGoogleGeminiRequest,
} from "./request.js";
import { parseGoogleGeminiThoughtSignature } from "./thinking.js";
import {
  parseGoogleGeminiFunctionCallPart,
  synthesizeUniqueGoogleGeminiToolCallId,
} from "./tools.js";
import {
  googleGeminiUsageToUsage,
  hasGoogleGeminiUsage,
  parseGoogleGeminiUsage,
} from "./usage.js";

const UTF8_ENCODER = new TextEncoder();
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const RPC_STATUS_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const DECIMAL_INTEGER_PATTERN = /^(?:0|[1-9][0-9]*)$/;

const GOOGLE_GEMINI_BATCH_STATES: Readonly<
  Record<string, ProviderBatchJobStatus>
> = Object.freeze({
  PENDING: "validating",
  RUNNING: "in_progress",
  SUCCEEDED: "completed",
  PARTIALLY_SUCCEEDED: "completed",
  FAILED: "failed",
  CANCELLED: "cancelled",
  EXPIRED: "expired",
});

export interface GoogleGeminiBatchRequestMetadata {
  readonly custom_id: string;
}

export interface GoogleGeminiInlineBatchRequest {
  readonly model: string;
  readonly request: GoogleGeminiGenerateContentRequest;
  readonly metadata: GoogleGeminiBatchRequestMetadata;
}

export interface GoogleGeminiInlineBatchRequests {
  readonly requests: readonly GoogleGeminiInlineBatchRequest[];
}

export interface GoogleGeminiBatchRequestBody {
  readonly batch: {
    readonly inputConfig: {
      readonly requests: GoogleGeminiInlineBatchRequests;
    };
  };
}

export interface GoogleGeminiBatchBuildContext {
  readonly capabilities?: CapabilityDescriptor;
  readonly adapterName?: string;
  readonly connection?: string;
  readonly apiVersion?: string;
  readonly baseURL?: string;
  readonly model: string;
}

const EMPTY_BATCH_BODY_BYTES = utf8ByteLength(
  JSON.stringify({
    batch: { inputConfig: { requests: { requests: [] } } },
  }),
);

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
 * Builds the bounded inline Gemini BatchGenerateContent request body entirely
 * in memory. Every normalized item is mapped through the shared Gemini request
 * mapper with the profile model injected; item-level preflight failures keep
 * their `items.<index>.request.*` paths. The serialized inline body is bounded
 * by the core 16 MiB batch body limit before any network I/O.
 */
export function buildGoogleGeminiBatchRequestBody(
  request: ProviderBatchRequest,
  context: GoogleGeminiBatchBuildContext,
): GoogleGeminiBatchRequestBody {
  const capabilities = context.capabilities ?? GOOGLE_GEMINI_CAPABILITIES;
  const validated = preflightProviderBatchRequest(request, { capabilities });
  const adapterName = context.adapterName ?? GOOGLE_GEMINI_ADAPTER_ID;
  const preflightContext: GoogleGeminiPreflightContext = {
    capabilities,
    adapterName,
    connection: context.connection ?? adapterName,
    ...(context.apiVersion !== undefined
      ? { apiVersion: context.apiVersion }
      : {}),
    ...(context.baseURL !== undefined ? { baseURL: context.baseURL } : {}),
  };
  const issues: ProviderValidationIssue[] = [];
  const requests: GoogleGeminiInlineBatchRequest[] = [];
  const wireModel = `models/${normalizeGoogleGeminiModelId(context.model) ?? context.model}`;
  let totalBytes = EMPTY_BATCH_BODY_BYTES;
  for (const [index, item] of validated.items.entries()) {
    const fullRequest: ProviderRequest = {
      ...item.request,
      model: context.model,
    };
    try {
      preflightGoogleGeminiRequest(fullRequest, preflightContext);
    } catch (error) {
      if (error instanceof ProviderRequestError) {
        issues.push(...prefixItemIssues(error, index));
        continue;
      }
      throw error;
    }
    const entry: GoogleGeminiInlineBatchRequest = {
      model: wireModel,
      request: buildGoogleGeminiRequestBody(fullRequest, preflightContext),
      metadata: { custom_id: item.customId },
    };
    const entryBytes = UTF8_ENCODER.encode(JSON.stringify(entry)).byteLength;
    if (entryBytes > MAX_PROVIDER_BATCH_LINE_BYTES) {
      issues.push({
        path: `items.${index}`,
        message: `Google Gemini batch item serialized request exceeds the maximum of ${MAX_PROVIDER_BATCH_LINE_BYTES} bytes.`,
        code: "invalid_request",
      });
      continue;
    }
    totalBytes += entryBytes + (requests.length > 0 ? 1 : 0);
    if (totalBytes > MAX_PROVIDER_BATCH_JSONL_BYTES) {
      issues.push({
        path: "items",
        message: `Google Gemini batch request body exceeds the maximum of ${MAX_PROVIDER_BATCH_JSONL_BYTES} bytes.`,
        code: "invalid_request",
      });
      break;
    }
    requests.push(entry);
  }
  if (issues.length > 0) {
    throw new ProviderRequestError(issues);
  }
  const body: GoogleGeminiBatchRequestBody = {
    batch: { inputConfig: { requests: { requests } } },
  };
  if (
    UTF8_ENCODER.encode(JSON.stringify(body)).byteLength >
    MAX_PROVIDER_BATCH_JSONL_BYTES
  ) {
    throw new ProviderRequestError([
      {
        path: "items",
        message: `Google Gemini batch request body exceeds the maximum of ${MAX_PROVIDER_BATCH_JSONL_BYTES} bytes.`,
        code: "invalid_request",
      },
    ]);
  }
  return body;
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

function parseGoogleGeminiBatchResourceId(
  value: unknown,
  metadata: ProviderTransportErrorMetadata,
  label: string,
): string {
  if (typeof value !== "string" || value.length === 0) {
    throw failProtocol(
      `Google Gemini batch response contained an invalid ${label} resource name.`,
      metadata,
    );
  }
  const segments = value.split("/");
  let candidate: string | undefined;
  if (segments.length === 1) {
    candidate = segments[0];
  } else if (
    segments.length === 2 &&
    (segments[0] === "batches" || segments[0] === "operations")
  ) {
    candidate = segments[1];
  } else if (
    segments.length === 4 &&
    segments[0] === "models" &&
    (segments[2] === "operations" || segments[2] === "batches") &&
    normalizeGoogleGeminiModelId(segments[1]) !== undefined
  ) {
    candidate = segments[3];
  }
  if (candidate === undefined || !isValidProviderBatchId(candidate)) {
    throw failProtocol(
      `Google Gemini batch response contained an invalid ${label} resource name.`,
      metadata,
    );
  }
  return candidate;
}

function parseGoogleGeminiFileResourceId(
  value: unknown,
  metadata: ProviderTransportErrorMetadata,
  label: string,
): string {
  if (typeof value !== "string" || value.length === 0) {
    throw failProtocol(
      `Google Gemini batch response contained an invalid ${label} resource name.`,
      metadata,
    );
  }
  const segments = value.split("/");
  let candidate: string | undefined;
  if (segments.length === 1) {
    candidate = segments[0];
  } else if (segments.length === 2 && segments[0] === "files") {
    candidate = segments[1];
  }
  if (candidate === undefined || !isValidProviderBatchId(candidate)) {
    throw failProtocol(
      `Google Gemini batch response contained an invalid ${label} resource name.`,
      metadata,
    );
  }
  return candidate;
}

function parseGoogleGeminiBatchState(
  value: unknown,
  metadata: ProviderTransportErrorMetadata,
): ProviderBatchJobStatus {
  if (typeof value !== "string" || value.length === 0) {
    throw failProtocol(
      "Google Gemini batch response contained an invalid state.",
      metadata,
    );
  }
  let normalized = value;
  if (normalized.startsWith("BATCH_STATE_")) {
    normalized = normalized.slice("BATCH_STATE_".length);
  } else if (normalized.startsWith("JOB_STATE_")) {
    normalized = normalized.slice("JOB_STATE_".length);
  }
  if (!Object.hasOwn(GOOGLE_GEMINI_BATCH_STATES, normalized)) {
    throw failProtocol(
      "Google Gemini batch response contained an invalid state.",
      metadata,
    );
  }
  const status = GOOGLE_GEMINI_BATCH_STATES[normalized];
  if (status === undefined) {
    throw failProtocol(
      "Google Gemini batch response contained an invalid state.",
      metadata,
    );
  }
  return status;
}

function parseGoogleGeminiBatchCount(
  value: unknown,
  wireKey: string,
  metadata: ProviderTransportErrorMetadata,
): number {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    !DECIMAL_INTEGER_PATTERN.test(value)
  ) {
    throw failProtocol(
      `Google Gemini batch response contained an invalid batchStats.${wireKey} value.`,
      metadata,
    );
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw failProtocol(
      `Google Gemini batch response contained an invalid batchStats.${wireKey} value.`,
      metadata,
    );
  }
  return parsed;
}

function parseGoogleGeminiBatchStats(
  raw: unknown,
  metadata: ProviderTransportErrorMetadata,
): ProviderBatchJobRequestCounts {
  if (!isJsonRecord(raw)) {
    throw failProtocol(
      "Google Gemini batch response contained an invalid batchStats field.",
      metadata,
    );
  }
  const total = parseGoogleGeminiBatchCount(
    raw.requestCount,
    "requestCount",
    metadata,
  );
  const completed = parseGoogleGeminiBatchCount(
    raw.successfulRequestCount,
    "successfulRequestCount",
    metadata,
  );
  const failed = parseGoogleGeminiBatchCount(
    raw.failedRequestCount,
    "failedRequestCount",
    metadata,
  );
  let processing: number | undefined;
  if (
    Object.hasOwn(raw, "pendingRequestCount") &&
    raw.pendingRequestCount !== undefined
  ) {
    processing = parseGoogleGeminiBatchCount(
      raw.pendingRequestCount,
      "pendingRequestCount",
      metadata,
    );
  }
  return {
    total,
    completed,
    failed,
    ...(processing !== undefined ? { processing } : {}),
  };
}

function parseGoogleGeminiBatchTimestamp(
  value: unknown,
  wireKey: string,
  metadata: ProviderTransportErrorMetadata,
): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string" || !ISO_TIMESTAMP_PATTERN.test(value)) {
    throw failProtocol(
      `Google Gemini batch response contained an invalid ${wireKey} timestamp.`,
      metadata,
    );
  }
  const parsed = Date.parse(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw failProtocol(
      `Google Gemini batch response contained an invalid ${wireKey} timestamp.`,
      metadata,
    );
  }
  return parsed;
}

function readFirstTimestamp(
  records: readonly (JsonRecord | undefined)[],
  keys: readonly string[],
  metadata: ProviderTransportErrorMetadata,
): number | undefined {
  let result: number | undefined;
  for (const record of records) {
    if (record === undefined) {
      continue;
    }
    for (const key of keys) {
      if (!Object.hasOwn(record, key)) {
        continue;
      }
      const parsed = parseGoogleGeminiBatchTimestamp(
        record[key],
        key,
        metadata,
      );
      if (result === undefined && parsed !== undefined) {
        result = parsed;
      }
    }
  }
  return result;
}

function validateGoogleGeminiBatchUpdateTimestamps(
  records: readonly (JsonRecord | undefined)[],
  metadata: ProviderTransportErrorMetadata,
): void {
  for (const record of records) {
    if (record === undefined) {
      continue;
    }
    if (Object.hasOwn(record, "updateTime")) {
      parseGoogleGeminiBatchTimestamp(
        record.updateTime,
        "updateTime",
        metadata,
      );
    }
  }
}

interface ParsedGoogleGeminiRpcError {
  readonly code?: string;
  readonly message?: string;
}

interface ParsedGoogleGeminiRpcErrorFields {
  readonly numericCode?: number;
  readonly status?: string;
  readonly message?: string;
}

function parseGoogleGeminiRpcErrorFields(
  raw: unknown,
  metadata: ProviderTransportErrorMetadata,
): ParsedGoogleGeminiRpcErrorFields {
  if (!isJsonRecord(raw)) {
    throw failProtocol(
      "Google Gemini batch response contained an invalid error field.",
      metadata,
    );
  }
  let numericCode: number | undefined;
  if (Object.hasOwn(raw, "code") && raw.code !== undefined) {
    if (!isNonNegativeSafeInteger(raw.code)) {
      throw failProtocol(
        "Google Gemini batch response contained an invalid error code.",
        metadata,
      );
    }
    numericCode = raw.code;
  }
  let status: string | undefined;
  if (Object.hasOwn(raw, "status") && raw.status !== undefined) {
    if (
      typeof raw.status !== "string" ||
      !RPC_STATUS_PATTERN.test(raw.status)
    ) {
      throw failProtocol(
        "Google Gemini batch response contained an invalid error status.",
        metadata,
      );
    }
    status = raw.status;
  }
  let message: string | undefined;
  if (Object.hasOwn(raw, "message") && raw.message !== undefined) {
    if (typeof raw.message !== "string") {
      throw failProtocol(
        "Google Gemini batch response contained an invalid error message.",
        metadata,
      );
    }
    message = raw.message;
  }
  if (Object.hasOwn(raw, "details") && raw.details !== undefined) {
    if (!Array.isArray(raw.details)) {
      throw failProtocol(
        "Google Gemini batch response contained invalid error details.",
        metadata,
      );
    }
  }
  return {
    ...(numericCode !== undefined ? { numericCode } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

function parseGoogleGeminiRpcError(
  raw: unknown,
  metadata: ProviderTransportErrorMetadata,
): ParsedGoogleGeminiRpcError | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  const fields = parseGoogleGeminiRpcErrorFields(raw, metadata);
  const knownSecrets = metadata.knownSecrets ?? [];
  const rawCode =
    fields.status ??
    (fields.numericCode !== undefined ? String(fields.numericCode) : undefined);
  const code =
    rawCode === undefined
      ? undefined
      : sanitizeNonEmpty(
          rawCode,
          knownSecrets,
          MAX_PROVIDER_ERROR_METADATA_LENGTH,
        );
  const sanitizedMessage =
    fields.message === undefined || fields.message === ""
      ? undefined
      : sanitizeNonEmpty(
          fields.message,
          knownSecrets,
          MAX_PROVIDER_ERROR_TEXT_LENGTH,
        );
  if (code === undefined && sanitizedMessage === undefined) {
    return undefined;
  }
  return {
    ...(code !== undefined ? { code } : {}),
    ...(sanitizedMessage !== undefined ? { message: sanitizedMessage } : {}),
  };
}

interface GoogleGeminiBatchEnvelope {
  readonly batchRecord: JsonRecord;
  readonly operationMetadata?: JsonRecord;
  readonly operationDone?: boolean;
  readonly operationErrorRaw?: unknown;
}

function unwrapGoogleGeminiBatchEnvelope(
  payload: JsonRecord,
  metadata: ProviderTransportErrorMetadata,
  options: { readonly metadataMeansOperation: boolean },
): GoogleGeminiBatchEnvelope {
  let batchRecord: JsonRecord = payload;
  let operationMetadata: JsonRecord | undefined;
  let operationDone: boolean | undefined;
  let operationResponse: unknown;
  let operationErrorRaw: unknown;
  const hasState =
    Object.hasOwn(payload, "state") && payload.state !== undefined;
  if (payload.metadata !== undefined && payload.metadata !== null) {
    if (isJsonRecord(payload.metadata)) {
      operationMetadata = payload.metadata;
    } else if (!hasState) {
      throw failProtocol(
        "Google Gemini batch operation contained an invalid metadata field.",
        metadata,
      );
    }
  }
  let metadataMeansOperation = options.metadataMeansOperation;
  if (operationMetadata !== undefined && !metadataMeansOperation) {
    metadataMeansOperation =
      Object.hasOwn(operationMetadata, "output") ||
      Object.hasOwn(operationMetadata, "state");
  }
  if (
    !hasState &&
    Object.hasOwn(payload, "done") &&
    payload.done !== undefined
  ) {
    if (typeof payload.done !== "boolean") {
      throw failProtocol(
        "Google Gemini batch operation contained an invalid done field.",
        metadata,
      );
    }
    operationDone = payload.done;
  }
  if (!hasState) {
    if (
      Object.hasOwn(payload, "response") &&
      payload.response !== undefined &&
      payload.response !== null
    ) {
      operationResponse = payload.response;
    }
    if (
      Object.hasOwn(payload, "error") &&
      payload.error !== undefined &&
      payload.error !== null
    ) {
      operationErrorRaw = payload.error;
    }
    const looksLikeOperation =
      metadataMeansOperation ||
      operationDone !== undefined ||
      operationResponse !== undefined ||
      operationErrorRaw !== undefined;
    if (looksLikeOperation) {
      if (operationDone === true) {
        if (operationErrorRaw !== undefined) {
          batchRecord = operationMetadata ?? {};
        } else if (operationResponse !== undefined) {
          if (!isJsonRecord(operationResponse)) {
            throw failProtocol(
              "Google Gemini batch operation response must be a JSON object.",
              metadata,
            );
          }
          batchRecord = operationResponse;
        } else {
          throw failProtocol(
            "Google Gemini batch operation completed without a batch response.",
            metadata,
          );
        }
      } else if (operationDone === false) {
        batchRecord = operationMetadata ?? {};
      } else if (operationResponse !== undefined) {
        if (!isJsonRecord(operationResponse)) {
          throw failProtocol(
            "Google Gemini batch operation response must be a JSON object.",
            metadata,
          );
        }
        batchRecord = operationResponse;
      } else {
        batchRecord = operationMetadata ?? {};
      }
    }
  }
  return {
    batchRecord,
    ...(operationMetadata !== undefined ? { operationMetadata } : {}),
    ...(operationDone !== undefined ? { operationDone } : {}),
    ...(operationErrorRaw !== undefined ? { operationErrorRaw } : {}),
  };
}

function resolveGoogleGeminiBatchId(
  payload: JsonRecord,
  batchRecord: JsonRecord,
  operationMetadata: JsonRecord | undefined,
  metadata: ProviderTransportErrorMetadata,
): string {
  const metadataBatchId =
    operationMetadata !== undefined &&
    Object.hasOwn(operationMetadata, "batchName") &&
    operationMetadata.batchName !== undefined
      ? parseGoogleGeminiBatchResourceId(
          operationMetadata.batchName,
          metadata,
          "batch operation",
        )
      : undefined;
  const responseBatchId =
    batchRecord !== payload &&
    Object.hasOwn(batchRecord, "name") &&
    batchRecord.name !== undefined
      ? parseGoogleGeminiBatchResourceId(batchRecord.name, metadata, "batch")
      : undefined;
  const payloadNameId =
    Object.hasOwn(payload, "name") && payload.name !== undefined
      ? parseGoogleGeminiBatchResourceId(payload.name, metadata, "batch")
      : undefined;
  const id = responseBatchId ?? metadataBatchId ?? payloadNameId;
  if (id === undefined) {
    throw failProtocol(
      "Google Gemini batch response is missing a valid batch name.",
      metadata,
    );
  }
  return id;
}

function resolveGoogleGeminiBatchStatus(
  payload: JsonRecord,
  batchRecord: JsonRecord,
  operationMetadata: JsonRecord | undefined,
  operationDone: boolean | undefined,
  operationErrorRaw: unknown,
  metadata: ProviderTransportErrorMetadata,
): ProviderBatchJobStatus {
  if (Object.hasOwn(batchRecord, "state") && batchRecord.state !== undefined) {
    return parseGoogleGeminiBatchState(batchRecord.state, metadata);
  }
  if (
    batchRecord !== payload &&
    operationMetadata !== undefined &&
    Object.hasOwn(operationMetadata, "state") &&
    operationMetadata.state !== undefined
  ) {
    return parseGoogleGeminiBatchState(operationMetadata.state, metadata);
  }
  if (operationErrorRaw !== undefined) {
    return "failed";
  }
  if (operationDone === true) {
    return "completed";
  }
  if (operationDone === false) {
    return "validating";
  }
  throw failProtocol(
    "Google Gemini batch response is missing a state.",
    metadata,
  );
}

function parseGoogleGeminiBatchInputFileId(
  inputConfig: unknown,
  metadata: ProviderTransportErrorMetadata,
): string | undefined {
  if (inputConfig === undefined || inputConfig === null) {
    return undefined;
  }
  if (!isJsonRecord(inputConfig)) {
    throw failProtocol(
      "Google Gemini batch response contained an invalid inputConfig field.",
      metadata,
    );
  }
  if (
    !Object.hasOwn(inputConfig, "fileName") ||
    inputConfig.fileName === undefined
  ) {
    return undefined;
  }
  return parseGoogleGeminiFileResourceId(
    inputConfig.fileName,
    metadata,
    "input file",
  );
}

function parseGoogleGeminiBatchOutputFileId(
  output: unknown,
  metadata: ProviderTransportErrorMetadata,
): string | undefined {
  if (output === undefined || output === null) {
    return undefined;
  }
  if (!isJsonRecord(output)) {
    throw failProtocol(
      "Google Gemini batch response contained an invalid output field.",
      metadata,
    );
  }
  if (
    !Object.hasOwn(output, "responsesFile") ||
    output.responsesFile === undefined
  ) {
    return undefined;
  }
  return parseGoogleGeminiFileResourceId(
    output.responsesFile,
    metadata,
    "output file",
  );
}

/**
 * Parses one Gemini `GenerateContentBatch` resource or Google LRO Operation
 * wrapper into bounded provider-neutral batch metadata. Names are normalized to
 * safe batch ids from `batches/*`, `operations/*`, or model-scoped operation
 * resource names; states, int64 stats strings, RFC3339 timestamps, and Google
 * RPC errors are validated strictly and fail closed as protocol errors.
 */
export function parseGoogleGeminiBatchJob(
  payload: unknown,
  metadata: ProviderTransportErrorMetadata,
): ProviderBatchJob {
  if (!isJsonRecord(payload)) {
    throw failProtocol(
      "Google Gemini batch response must be a JSON object.",
      metadata,
    );
  }

  const { batchRecord, operationMetadata, operationDone, operationErrorRaw } =
    unwrapGoogleGeminiBatchEnvelope(payload, metadata, {
      metadataMeansOperation: true,
    });
  const id = resolveGoogleGeminiBatchId(
    payload,
    batchRecord,
    operationMetadata,
    metadata,
  );
  const status = resolveGoogleGeminiBatchStatus(
    payload,
    batchRecord,
    operationMetadata,
    operationDone,
    operationErrorRaw,
    metadata,
  );

  validateGoogleGeminiBatchUpdateTimestamps(
    [batchRecord, operationMetadata],
    metadata,
  );
  const createdAt = readFirstTimestamp(
    [batchRecord, operationMetadata],
    ["createTime"],
    metadata,
  );
  const completionAt = readFirstTimestamp(
    [batchRecord, operationMetadata],
    ["completionTime", "endTime"],
    metadata,
  );
  const expiresAt = readFirstTimestamp(
    [batchRecord, operationMetadata],
    ["expireTime"],
    metadata,
  );

  const rawStats =
    Object.hasOwn(batchRecord, "batchStats") &&
    batchRecord.batchStats !== undefined &&
    batchRecord.batchStats !== null
      ? batchRecord.batchStats
      : operationMetadata !== undefined &&
          Object.hasOwn(operationMetadata, "batchStats") &&
          operationMetadata.batchStats !== undefined &&
          operationMetadata.batchStats !== null
        ? operationMetadata.batchStats
        : undefined;
  const requestCounts =
    rawStats !== undefined
      ? parseGoogleGeminiBatchStats(rawStats, metadata)
      : undefined;

  const rawError =
    Object.hasOwn(batchRecord, "error") && batchRecord.error !== undefined
      ? batchRecord.error
      : operationErrorRaw;
  const error = parseGoogleGeminiRpcError(rawError, metadata);

  const inputFileId = parseGoogleGeminiBatchInputFileId(
    Object.hasOwn(batchRecord, "inputConfig")
      ? batchRecord.inputConfig
      : operationMetadata?.inputConfig,
    metadata,
  );
  const outputFileId = parseGoogleGeminiBatchOutputFileId(
    Object.hasOwn(batchRecord, "output")
      ? batchRecord.output
      : operationMetadata?.output,
    metadata,
  );

  return {
    id,
    status,
    ...(inputFileId !== undefined ? { inputFileId } : {}),
    ...(outputFileId !== undefined ? { outputFileId } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(completionAt !== undefined ? { completedAt: completionAt } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(status === "failed" && completionAt !== undefined
      ? { failedAt: completionAt }
      : {}),
    ...(requestCounts !== undefined ? { requestCounts } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

function googleGeminiBatchItemErrorFallback(
  status?: string,
  numericCode?: number,
): { readonly code: string; readonly message: string } {
  if (status === "CANCELLED" || numericCode === 1) {
    return { code: "CANCELLED", message: "Batch item was cancelled." };
  }
  if (
    status === "EXPIRED" ||
    status === "DEADLINE_EXCEEDED" ||
    numericCode === 4
  ) {
    return { code: "EXPIRED", message: "Batch item expired." };
  }
  return { code: "batch_item_failed", message: "Batch item failed." };
}

function normalizeGoogleGeminiBatchItemError(
  raw: unknown,
  metadata: ProviderTransportErrorMetadata,
): ProviderBatchJobError {
  const fields = parseGoogleGeminiRpcErrorFields(raw, metadata);
  const knownSecrets = metadata.knownSecrets ?? [];
  const fallback = googleGeminiBatchItemErrorFallback(
    fields.status,
    fields.numericCode,
  );
  const rawCode =
    fields.status ??
    (fields.numericCode !== undefined ? String(fields.numericCode) : undefined);
  const code =
    rawCode === undefined
      ? fallback.code
      : (sanitizeNonEmpty(
          rawCode,
          knownSecrets,
          MAX_PROVIDER_ERROR_METADATA_LENGTH,
        ) ?? fallback.code);
  const message =
    fields.message === undefined || fields.message === ""
      ? fallback.message
      : (sanitizeNonEmpty(
          fields.message,
          knownSecrets,
          MAX_PROVIDER_ERROR_TEXT_LENGTH,
        ) ?? fallback.message);
  return { code, message };
}

interface ParsedGoogleGeminiParts {
  readonly text: string;
  readonly reasoning: string;
  readonly toolCalls: readonly ToolCallPart[];
  readonly citations: ReturnType<typeof finalizeGoogleGeminiCitations>;
  readonly hasToolCalls: boolean;
}

function parseGoogleGeminiResponseParts(
  candidate: JsonRecord,
  response: JsonRecord,
  metadata: ProviderTransportErrorMetadata,
): ParsedGoogleGeminiParts {
  const fail = (message: string) => failProtocol(message, metadata);
  const partFail = (message: string) =>
    fail(
      message.replaceAll("Google Gemini stream", "Google Gemini batch result"),
    );
  const citations = createGoogleGeminiCitationState();
  accumulateGoogleGeminiCitationMetadata(citations, candidate);
  if (
    candidate.groundingMetadata === undefined &&
    candidate.citationMetadata === undefined
  ) {
    accumulateGoogleGeminiCitationMetadata(citations, response);
  }
  const content = candidate.content;
  if (content === undefined) {
    return {
      text: "",
      reasoning: "",
      toolCalls: [],
      citations: finalizeGoogleGeminiCitations(citations),
      hasToolCalls: false,
    };
  }
  if (!isJsonRecord(content)) {
    throw fail(
      "Google Gemini batch result candidate contained invalid content.",
    );
  }
  if (
    Object.hasOwn(content, "role") &&
    content.role !== undefined &&
    content.role !== "model"
  ) {
    throw fail(
      "Google Gemini batch result candidate contained an unsupported content role.",
    );
  }
  if (!Object.hasOwn(content, "parts") || !Array.isArray(content.parts)) {
    throw fail(
      "Google Gemini batch result candidate content is missing a parts array.",
    );
  }
  if (content.parts.length > MAX_GOOGLE_GEMINI_PARTS_PER_CHUNK) {
    throw fail(
      `Google Gemini batch result exceeded the maximum of ${MAX_GOOGLE_GEMINI_PARTS_PER_CHUNK} content parts.`,
    );
  }
  let text = "";
  let outputTextBytes = 0;
  let reasoningBytes = 0;
  const reasoningParts: string[] = [];
  const toolCalls: ToolCallPart[] = [];
  const usedToolIds = new Set<string>();
  let parts = 0;
  for (const rawPart of content.parts) {
    parts += 1;
    if (parts > MAX_GOOGLE_GEMINI_STREAM_PARTS) {
      throw fail(
        `Google Gemini batch result exceeded the maximum of ${MAX_GOOGLE_GEMINI_STREAM_PARTS} content parts.`,
      );
    }
    if (!isJsonRecord(rawPart)) {
      throw fail(
        "Google Gemini batch result contained a malformed content part.",
      );
    }
    if (
      Object.hasOwn(rawPart, "thought") &&
      rawPart.thought !== undefined &&
      typeof rawPart.thought !== "boolean"
    ) {
      throw fail(
        "Google Gemini batch result contained a malformed thought flag.",
      );
    }
    // Validate but never replay opaque thought signatures in batch completions.
    parseGoogleGeminiThoughtSignature(rawPart, partFail);
    const hasFunctionCall =
      Object.hasOwn(rawPart, "functionCall") &&
      rawPart.functionCall !== undefined;
    const hasText =
      Object.hasOwn(rawPart, "text") && rawPart.text !== undefined;
    if (hasFunctionCall) {
      if (hasText) {
        throw fail(
          "Google Gemini batch result content part cannot contain both text and functionCall.",
        );
      }
      if (rawPart.thought === true) {
        throw fail(
          "Google Gemini batch result functionCall part cannot be marked as thought.",
        );
      }
      const call = parseGoogleGeminiFunctionCallPart(rawPart, partFail);
      const callIndex = toolCalls.length;
      let id: string;
      if (call.providerId !== undefined) {
        if (usedToolIds.has(call.providerId)) {
          throw fail(
            "Google Gemini batch result contained duplicate functionCall ids.",
          );
        }
        id = call.providerId;
      } else {
        id = synthesizeUniqueGoogleGeminiToolCallId(callIndex, usedToolIds);
      }
      usedToolIds.add(id);
      toolCalls.push({
        type: "tool_call",
        id,
        name: call.name,
        arguments: call.argumentsText,
      });
      recordGoogleGeminiCitationResponsePart(citations, {
        kind: "functionCall",
      });
      continue;
    }
    if (typeof rawPart.text !== "string") {
      throw fail(
        "Google Gemini batch result contained an unsupported or malformed content part.",
      );
    }
    const partText = rawPart.text;
    const bytes = utf8ByteLength(partText);
    if (rawPart.thought === true) {
      if (reasoningBytes + bytes > MAX_GOOGLE_GEMINI_REASONING_BYTES) {
        throw fail(
          `Google Gemini batch result exceeded the maximum accumulated reasoning content of ${MAX_GOOGLE_GEMINI_REASONING_BYTES} bytes.`,
        );
      }
      reasoningBytes += bytes;
      reasoningParts.push(partText);
      recordGoogleGeminiCitationResponsePart(citations, { kind: "thought" });
      continue;
    }
    if (outputTextBytes + bytes > MAX_GOOGLE_GEMINI_OUTPUT_TEXT_BYTES) {
      throw fail(
        `Google Gemini batch result exceeded the maximum accumulated output text of ${MAX_GOOGLE_GEMINI_OUTPUT_TEXT_BYTES} bytes.`,
      );
    }
    outputTextBytes += bytes;
    text += partText;
    recordGoogleGeminiCitationResponsePart(citations, {
      kind: "text",
      text: partText,
    });
  }
  return {
    text,
    reasoning: reasoningParts.join(""),
    toolCalls,
    citations: finalizeGoogleGeminiCitations(citations),
    hasToolCalls: toolCalls.length > 0,
  };
}

function normalizeGoogleGeminiBatchResponse(
  raw: unknown,
  metadata: ProviderTransportErrorMetadata,
): ProviderCompletion {
  const fail = (message: string) => failProtocol(message, metadata);
  if (!isJsonRecord(raw)) {
    throw fail("Google Gemini batch result response must be a JSON object.");
  }
  let promptBlockReason: string | undefined;
  if (
    Object.hasOwn(raw, "promptFeedback") &&
    raw.promptFeedback !== undefined
  ) {
    const feedback = raw.promptFeedback;
    if (!isJsonRecord(feedback)) {
      throw fail(
        "Google Gemini batch result contained an invalid promptFeedback field.",
      );
    }
    if (
      Object.hasOwn(feedback, "blockReason") &&
      feedback.blockReason !== undefined
    ) {
      if (
        typeof feedback.blockReason !== "string" ||
        feedback.blockReason.trim() === ""
      ) {
        throw fail(
          "Google Gemini batch result contained an invalid promptFeedback.blockReason.",
        );
      }
      promptBlockReason = feedback.blockReason.trim();
    }
  }
  let candidates: readonly unknown[] = [];
  if (Object.hasOwn(raw, "candidates") && raw.candidates !== undefined) {
    if (!Array.isArray(raw.candidates)) {
      throw fail(
        "Google Gemini batch result contained an invalid candidates field.",
      );
    }
    candidates = raw.candidates;
    if (candidates.length > 1) {
      throw fail(
        "Google Gemini batch result contained multiple candidates; only a single candidate is supported.",
      );
    }
  }
  if (promptBlockReason !== undefined && candidates.length > 0) {
    throw fail(
      "Google Gemini batch result contained conflicting promptFeedback and candidate terminal state.",
    );
  }

  let text = "";
  let reasoning = "";
  let citations: ReturnType<typeof finalizeGoogleGeminiCitations> = [];
  let toolCalls: readonly ToolCallPart[] = [];
  let candidateFinish: string | undefined;
  if (candidates.length === 1) {
    const candidate = candidates[0];
    if (!isJsonRecord(candidate)) {
      throw fail("Google Gemini batch result contained a malformed candidate.");
    }
    if (
      Object.hasOwn(candidate, "index") &&
      candidate.index !== undefined &&
      candidate.index !== 0
    ) {
      throw fail(
        "Google Gemini batch result contained a candidate index other than 0.",
      );
    }
    if (
      Object.hasOwn(candidate, "finishReason") &&
      candidate.finishReason !== undefined
    ) {
      if (
        typeof candidate.finishReason !== "string" ||
        candidate.finishReason.trim() === ""
      ) {
        throw fail(
          "Google Gemini batch result contained an invalid finishReason.",
        );
      }
      candidateFinish = candidate.finishReason.trim();
    }
    const parsed = parseGoogleGeminiResponseParts(candidate, raw, metadata);
    text = parsed.text;
    reasoning = parsed.reasoning;
    citations = parsed.citations;
    toolCalls = parsed.toolCalls;
  }

  let finishReason =
    promptBlockReason !== undefined ? "content_filter" : undefined;
  let rawFinishReason = promptBlockReason;
  if (candidateFinish !== undefined) {
    const mapped = mapGoogleGeminiFinishReason(candidateFinish, {
      hasToolCalls: toolCalls.length > 0,
    });
    if (mapped === undefined) {
      throw fail(
        "Google Gemini batch result contained an unknown finishReason.",
      );
    }
    finishReason = mapped;
    rawFinishReason = candidateFinish;
  }
  if (finishReason === undefined) {
    throw fail(
      "Google Gemini batch result was missing a finishReason or promptFeedback block.",
    );
  }

  let usage: ProviderCompletion["usage"];
  if (Object.hasOwn(raw, "usageMetadata") && raw.usageMetadata !== undefined) {
    const snapshot = parseGoogleGeminiUsage(raw.usageMetadata, fail);
    if (hasGoogleGeminiUsage(snapshot)) {
      usage = googleGeminiUsageToUsage(snapshot, fail);
    }
  }

  const boundedRawFinishReason = boundRawFinishReason(rawFinishReason);
  return {
    text,
    ...(reasoning !== "" ? { reasoning } : {}),
    ...(citations.length > 0 ? { citations } : {}),
    toolCalls,
    finishReason: finishReason as ProviderCompletion["finishReason"],
    ...(boundedRawFinishReason !== undefined
      ? { rawFinishReason: boundedRawFinishReason }
      : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

function parseGoogleGeminiBatchResultEntry(
  entry: unknown,
  metadata: ProviderTransportErrorMetadata,
  seenCustomIds: Set<string>,
): ProviderBatchResult {
  if (!isJsonRecord(entry)) {
    throw failProtocol(
      "Google Gemini batch result entry must be a JSON object.",
      metadata,
    );
  }
  const entryMetadata = entry.metadata;
  if (!isJsonRecord(entryMetadata)) {
    throw failProtocol(
      "Google Gemini batch result entry is missing a valid metadata object.",
      metadata,
    );
  }
  const customId = entryMetadata.custom_id;
  if (
    typeof customId !== "string" ||
    customId.length === 0 ||
    customId.length > MAX_PROVIDER_BATCH_CUSTOM_ID_LENGTH ||
    hasControlCharacters(customId)
  ) {
    throw failProtocol(
      "Google Gemini batch result entry contained an invalid metadata.custom_id.",
      metadata,
    );
  }
  if (seenCustomIds.has(customId)) {
    throw failProtocol(
      "Google Gemini batch result contained duplicate custom_id entries.",
      metadata,
    );
  }
  seenCustomIds.add(customId);

  const hasError =
    Object.hasOwn(entry, "error") &&
    entry.error !== undefined &&
    entry.error !== null;
  const hasResponse =
    Object.hasOwn(entry, "response") &&
    entry.response !== undefined &&
    entry.response !== null;
  if (hasError && hasResponse) {
    throw failProtocol(
      "Google Gemini batch result entry contained both response and error.",
      metadata,
    );
  }
  if (hasError) {
    if (!isJsonRecord(entry.error)) {
      throw failProtocol(
        "Google Gemini batch result entry contained a malformed error field.",
        metadata,
      );
    }
    return {
      customId,
      status: "error",
      error: normalizeGoogleGeminiBatchItemError(entry.error, metadata),
    };
  }
  if (!hasResponse) {
    throw failProtocol(
      "Google Gemini batch result entry is missing a response or error.",
      metadata,
    );
  }
  return {
    customId,
    status: "succeeded",
    response: normalizeGoogleGeminiBatchResponse(entry.response, metadata),
  };
}

/**
 * Parses bounded inline or file batch result entries. Every entry must carry a
 * unique bounded `metadata.custom_id`; ambiguous (both response and error),
 * missing, duplicate, or malformed entries fail closed as protocol errors.
 * Succeeded GenerateContentResponse bodies normalize text, thought summaries,
 * tool calls, grounding citations, finish reason, and usage without replaying
 * opaque signatures.
 */
export function parseGoogleGeminiBatchResultEntries(
  entries: readonly unknown[] | unknown,
  metadata: ProviderTransportErrorMetadata,
  options: { readonly maxItems?: number } = {},
): ProviderBatchResults {
  if (!Array.isArray(entries)) {
    throw failProtocol(
      "Google Gemini batch result entries must be an array.",
      metadata,
    );
  }
  const maxItems = options.maxItems ?? MAX_PROVIDER_BATCH_ITEMS;
  if (entries.length > maxItems) {
    throw failProtocol(
      `Google Gemini batch result exceeded the maximum of ${maxItems} entries.`,
      metadata,
    );
  }
  const seenCustomIds = new Set<string>();
  const results: ProviderBatchResult[] = [];
  for (const entry of entries) {
    results.push(
      parseGoogleGeminiBatchResultEntry(entry, metadata, seenCustomIds),
    );
  }
  return { results };
}

/** Parses bounded Gemini file-result JSONL into normalized batch results. */
export function parseGoogleGeminiBatchResults(
  text: string,
  metadata: ProviderTransportErrorMetadata,
  options: { readonly maxItems?: number } = {},
): ProviderBatchResults {
  if (typeof text !== "string") {
    throw failProtocol(
      "Google Gemini batch result body must be a string.",
      metadata,
    );
  }
  if (utf8ByteLength(text) > MAX_PROVIDER_BATCH_RESULT_BYTES) {
    throw failProtocol(
      `Google Gemini batch result body exceeded the maximum of ${MAX_PROVIDER_BATCH_RESULT_BYTES} bytes.`,
      metadata,
    );
  }
  const maxItems = options.maxItems ?? MAX_PROVIDER_BATCH_ITEMS;
  const rawLines = text.split(/\r?\n/);
  const seenCustomIds = new Set<string>();
  const results: ProviderBatchResult[] = [];
  for (const [lineIndex, rawLine] of rawLines.entries()) {
    if (rawLine.trim() === "") {
      continue;
    }
    if (utf8ByteLength(rawLine) > MAX_PROVIDER_BATCH_LINE_BYTES) {
      throw failProtocol(
        `Google Gemini batch result line exceeded the maximum of ${MAX_PROVIDER_BATCH_LINE_BYTES} bytes.`,
        metadata,
      );
    }
    if (results.length >= maxItems) {
      throw failProtocol(
        `Google Gemini batch result exceeded the maximum of ${maxItems} entries.`,
        metadata,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      throw failProtocol(
        `Google Gemini batch result line ${lineIndex + 1} was not valid JSON.`,
        metadata,
      );
    }
    results.push(
      parseGoogleGeminiBatchResultEntry(parsed, metadata, seenCustomIds),
    );
  }
  return { results };
}

interface GoogleGeminiBatchClient extends GoogleGeminiHttpClient {
  readonly model: string;
}

function createGoogleGeminiBatchClient(
  context: ProviderAdapterOperationContext<GoogleGeminiFields>,
): GoogleGeminiBatchClient {
  const capabilities = context.capabilities ?? GOOGLE_GEMINI_CAPABILITIES;
  if (!capabilities.batch) {
    throw new ProviderError(
      `The "${GOOGLE_GEMINI_ADAPTER_ID}" adapter does not support batch operations.`,
      {
        category: "unsupported_capability",
        retryable: false,
        provider: GOOGLE_GEMINI_ADAPTER_ID,
        connection: context.connectionName,
        model: context.model,
        attempt: context.attempt.attempt,
      },
    );
  }
  const client = createGoogleGeminiHttpClient({
    connectionName: context.connectionName,
    baseURL: context.baseURL,
    headers: context.headers,
    auth: context.auth,
    credential: context.credential,
    ...(context.fields.apiVersion !== undefined
      ? { apiVersion: context.fields.apiVersion }
      : {}),
    ...(context.fetchImpl !== undefined
      ? { fetchImpl: context.fetchImpl }
      : {}),
    ...(context.now !== undefined ? { now: context.now } : {}),
  });
  return { ...client, model: context.model };
}

function batchMetadataFor(
  client: GoogleGeminiBatchClient,
  context: ProviderAdapterOperationContext<GoogleGeminiFields>,
  requestId?: string,
): ProviderTransportErrorMetadata {
  return createGoogleGeminiTransportMetadata({
    connectionName: client.connectionName,
    attempt: context.attempt.attempt,
    knownSecrets: client.knownSecrets,
    model: context.model,
    ...(requestId !== undefined ? { requestId } : {}),
  });
}

async function sendGoogleGeminiBatchJson(
  client: GoogleGeminiBatchClient,
  context: ProviderAdapterOperationContext<GoogleGeminiFields>,
  options: {
    readonly method: "GET" | "POST";
    readonly url: string;
    readonly body?: unknown;
  },
): Promise<Awaited<ReturnType<ProviderHttpTransport["send"]>>> {
  const headers = mergeProviderRequestHeaders(client.headers, {
    ...(options.body !== undefined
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

async function readGoogleGeminiBatchJobResponse(
  client: GoogleGeminiBatchClient,
  context: ProviderAdapterOperationContext<GoogleGeminiFields>,
  response: Awaited<ReturnType<ProviderHttpTransport["send"]>>,
): Promise<ProviderBatchJob> {
  const metadata = batchMetadataFor(client, context, response.requestId);
  const payload = await client.transport.readJson<unknown>(
    response,
    context.attempt,
  );
  return parseGoogleGeminiBatchJob(payload, metadata);
}

/** Submits bounded inline Gemini batch requests and returns the normalized job. */
export async function submitGoogleGeminiBatch(
  context: ProviderAdapterOperationContext<GoogleGeminiFields>,
  request: ProviderBatchRequest,
): Promise<ProviderBatchJob> {
  const capabilities = context.capabilities ?? GOOGLE_GEMINI_CAPABILITIES;
  const client = createGoogleGeminiBatchClient(context);
  const body = buildGoogleGeminiBatchRequestBody(request, {
    capabilities,
    adapterName: GOOGLE_GEMINI_ADAPTER_ID,
    connection: context.connectionName,
    apiVersion: client.apiVersion,
    baseURL: client.baseURL,
    model: context.model,
  });
  const response = await sendGoogleGeminiBatchJson(client, context, {
    method: "POST",
    url: client.routes.batchGenerateContent(context.model),
    body,
  });
  return readGoogleGeminiBatchJobResponse(client, context, response);
}

/** Retrieves one Gemini batch job by normalized batch id. */
export async function getGoogleGeminiBatch(
  context: ProviderAdapterOperationContext<GoogleGeminiFields>,
  batchId: string,
): Promise<ProviderBatchJob> {
  const id = preflightProviderBatchId(batchId, {
    path: "batchId",
    label: "batch id",
  });
  const client = createGoogleGeminiBatchClient(context);
  const response = await sendGoogleGeminiBatchJson(client, context, {
    method: "GET",
    url: client.routes.batch(id),
  });
  return readGoogleGeminiBatchJobResponse(client, context, response);
}

/**
 * Lists Gemini batch jobs with bounded pageSize and opaque page-token cursor.
 * `after` id paging is unsupported because the Gemini list API is cursor-only.
 */
export async function listGoogleGeminiBatches(
  context: ProviderAdapterOperationContext<GoogleGeminiFields>,
  request: ProviderBatchListRequest = {},
): Promise<ProviderBatchListResponse> {
  preflightProviderBatchListRequest(request);
  if (request.after !== undefined) {
    throw new ProviderRequestError([
      {
        path: "after",
        message:
          "Google Gemini batch listing supports cursor paging only; pass cursor instead of after.",
        code: "invalid_request",
      },
    ]);
  }
  const client = createGoogleGeminiBatchClient(context);
  const response = await sendGoogleGeminiBatchJson(client, context, {
    method: "GET",
    url: client.routes.batches({
      ...(request.limit !== undefined ? { pageSize: request.limit } : {}),
      ...(request.cursor !== undefined ? { pageToken: request.cursor } : {}),
    }),
  });
  const metadata = batchMetadataFor(client, context, response.requestId);
  const payload = await client.transport.readJson<unknown>(
    response,
    context.attempt,
  );
  if (!isJsonRecord(payload) || !Array.isArray(payload.batches)) {
    throw failProtocol(
      "Google Gemini batch list response must contain a batches array.",
      metadata,
    );
  }
  if (payload.batches.length > MAX_PROVIDER_BATCH_LIST_LIMIT) {
    throw failProtocol(
      `Google Gemini batch list response exceeded the maximum of ${MAX_PROVIDER_BATCH_LIST_LIMIT} jobs.`,
      metadata,
    );
  }
  const jobs = payload.batches.map((entry) =>
    parseGoogleGeminiBatchJob(entry, metadata),
  );
  let nextCursor: string | undefined;
  if (
    Object.hasOwn(payload, "nextPageToken") &&
    payload.nextPageToken !== undefined &&
    payload.nextPageToken !== null
  ) {
    if (!isValidProviderBatchListCursor(payload.nextPageToken)) {
      throw failProtocol(
        "Google Gemini batch list response contained an invalid nextPageToken.",
        metadata,
      );
    }
    nextCursor = payload.nextPageToken;
  }
  return {
    jobs,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
  };
}

/** Cancels one Gemini batch job by normalized batch id. */
export async function cancelGoogleGeminiBatch(
  context: ProviderAdapterOperationContext<GoogleGeminiFields>,
  batchId: string,
): Promise<ProviderBatchJob> {
  const id = preflightProviderBatchId(batchId, {
    path: "batchId",
    label: "batch id",
  });
  const client = createGoogleGeminiBatchClient(context);
  const response = await sendGoogleGeminiBatchJson(client, context, {
    method: "POST",
    url: client.routes.cancelBatch(id),
  });
  return readGoogleGeminiBatchJobResponse(client, context, response);
}

function extractGoogleGeminiInlineResultEntries(
  payload: unknown,
  metadata: ProviderTransportErrorMetadata,
): readonly unknown[] {
  if (!isJsonRecord(payload)) {
    throw failProtocol(
      "Google Gemini batch result payload must be a JSON object.",
      metadata,
    );
  }
  const { batchRecord, operationMetadata, operationDone, operationErrorRaw } =
    unwrapGoogleGeminiBatchEnvelope(payload, metadata, {
      metadataMeansOperation: false,
    });
  if (operationErrorRaw !== undefined) {
    throw failProtocol(
      "Google Gemini batch operation failed and has no inline results.",
      metadata,
    );
  }
  if (operationDone === false) {
    throw failProtocol(
      "Google Gemini batch results are not available before the batch completes.",
      metadata,
    );
  }
  const rawState =
    Object.hasOwn(batchRecord, "state") && batchRecord.state !== undefined
      ? batchRecord.state
      : operationMetadata !== undefined &&
          Object.hasOwn(operationMetadata, "state") &&
          operationMetadata.state !== undefined
        ? operationMetadata.state
        : undefined;
  if (rawState !== undefined) {
    const status = parseGoogleGeminiBatchState(rawState, metadata);
    if (status !== "completed") {
      throw failProtocol(
        "Google Gemini batch results are not available before the batch completes.",
        metadata,
      );
    }
  }
  const output = batchRecord.output;
  if (!isJsonRecord(output)) {
    throw failProtocol(
      "Google Gemini batch result payload is missing an output object.",
      metadata,
    );
  }
  const inlined = output.inlinedResponses;
  if (!isJsonRecord(inlined)) {
    throw failProtocol(
      "Google Gemini batch result payload does not contain inline responses.",
      metadata,
    );
  }
  const entries = inlined.inlinedResponses;
  if (!Array.isArray(entries)) {
    throw failProtocol(
      "Google Gemini batch inline responses must contain an inlinedResponses array.",
      metadata,
    );
  }
  return entries;
}

/**
 * Downloads bounded Gemini batch results. `kind: "file"` uses the fixed Files
 * API `files/{id}:download?alt=media` route; `kind: "batch"` re-fetches the
 * fixed batch resource and parses inline responses. Provider-supplied URLs are
 * never used or fetched, and adapters perform no filesystem writes.
 */
export async function downloadGoogleGeminiBatchResults(
  context: ProviderAdapterOperationContext<GoogleGeminiFields>,
  resultRef: ProviderBatchResultRef,
): Promise<ProviderBatchResults> {
  const ref = preflightProviderBatchResultRef(resultRef, {
    path: "resultRef",
  });
  const client = createGoogleGeminiBatchClient(context);
  if (ref.kind === "file") {
    const response = await sendGoogleGeminiBatchJson(client, context, {
      method: "GET",
      url: client.routes.fileDownload(ref.id),
    });
    const metadata = batchMetadataFor(client, context, response.requestId);
    const text = await client.transport.readText(response, context.attempt, {
      maxBytes: MAX_PROVIDER_BATCH_RESULT_BYTES,
    });
    return parseGoogleGeminiBatchResults(text, metadata);
  }
  const response = await sendGoogleGeminiBatchJson(client, context, {
    method: "GET",
    url: client.routes.batch(ref.id),
  });
  const metadata = batchMetadataFor(client, context, response.requestId);
  const payload = await client.transport.readJson<unknown>(
    response,
    context.attempt,
  );
  const entries = extractGoogleGeminiInlineResultEntries(payload, metadata);
  return parseGoogleGeminiBatchResultEntries(entries, metadata);
}
