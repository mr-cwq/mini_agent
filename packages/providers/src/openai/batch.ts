import { randomUUID } from "node:crypto";
import {
  boundRawFinishReason,
  type Citation,
  isValidProviderBatchId,
  MAX_PROVIDER_BATCH_CUSTOM_ID_LENGTH,
  MAX_PROVIDER_BATCH_ITEMS,
  MAX_PROVIDER_BATCH_JSONL_BYTES,
  MAX_PROVIDER_BATCH_LINE_BYTES,
  MAX_PROVIDER_BATCH_LIST_LIMIT,
  MAX_PROVIDER_BATCH_RESULT_BYTES,
  MAX_PROVIDER_ERROR_METADATA_LENGTH,
  MAX_PROVIDER_ERROR_TEXT_LENGTH,
  MAX_REASONING_MESSAGE_BYTES,
  normalizeFinishReason,
  PROVIDER_BATCH_JOB_STATUSES,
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
import type { ProviderAdapterOperationContext } from "../adapters/types.js";
import {
  createProtocolError,
  type ProviderTransportErrorMetadata,
} from "../transport/errors.js";
import { ProviderHttpTransport } from "../transport/index.js";
import { normalizeOpenAIAnnotations } from "./citations.js";
import { OPENAI_COMPATIBLE_ADAPTER_ID } from "./constants.js";
import type { OpenAICompatibleFields } from "./fields.js";
import { resolveOpenAICompatibleConfig } from "./fields.js";
import {
  buildOpenAICompatibleRequestBody,
  type OpenAICompatiblePreflightContext,
  preflightOpenAICompatibleRequest,
} from "./request.js";
import {
  createOpenAICompatibleRoutes,
  OPENAI_BATCH_CHAT_COMPLETIONS_URL,
  type OpenAICompatibleRoutes,
} from "./routes.js";
import {
  isJsonRecord,
  isNonNegativeSafeInteger,
  type JsonRecord,
  normalizeChatUsage,
} from "./usage.js";

const UTF8_ENCODER = new TextEncoder();
const BATCH_COMPLETION_WINDOW = "24h";

export interface OpenAICompatibleBatchContext {
  readonly preflight: OpenAICompatiblePreflightContext;
  readonly model: string;
  readonly batchItemUrl?: string;
}

/**
 * Builds bounded Chat Completions batch JSONL entirely in memory. Every item
 * request is preflighted against the dialect before serialization; line and
 * total byte limits fail closed with request issues before network I/O.
 */
export function buildOpenAIBatchJsonl(
  request: ProviderBatchRequest,
  context: OpenAICompatibleBatchContext,
): Uint8Array {
  preflightProviderBatchRequest(request, {
    capabilities: context.preflight.capabilities,
  });
  const issues: ProviderValidationIssue[] = [];
  const encoder = UTF8_ENCODER;
  const lines: string[] = [];
  let totalBytes = 0;
  for (const [index, item] of request.items.entries()) {
    const fullRequest: ProviderRequest = {
      ...item.request,
      model: context.model,
    };
    try {
      preflightOpenAICompatibleRequest(fullRequest, context.preflight);
    } catch (error) {
      if (error instanceof ProviderRequestError) {
        for (const issue of error.issues) {
          issues.push({
            ...issue,
            path:
              issue.path === ""
                ? `items.${index}.request`
                : `items.${index}.request.${issue.path}`,
          });
        }
        continue;
      }
      throw error;
    }
    const body = buildOpenAICompatibleRequestBody(
      fullRequest,
      context.preflight,
      {
        includeStreamFields: false,
      },
    );
    const line = JSON.stringify({
      custom_id: item.customId,
      method: "POST",
      url: context.batchItemUrl ?? OPENAI_BATCH_CHAT_COMPLETIONS_URL,
      body,
    });
    const lineBytes = encoder.encode(line).byteLength;
    if (lineBytes > MAX_PROVIDER_BATCH_LINE_BYTES) {
      issues.push({
        path: `items.${index}`,
        message: `Batch item JSONL line exceeds the maximum of ${MAX_PROVIDER_BATCH_LINE_BYTES} bytes.`,
        code: "invalid_request",
      });
      continue;
    }
    totalBytes += lineBytes + 1;
    if (totalBytes > MAX_PROVIDER_BATCH_JSONL_BYTES) {
      issues.push({
        path: "items",
        message: `Batch JSONL exceeds the maximum of ${MAX_PROVIDER_BATCH_JSONL_BYTES} bytes.`,
        code: "invalid_request",
      });
      break;
    }
    lines.push(line);
  }
  if (issues.length > 0) {
    throw new ProviderRequestError(issues);
  }
  const jsonl = `${lines.join("\n")}\n`;
  const bytes = encoder.encode(jsonl);
  if (bytes.byteLength > MAX_PROVIDER_BATCH_JSONL_BYTES) {
    throw new ProviderRequestError([
      {
        path: "items",
        message: `Batch JSONL exceeds the maximum of ${MAX_PROVIDER_BATCH_JSONL_BYTES} bytes.`,
        code: "invalid_request",
      },
    ]);
  }
  return bytes;
}

interface BatchClient {
  readonly routes: OpenAICompatibleRoutes;
  readonly headers: Record<string, string>;
  readonly knownSecrets: readonly string[];
  readonly transport: ProviderHttpTransport;
  readonly model: string;
  readonly connection: string;
}

function createBatchClient(
  context: ProviderAdapterOperationContext<OpenAICompatibleFields>,
): BatchClient {
  const config = resolveOpenAICompatibleConfig(context.fields);
  const capabilities = config.dialect.createCapabilities(config.variant);
  if (!capabilities.batch) {
    throw new ProviderError(
      `The "${config.dialect.id}" dialect does not support batch operations.`,
      {
        category: "unsupported_capability",
        retryable: false,
        provider: OPENAI_COMPATIBLE_ADAPTER_ID,
        connection: context.connectionName,
        model: context.model,
        attempt: context.attempt.attempt,
      },
    );
  }
  const credential = requireValidProviderCredential(context.credential);
  const connectionHeaders = requireValidProviderHeaders(
    context.headers,
    context.auth.reservedHeaders,
  );
  const authHeaders = context.auth.createHeaders(credential);
  const knownSecrets = [
    credential,
    ...Object.values(authHeaders),
    ...Object.values(connectionHeaders),
  ].filter((value) => value.length > 0);
  const headers = mergeProviderRequestHeaders(connectionHeaders, {
    ...authHeaders,
    accept: "application/json",
  });
  const baseURL = requireValidProviderBaseURL(context.baseURL);
  const routes = createOpenAICompatibleRoutes(config, baseURL);
  const transport = new ProviderHttpTransport({
    ...(context.fetchImpl !== undefined
      ? { fetchImpl: context.fetchImpl }
      : {}),
    redirect: PROVIDER_REDIRECT_POLICY,
    provider: OPENAI_COMPATIBLE_ADAPTER_ID,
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
  context: ProviderAdapterOperationContext<OpenAICompatibleFields>,
  requestId?: string,
): ProviderTransportErrorMetadata {
  return {
    provider: OPENAI_COMPATIBLE_ADAPTER_ID,
    connection: client.connection,
    model: client.model,
    attempt: context.attempt.attempt,
    ...(requestId !== undefined ? { requestId } : {}),
    knownSecrets: client.knownSecrets,
  };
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

/** Parses one OpenAI batch job payload into bounded normalized metadata. */
export function parseOpenAIBatchJob(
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
  const status = payload.status;
  if (
    typeof status !== "string" ||
    !(PROVIDER_BATCH_JOB_STATUSES as readonly string[]).includes(status)
  ) {
    throw failProtocol(
      "Provider batch response contained an invalid status.",
      metadata,
    );
  }
  const inputFileId = parseBatchId(
    payload.input_file_id,
    metadata,
    "input file",
  );
  const job: {
    id: string;
    status: ProviderBatchJobStatus;
    inputFileId: string;
    outputFileId?: string;
    errorFileId?: string;
    createdAt?: number;
    completedAt?: number;
    expiresAt?: number;
    cancellingAt?: number;
    failedAt?: number;
    requestCounts?: ProviderBatchJobRequestCounts;
    error?: ProviderBatchJobError;
  } = { id, status: status as ProviderBatchJobStatus, inputFileId };

  if (payload.output_file_id !== undefined && payload.output_file_id !== null) {
    job.outputFileId = parseBatchId(
      payload.output_file_id,
      metadata,
      "output file",
    );
  }
  if (payload.error_file_id !== undefined && payload.error_file_id !== null) {
    job.errorFileId = parseBatchId(
      payload.error_file_id,
      metadata,
      "error file",
    );
  }
  const timeFields = [
    ["created_at", "createdAt"],
    ["completed_at", "completedAt"],
    ["expires_at", "expiresAt"],
    ["cancelling_at", "cancellingAt"],
    ["failed_at", "failedAt"],
  ] as const;
  for (const [wireKey, targetKey] of timeFields) {
    const raw = payload[wireKey];
    if (raw === undefined || raw === null) {
      continue;
    }
    if (!isNonNegativeSafeInteger(raw) || !Number.isSafeInteger(raw)) {
      throw failProtocol(
        `Provider batch response contained an invalid ${wireKey} timestamp.`,
        metadata,
      );
    }
    job[targetKey] = raw;
  }
  const rawCounts = payload.request_counts;
  if (rawCounts !== undefined && rawCounts !== null) {
    if (!isJsonRecord(rawCounts)) {
      throw failProtocol(
        "Provider batch response contained invalid request_counts.",
        metadata,
      );
    }
    const total = rawCounts.total;
    const completed = rawCounts.completed;
    const failed = rawCounts.failed;
    if (
      !isNonNegativeSafeInteger(total) ||
      !isNonNegativeSafeInteger(completed) ||
      !isNonNegativeSafeInteger(failed)
    ) {
      throw failProtocol(
        "Provider batch response contained invalid request_counts values.",
        metadata,
      );
    }
    const counts: {
      total: number;
      completed: number;
      failed: number;
      processing?: number;
      cancelled?: number;
      expired?: number;
    } = { total, completed, failed };
    for (const key of ["processing", "cancelled", "expired"] as const) {
      const value = rawCounts[key];
      if (value === undefined || value === null) {
        continue;
      }
      if (!isNonNegativeSafeInteger(value)) {
        throw failProtocol(
          `Provider batch response contained an invalid request_counts.${key} value.`,
          metadata,
        );
      }
      counts[key] = value;
    }
    job.requestCounts = counts;
  }
  const error = parseBatchJobError(
    payload.error !== undefined && payload.error !== null
      ? payload.error
      : payload.errors,
    metadata,
  );
  if (error !== undefined) {
    job.error = error;
  }
  return job;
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
    Array.isArray(raw.data) &&
    raw.data.length > 0 &&
    isJsonRecord(raw.data[0])
  ) {
    source = raw.data[0];
  }
  const knownSecrets = metadata.knownSecrets ?? [];
  const code =
    typeof source.code === "string" && source.code !== ""
      ? sanitizeBounded(
          source.code,
          knownSecrets,
          MAX_PROVIDER_ERROR_METADATA_LENGTH,
        )
      : undefined;
  const message =
    typeof source.message === "string" && source.message !== ""
      ? sanitizeBounded(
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

async function readBatchJobResponse(
  client: BatchClient,
  context: ProviderAdapterOperationContext<OpenAICompatibleFields>,
  response: Awaited<ReturnType<ProviderHttpTransport["send"]>>,
): Promise<ProviderBatchJob> {
  const metadata = metadataFor(client, context, response.requestId);
  const payload = await client.transport.readJson<unknown>(
    response,
    context.attempt,
  );
  return parseOpenAIBatchJob(payload, metadata);
}

async function sendBatchJson(
  client: BatchClient,
  context: ProviderAdapterOperationContext<OpenAICompatibleFields>,
  options: {
    readonly method: "GET" | "POST";
    readonly url: string;
    readonly body?: unknown;
    readonly headers?: Record<string, string>;
  },
): Promise<Awaited<ReturnType<ProviderHttpTransport["send"]>>> {
  const headers = mergeProviderRequestHeaders(client.headers, {
    ...(options.headers ?? {}),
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

/** Uploads bounded JSONL and creates a Chat Completions batch job. */
export async function submitOpenAIBatch(
  context: ProviderAdapterOperationContext<OpenAICompatibleFields>,
  request: ProviderBatchRequest,
): Promise<ProviderBatchJob> {
  const client = createBatchClient(context);
  const config = resolveOpenAICompatibleConfig(context.fields);
  const capabilities = config.dialect.createCapabilities(config.variant);
  preflightProviderBatchRequest(request, { capabilities });
  const jsonl = buildOpenAIBatchJsonl(request, {
    preflight: {
      capabilities,
      dialect: config.dialect,
      variant: config.variant,
      adapterName: OPENAI_COMPATIBLE_ADAPTER_ID,
      connection: context.connectionName,
    },
    model: context.model,
    batchItemUrl: client.routes.batchItemUrl,
  });

  const boundary = `mini-agent-batch-${randomUUID()}`;
  const prefix =
    `--${boundary}\r\n` +
    'Content-Disposition: form-data; name="purpose"\r\n\r\n' +
    "batch\r\n" +
    `--${boundary}\r\n` +
    'Content-Disposition: form-data; name="file"; filename="batch.jsonl"\r\n' +
    "Content-Type: application/jsonl\r\n\r\n";
  const suffix = `\r\n--${boundary}--\r\n`;
  const prefixBytes = UTF8_ENCODER.encode(prefix);
  const suffixBytes = UTF8_ENCODER.encode(suffix);
  const body = new Uint8Array(
    prefixBytes.byteLength + jsonl.byteLength + suffixBytes.byteLength,
  );
  body.set(prefixBytes, 0);
  body.set(jsonl, prefixBytes.byteLength);
  body.set(suffixBytes, prefixBytes.byteLength + jsonl.byteLength);
  const uploadHeaders = mergeProviderRequestHeaders(client.headers, {
    "content-type": `multipart/form-data; boundary=${boundary}`,
  });
  const uploadResponse = await client.transport.send(
    {
      url: client.routes.files(),
      method: "POST",
      headers: uploadHeaders,
      body,
      model: client.model,
    },
    context.attempt,
  );
  const uploadMetadata = metadataFor(client, context, uploadResponse.requestId);
  const uploaded = await client.transport.readJson<unknown>(
    uploadResponse,
    context.attempt,
  );
  if (!isJsonRecord(uploaded)) {
    throw failProtocol(
      "Provider file upload response must be a JSON object.",
      uploadMetadata,
    );
  }
  const inputFileId = parseBatchId(
    uploaded.id,
    uploadMetadata,
    "uploaded file",
  );

  const createResponse = await sendBatchJson(client, context, {
    method: "POST",
    url: client.routes.batches(),
    body: {
      input_file_id: inputFileId,
      endpoint: client.routes.batchItemUrl,
      completion_window: BATCH_COMPLETION_WINDOW,
    },
  });
  return readBatchJobResponse(client, context, createResponse);
}

/** Retrieves one batch job by id. */
export async function getOpenAIBatch(
  context: ProviderAdapterOperationContext<OpenAICompatibleFields>,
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

/** Lists batch jobs with bounded paging options. */
export async function listOpenAIBatches(
  context: ProviderAdapterOperationContext<OpenAICompatibleFields>,
  request: ProviderBatchListRequest = {},
): Promise<ProviderBatchListResponse> {
  preflightProviderBatchListRequest(request);
  const client = createBatchClient(context);
  const response = await sendBatchJson(client, context, {
    method: "GET",
    url: client.routes.batches({
      ...(request.limit !== undefined ? { limit: request.limit } : {}),
      ...(request.after !== undefined ? { after: request.after } : {}),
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
    parseOpenAIBatchJob(entry, metadata),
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

/** Cancels one batch job by id. */
export async function cancelOpenAIBatch(
  context: ProviderAdapterOperationContext<OpenAICompatibleFields>,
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

/** Downloads and parses one bounded batch result JSONL file. */
export async function downloadOpenAIBatchResults(
  context: ProviderAdapterOperationContext<OpenAICompatibleFields>,
  resultRef: ProviderBatchResultRef,
): Promise<ProviderBatchResults> {
  const ref = preflightProviderBatchResultRef(resultRef, {
    path: "resultRef",
  });
  if (ref.kind !== "file") {
    throw new ProviderRequestError([
      {
        path: "resultRef.kind",
        message:
          'OpenAI-compatible batch result downloads require a "file" result reference.',
        code: "invalid_request",
      },
    ]);
  }
  const client = createBatchClient(context);
  const response = await sendBatchJson(client, context, {
    method: "GET",
    url: client.routes.fileContent(ref.id),
  });
  const metadata = metadataFor(client, context, response.requestId);
  const text = await client.transport.readText(response, context.attempt, {
    maxBytes: MAX_PROVIDER_BATCH_RESULT_BYTES,
  });
  return parseOpenAIBatchResults(text, metadata);
}

/** Parses bounded OpenAI batch result JSONL into normalized results. */
export function parseOpenAIBatchResults(
  text: string,
  metadata: ProviderTransportErrorMetadata,
  options: { readonly maxItems?: number } = {},
): ProviderBatchResults {
  if (UTF8_ENCODER.encode(text).byteLength > MAX_PROVIDER_BATCH_RESULT_BYTES) {
    throw failProtocol(
      `Batch result file exceeded the maximum of ${MAX_PROVIDER_BATCH_RESULT_BYTES} bytes.`,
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
  const response = entry.response;
  const entryError = entry.error;
  if (entryError !== undefined && entryError !== null) {
    if (!isJsonRecord(entryError)) {
      throw failProtocol(
        "Batch result entry contained a malformed error field.",
        metadata,
      );
    }
    return {
      customId,
      status: "error",
      error: normalizeBatchError(entryError, metadata),
    };
  }
  if (!isJsonRecord(response)) {
    throw failProtocol(
      "Batch result entry is missing a response object.",
      metadata,
    );
  }
  const statusCode = response.status_code;
  if (
    !isNonNegativeSafeInteger(statusCode) ||
    statusCode < 100 ||
    statusCode > 599
  ) {
    throw failProtocol(
      "Batch result entry contained an invalid response status_code.",
      metadata,
    );
  }
  if (statusCode < 200 || statusCode >= 300) {
    const body = response.body;
    const source =
      isJsonRecord(body) && isJsonRecord(body.error)
        ? body.error
        : { code: `http_${statusCode}`, message: "Batch item failed." };
    return {
      customId,
      status: "error",
      error: normalizeBatchError(source, metadata),
    };
  }
  const body = response.body;
  if (!isJsonRecord(body)) {
    throw failProtocol(
      "Batch result success response contained an invalid body.",
      metadata,
    );
  }
  return {
    customId,
    status: "succeeded",
    response: parseBatchCompletion(body, metadata),
  };
}

function normalizeBatchError(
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
  const code =
    typeof raw.code === "string" && raw.code !== ""
      ? sanitizeBounded(
          raw.code,
          knownSecrets,
          MAX_PROVIDER_ERROR_METADATA_LENGTH,
        )
      : typeof raw.type === "string" && raw.type !== ""
        ? sanitizeBounded(
            raw.type,
            knownSecrets,
            MAX_PROVIDER_ERROR_METADATA_LENGTH,
          )
        : "batch_item_failed";
  const message =
    typeof raw.message === "string" && raw.message !== ""
      ? sanitizeBounded(
          raw.message,
          knownSecrets,
          MAX_PROVIDER_ERROR_TEXT_LENGTH,
        )
      : "Batch item failed.";
  return { code, message };
}

function parseBatchCompletion(
  body: JsonRecord,
  metadata: ProviderTransportErrorMetadata,
): ProviderCompletion {
  const choices = body.choices;
  if (!Array.isArray(choices) || choices.length !== 1) {
    throw failProtocol(
      "Batch result completion must contain exactly one choice.",
      metadata,
    );
  }
  const choice = choices[0];
  if (!isJsonRecord(choice)) {
    throw failProtocol(
      "Batch result completion contained an invalid choice.",
      metadata,
    );
  }
  const message = choice.message;
  if (!isJsonRecord(message)) {
    throw failProtocol(
      "Batch result completion contained an invalid message.",
      metadata,
    );
  }
  const text = parseCompletionText(message.content, metadata);
  const reasoning = parseCompletionReasoning(message, metadata);
  const citations = parseCompletionCitations(message);
  const toolCalls = parseCompletionToolCalls(message.tool_calls, metadata);
  const rawFinish = choice.finish_reason;
  if (
    rawFinish !== undefined &&
    rawFinish !== null &&
    typeof rawFinish !== "string"
  ) {
    throw failProtocol(
      "Batch result completion contained an invalid finish_reason.",
      metadata,
    );
  }
  const finishReason =
    typeof rawFinish === "string" ? normalizeFinishReason(rawFinish) : null;
  const boundedRawFinish =
    typeof rawFinish === "string" ? boundRawFinishReason(rawFinish) : undefined;
  let usage: Usage | undefined;
  if (body.usage !== undefined && body.usage !== null) {
    if (!isJsonRecord(body.usage)) {
      throw failProtocol(
        "Batch result completion contained an invalid usage field.",
        metadata,
      );
    }
    usage = normalizeChatUsage(body.usage, (message) =>
      failProtocol(message, metadata),
    );
  }
  return {
    text,
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(citations.length > 0 ? { citations } : {}),
    toolCalls,
    finishReason,
    ...(boundedRawFinish !== undefined
      ? { rawFinishReason: boundedRawFinish }
      : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

function parseCompletionReasoning(
  message: JsonRecord,
  metadata: ProviderTransportErrorMetadata,
): string | undefined {
  for (const key of ["reasoning_content", "reasoning"] as const) {
    const raw = message[key];
    if (raw === undefined || raw === null) {
      continue;
    }
    if (typeof raw !== "string") {
      throw failProtocol(
        "Batch result completion contained an invalid reasoning field.",
        metadata,
      );
    }
    if (raw === "") {
      continue;
    }
    if (UTF8_ENCODER.encode(raw).byteLength > MAX_REASONING_MESSAGE_BYTES) {
      throw failProtocol(
        `Batch result completion reasoning exceeded the maximum of ${MAX_REASONING_MESSAGE_BYTES} bytes.`,
        metadata,
      );
    }
    return raw;
  }
  return undefined;
}

function parseCompletionCitations(message: JsonRecord): readonly Citation[] {
  if (message.annotations === undefined || message.annotations === null) {
    return [];
  }
  return normalizeOpenAIAnnotations(message.annotations);
}

function parseCompletionText(
  rawContent: unknown,
  metadata: ProviderTransportErrorMetadata,
): string {
  if (rawContent === undefined || rawContent === null) {
    return "";
  }
  if (typeof rawContent === "string") {
    return rawContent;
  }
  if (Array.isArray(rawContent)) {
    let text = "";
    for (const part of rawContent) {
      if (!isJsonRecord(part)) {
        throw failProtocol(
          "Batch result completion contained malformed content parts.",
          metadata,
        );
      }
      if (part.type === "text" && typeof part.text === "string") {
        text += part.text;
      }
    }
    return text;
  }
  throw failProtocol(
    "Batch result completion contained an invalid message content.",
    metadata,
  );
}

function parseCompletionToolCalls(
  rawToolCalls: unknown,
  metadata: ProviderTransportErrorMetadata,
): ProviderCompletion["toolCalls"] {
  if (rawToolCalls === undefined || rawToolCalls === null) {
    return [];
  }
  if (!Array.isArray(rawToolCalls)) {
    throw failProtocol(
      "Batch result completion contained invalid tool_calls.",
      metadata,
    );
  }
  const seenIds = new Set<string>();
  return rawToolCalls.map((rawCall) => {
    if (!isJsonRecord(rawCall)) {
      throw failProtocol(
        "Batch result completion contained a malformed tool call.",
        metadata,
      );
    }
    const fn = rawCall.function;
    if (
      typeof rawCall.id !== "string" ||
      !isJsonRecord(fn) ||
      typeof fn.name !== "string" ||
      typeof fn.arguments !== "string"
    ) {
      throw failProtocol(
        "Batch result completion contained a malformed tool call.",
        metadata,
      );
    }
    if (rawCall.id !== "") {
      if (seenIds.has(rawCall.id)) {
        throw failProtocol(
          "Batch result completion contained duplicate tool call ids.",
          metadata,
        );
      }
      seenIds.add(rawCall.id);
    }
    return {
      type: "tool_call",
      id: rawCall.id,
      name: fn.name,
      arguments: fn.arguments,
    };
  });
}
