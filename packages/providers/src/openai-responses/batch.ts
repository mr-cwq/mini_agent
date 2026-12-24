import { randomUUID } from "node:crypto";
import {
  boundRawFinishReason,
  type CapabilityDescriptor,
  type Citation,
  ConfigError,
  type FinishReason,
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
  type ProviderBatchJob,
  type ProviderBatchJobError,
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
import { parseOpenAIBatchJob } from "../openai/batch.js";
import {
  createProtocolError,
  type ProviderTransportErrorMetadata,
} from "../transport/errors.js";
import { ProviderHttpTransport } from "../transport/index.js";
import { OPENAI_RESPONSES_CAPABILITIES } from "./capabilities.js";
import { normalizeOpenAIResponsesAnnotations } from "./citations.js";
import {
  OPENAI_RESPONSES_ADAPTER_ID,
  OPENAI_RESPONSES_BATCH_ITEM_URL,
  OPENAI_RESPONSES_RESERVED_HEADERS,
} from "./constants.js";
import type { OpenAIResponsesFields } from "./fields.js";
import { mapOpenAIResponsesIncompleteReason } from "./finish.js";
import {
  isJsonRecord,
  isNonNegativeSafeInteger,
  type JsonRecord,
} from "./json.js";
import { parseOpenAIResponsesToolCallArguments } from "./messages.js";
import {
  buildOpenAIResponsesRequestBody,
  type OpenAIResponsesPreflightContext,
  preflightOpenAIResponsesRequest,
} from "./request.js";
import {
  createOpenAIResponsesRoutes,
  type OpenAIResponsesRoutes,
} from "./routes.js";
import {
  MAX_OPENAI_RESPONSES_CONTENT_PARTS,
  MAX_OPENAI_RESPONSES_OUTPUT_ITEMS,
  MAX_OPENAI_RESPONSES_TOOL_CALL_ARGUMENT_BYTES,
} from "./stream.js";
import { normalizeOpenAIResponsesUsage } from "./usage.js";

const UTF8_ENCODER = new TextEncoder();
const BATCH_COMPLETION_WINDOW = "24h";
const OPENAI_RESPONSES_BATCH_AUTH_STRATEGIES: readonly ProviderAuthStrategyId[] =
  ["bearer"];
const RESPONSES_BATCH_STATUSES = [
  "completed",
  "incomplete",
  "failed",
  "cancelled",
  "expired",
] as const;
type ResponsesBatchStatus = (typeof RESPONSES_BATCH_STATUSES)[number];

export interface OpenAIResponsesBatchBuildContext {
  readonly capabilities?: CapabilityDescriptor;
  readonly adapterName?: string;
  readonly model: string;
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
 * Builds bounded Responses batch JSONL entirely in memory. Every item request
 * is preflighted through the shared Responses mapper with the profile model
 * injected and `stream` omitted; line and total byte limits fail closed with
 * path-named request issues before network I/O.
 */
export function buildOpenAIResponsesBatchJsonl(
  request: ProviderBatchRequest,
  context: OpenAIResponsesBatchBuildContext,
): Uint8Array {
  const capabilities = context.capabilities ?? OPENAI_RESPONSES_CAPABILITIES;
  preflightProviderBatchRequest(request, { capabilities });
  const preflightContext: OpenAIResponsesPreflightContext = {
    capabilities,
    adapterName: context.adapterName ?? OPENAI_RESPONSES_ADAPTER_ID,
  };
  const issues: ProviderValidationIssue[] = [];
  const lines: string[] = [];
  let totalBytes = 0;
  for (const [index, item] of request.items.entries()) {
    const fullRequest: ProviderRequest = {
      ...item.request,
      model: context.model,
    };
    try {
      preflightOpenAIResponsesRequest(fullRequest, preflightContext);
    } catch (error) {
      if (error instanceof ProviderRequestError) {
        issues.push(...prefixItemIssues(error, index));
        continue;
      }
      throw error;
    }
    const body = buildOpenAIResponsesRequestBody(
      fullRequest,
      {
        ...(preflightContext.adapterName !== undefined
          ? { adapterName: preflightContext.adapterName }
          : {}),
      },
      { includeStreamFields: false },
    );
    const line = JSON.stringify({
      custom_id: item.customId,
      method: "POST",
      url: OPENAI_RESPONSES_BATCH_ITEM_URL,
      body,
    });
    const lineBytes = UTF8_ENCODER.encode(line).byteLength;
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
  const bytes = UTF8_ENCODER.encode(`${lines.join("\n")}\n`);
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
  readonly routes: OpenAIResponsesRoutes;
  readonly headers: Record<string, string>;
  readonly knownSecrets: readonly string[];
  readonly transport: ProviderHttpTransport;
  readonly model: string;
  readonly connection: string;
}

function createBatchClient(
  context: ProviderAdapterOperationContext<OpenAIResponsesFields>,
): BatchClient {
  if (!OPENAI_RESPONSES_BATCH_AUTH_STRATEGIES.includes(context.auth.id)) {
    throw new ConfigError(
      `Adapter "${OPENAI_RESPONSES_ADAPTER_ID}" supports only ${OPENAI_RESPONSES_BATCH_AUTH_STRATEGIES.join(" or ")} auth.`,
    );
  }
  const capabilities = context.capabilities ?? OPENAI_RESPONSES_CAPABILITIES;
  if (!capabilities.batch) {
    throw new ProviderError(
      `The "${OPENAI_RESPONSES_ADAPTER_ID}" adapter does not support batch operations.`,
      {
        category: "unsupported_capability",
        retryable: false,
        provider: OPENAI_RESPONSES_ADAPTER_ID,
        connection: context.connectionName,
        model: context.model,
        attempt: context.attempt.attempt,
      },
    );
  }
  const credential = requireValidProviderCredential(context.credential);
  const connectionHeaders = requireValidProviderHeaders(context.headers, [
    ...OPENAI_RESPONSES_RESERVED_HEADERS,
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
    accept: "application/json",
  });
  const baseURL = requireValidProviderBaseURL(context.baseURL);
  const routes = createOpenAIResponsesRoutes(baseURL);
  const transport = new ProviderHttpTransport({
    ...(context.fetchImpl !== undefined
      ? { fetchImpl: context.fetchImpl }
      : {}),
    redirect: PROVIDER_REDIRECT_POLICY,
    provider: OPENAI_RESPONSES_ADAPTER_ID,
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
  context: ProviderAdapterOperationContext<OpenAIResponsesFields>,
  requestId?: string,
): ProviderTransportErrorMetadata {
  return {
    provider: OPENAI_RESPONSES_ADAPTER_ID,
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

function sanitizeNonEmpty(
  value: string,
  knownSecrets: readonly string[],
  maxLength: number,
): string | undefined {
  const sanitized = sanitizeBounded(value, knownSecrets, maxLength);
  return sanitized === "" ? undefined : sanitized;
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

/**
 * Parses one Responses batch job payload. Responses batch jobs share the
 * OpenAI Batch API job schema and normalized metadata shape.
 */
export function parseOpenAIResponsesBatchJob(
  payload: unknown,
  metadata: ProviderTransportErrorMetadata,
): ProviderBatchJob {
  return parseOpenAIBatchJob(payload, metadata);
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

async function readBatchJobResponse(
  client: BatchClient,
  context: ProviderAdapterOperationContext<OpenAIResponsesFields>,
  response: Awaited<ReturnType<ProviderHttpTransport["send"]>>,
): Promise<ProviderBatchJob> {
  const metadata = metadataFor(client, context, response.requestId);
  const payload = await client.transport.readJson<unknown>(
    response,
    context.attempt,
  );
  return parseOpenAIResponsesBatchJob(payload, metadata);
}

async function sendBatchJson(
  client: BatchClient,
  context: ProviderAdapterOperationContext<OpenAIResponsesFields>,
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

/** Uploads bounded JSONL and creates a Responses batch job. */
export async function submitOpenAIResponsesBatch(
  context: ProviderAdapterOperationContext<OpenAIResponsesFields>,
  request: ProviderBatchRequest,
): Promise<ProviderBatchJob> {
  const client = createBatchClient(context);
  const capabilities = context.capabilities ?? OPENAI_RESPONSES_CAPABILITIES;
  const jsonl = buildOpenAIResponsesBatchJsonl(request, {
    capabilities,
    adapterName: OPENAI_RESPONSES_ADAPTER_ID,
    model: context.model,
  });

  const boundary = `mini-agent-responses-batch-${randomUUID()}`;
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
      endpoint: OPENAI_RESPONSES_BATCH_ITEM_URL,
      completion_window: BATCH_COMPLETION_WINDOW,
    },
  });
  return readBatchJobResponse(client, context, createResponse);
}

/** Retrieves one Responses batch job by id. */
export async function getOpenAIResponsesBatch(
  context: ProviderAdapterOperationContext<OpenAIResponsesFields>,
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

/** Lists Responses batch jobs with bounded paging options. */
export async function listOpenAIResponsesBatches(
  context: ProviderAdapterOperationContext<OpenAIResponsesFields>,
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
    parseOpenAIResponsesBatchJob(entry, metadata),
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

/** Cancels one Responses batch job by id. */
export async function cancelOpenAIResponsesBatch(
  context: ProviderAdapterOperationContext<OpenAIResponsesFields>,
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

/** Downloads and parses one bounded Responses batch result JSONL file. */
export async function downloadOpenAIResponsesBatchResults(
  context: ProviderAdapterOperationContext<OpenAIResponsesFields>,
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
          'OpenAI Responses batch result downloads require a "file" result reference.',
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
  return parseOpenAIResponsesBatchResults(text, metadata);
}

/** Parses bounded Responses batch result JSONL into normalized results. */
export function parseOpenAIResponsesBatchResults(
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
      error: normalizeBatchError(
        entryError,
        { code: "batch_item_failed", message: "Batch item failed." },
        metadata,
      ),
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
      isJsonRecord(body) &&
      body.error !== undefined &&
      body.error !== null &&
      isJsonRecord(body.error)
        ? body.error
        : undefined;
    return {
      customId,
      status: "error",
      error: normalizeBatchError(
        source,
        { code: `http_${statusCode}`, message: "Batch item failed." },
        metadata,
      ),
    };
  }
  const body = response.body;
  if (!isJsonRecord(body)) {
    throw failProtocol(
      "Batch result success response contained an invalid body.",
      metadata,
    );
  }
  const normalized = normalizeResponsesBatchBody(body, metadata);
  if (normalized.kind === "error") {
    return { customId, status: "error", error: normalized.error };
  }
  return {
    customId,
    status: "succeeded",
    response: normalized.completion,
  };
}

function normalizeBatchError(
  raw: unknown,
  fallback: ProviderBatchJobError,
  metadata: ProviderTransportErrorMetadata,
): ProviderBatchJobError {
  const knownSecrets = metadata.knownSecrets ?? [];
  if (!isJsonRecord(raw)) {
    return { ...fallback };
  }
  let source = raw;
  if (
    raw.code === undefined &&
    raw.type === undefined &&
    raw.message === undefined &&
    isJsonRecord(raw.error)
  ) {
    source = raw.error;
  }
  const rawCode =
    typeof source.code === "string" && source.code !== ""
      ? source.code
      : typeof source.type === "string" && source.type !== ""
        ? source.type
        : undefined;
  const code =
    rawCode === undefined
      ? (fallback.code ?? "batch_item_failed")
      : (sanitizeNonEmpty(
          rawCode,
          knownSecrets,
          MAX_PROVIDER_ERROR_METADATA_LENGTH,
        ) ??
        fallback.code ??
        "batch_item_failed");
  const message =
    typeof source.message === "string" && source.message !== ""
      ? (sanitizeNonEmpty(
          source.message,
          knownSecrets,
          MAX_PROVIDER_ERROR_TEXT_LENGTH,
        ) ??
        fallback.message ??
        "Batch item failed.")
      : (fallback.message ?? "Batch item failed.");
  return { code, message };
}

function responseStatusFallback(
  status: ResponsesBatchStatus,
): ProviderBatchJobError {
  switch (status) {
    case "failed": {
      return { code: "batch_failed", message: "Batch item failed." };
    }
    case "cancelled": {
      return { code: "batch_cancelled", message: "Batch item was cancelled." };
    }
    case "expired": {
      return { code: "batch_expired", message: "Batch item expired." };
    }
    default: {
      return { code: "batch_item_failed", message: "Batch item failed." };
    }
  }
}

type NormalizedResponsesBatchBody =
  | { readonly kind: "succeeded"; readonly completion: ProviderCompletion }
  | { readonly kind: "error"; readonly error: ProviderBatchJobError };

function normalizeResponsesBatchBody(
  body: JsonRecord,
  metadata: ProviderTransportErrorMetadata,
): NormalizedResponsesBatchBody {
  const fail = (message: string): ProviderError =>
    failProtocol(message, metadata);
  const status = body.status;
  if (
    typeof status !== "string" ||
    !(RESPONSES_BATCH_STATUSES as readonly string[]).includes(status)
  ) {
    throw fail("Batch result response contained an invalid status.");
  }
  const batchStatus = status as ResponsesBatchStatus;
  if (
    batchStatus === "failed" ||
    batchStatus === "cancelled" ||
    batchStatus === "expired"
  ) {
    const rawError = body.error;
    if (
      rawError !== undefined &&
      rawError !== null &&
      !isJsonRecord(rawError)
    ) {
      throw fail("Batch result response contained a malformed error field.");
    }
    return {
      kind: "error",
      error: normalizeBatchError(
        rawError,
        responseStatusFallback(batchStatus),
        metadata,
      ),
    };
  }

  const output = body.output;
  if (!Array.isArray(output)) {
    throw fail("Batch result response must contain an output array.");
  }
  if (output.length > MAX_OPENAI_RESPONSES_OUTPUT_ITEMS) {
    throw fail(
      `Batch result response exceeded the maximum of ${MAX_OPENAI_RESPONSES_OUTPUT_ITEMS} output items.`,
    );
  }

  let text = "";
  const reasoningParts: string[] = [];
  let reasoningBytes = 0;
  const citations: Citation[] = [];
  const citationSeen = new Set<string>();
  const toolCalls: ToolCallPart[] = [];
  const callIds = new Set<string>();
  let hasFunctionCall = false;

  for (const rawItem of output) {
    if (!isJsonRecord(rawItem)) {
      throw fail("Batch result response contained an invalid output item.");
    }
    const itemType = rawItem.type;
    if (typeof itemType !== "string" || itemType === "") {
      throw fail(
        "Batch result response contained an invalid output item type.",
      );
    }
    switch (itemType) {
      case "message": {
        if (
          rawItem.role !== undefined &&
          rawItem.role !== null &&
          rawItem.role !== "assistant"
        ) {
          throw fail(
            "Batch result response contained an output message with an invalid role.",
          );
        }
        const content = rawItem.content;
        if (!Array.isArray(content)) {
          throw fail(
            "Batch result response output message must contain a content array.",
          );
        }
        if (content.length > MAX_OPENAI_RESPONSES_CONTENT_PARTS) {
          throw fail(
            `Batch result response exceeded the maximum of ${MAX_OPENAI_RESPONSES_CONTENT_PARTS} content parts per output item.`,
          );
        }
        for (const rawPart of content) {
          if (!isJsonRecord(rawPart)) {
            throw fail(
              "Batch result response contained an invalid output content part.",
            );
          }
          if (rawPart.type !== "output_text") {
            throw fail(
              "Batch result response contained an unsupported output content part type.",
            );
          }
          if (typeof rawPart.text !== "string") {
            throw fail(
              "Batch result response contained an invalid output text part.",
            );
          }
          text += rawPart.text;
          const remaining = MAX_CITATIONS_PER_MESSAGE - citations.length;
          if (remaining > 0) {
            citations.push(
              ...normalizeOpenAIResponsesAnnotations(rawPart.annotations, {
                limit: remaining,
                seen: citationSeen,
              }),
            );
          }
        }
        break;
      }
      case "reasoning": {
        const summary = rawItem.summary;
        if (summary === undefined || summary === null) {
          break;
        }
        if (!Array.isArray(summary)) {
          throw fail(
            "Batch result response contained an invalid reasoning summary field.",
          );
        }
        if (summary.length > MAX_OPENAI_RESPONSES_CONTENT_PARTS) {
          throw fail(
            `Batch result response exceeded the maximum of ${MAX_OPENAI_RESPONSES_CONTENT_PARTS} reasoning summary parts per output item.`,
          );
        }
        for (const rawPart of summary) {
          if (!isJsonRecord(rawPart)) {
            throw fail(
              "Batch result response contained an invalid reasoning summary part.",
            );
          }
          if (rawPart.type !== "summary_text") {
            throw fail(
              "Batch result response contained an unsupported reasoning summary part type.",
            );
          }
          if (typeof rawPart.text !== "string") {
            throw fail(
              "Batch result response contained an invalid reasoning summary part.",
            );
          }
          reasoningBytes += UTF8_ENCODER.encode(rawPart.text).byteLength;
          if (reasoningBytes > MAX_REASONING_MESSAGE_BYTES) {
            throw fail(
              `Batch result response reasoning exceeded the maximum of ${MAX_REASONING_MESSAGE_BYTES} bytes.`,
            );
          }
          reasoningParts.push(rawPart.text);
        }
        break;
      }
      case "function_call": {
        hasFunctionCall = true;
        const callId = rawItem.call_id;
        if (typeof callId !== "string" || callId.trim() === "") {
          throw fail(
            "Batch result response contained a function_call output item without a valid call_id.",
          );
        }
        const name = rawItem.name;
        if (typeof name !== "string" || name.trim() === "") {
          throw fail(
            "Batch result response contained a function_call output item without a valid name.",
          );
        }
        const rawArguments = rawItem.arguments;
        if (typeof rawArguments !== "string") {
          throw fail(
            "Batch result response contained an invalid function_call arguments field.",
          );
        }
        if (
          UTF8_ENCODER.encode(rawArguments).byteLength >
          MAX_OPENAI_RESPONSES_TOOL_CALL_ARGUMENT_BYTES
        ) {
          throw fail(
            `Batch result response exceeded the maximum tool call arguments of ${MAX_OPENAI_RESPONSES_TOOL_CALL_ARGUMENT_BYTES} bytes.`,
          );
        }
        try {
          parseOpenAIResponsesToolCallArguments(rawArguments);
        } catch {
          throw fail(
            "Batch result response function_call arguments were not a valid JSON object string.",
          );
        }
        if (callIds.has(callId)) {
          throw fail(
            "Batch result response contained duplicate function_call call_ids.",
          );
        }
        callIds.add(callId);
        toolCalls.push({
          type: "tool_call",
          id: callId,
          name,
          arguments: rawArguments,
        });
        break;
      }
      default: {
        throw fail(
          "Batch result response contained an unsupported output item type.",
        );
      }
    }
  }

  let finishReason: FinishReason;
  let rawFinishReason: string;
  if (batchStatus === "completed") {
    finishReason = hasFunctionCall ? "tool_calls" : "stop";
    rawFinishReason = "completed";
  } else {
    let reason: string | undefined;
    const details = body.incomplete_details;
    if (details !== undefined && details !== null) {
      if (!isJsonRecord(details)) {
        throw fail(
          "Batch result response contained an invalid incomplete_details field.",
        );
      }
      const rawReason = details.reason;
      if (rawReason !== undefined && rawReason !== null) {
        if (typeof rawReason !== "string") {
          throw fail(
            "Batch result response contained an invalid incomplete_details reason.",
          );
        }
        reason = rawReason;
      }
    }
    finishReason = mapOpenAIResponsesIncompleteReason(reason);
    rawFinishReason =
      reason !== undefined && reason.trim() !== "" ? reason : "incomplete";
  }
  const boundedRawFinishReason = boundRawFinishReason(rawFinishReason);

  let usage: Usage | undefined;
  if (body.usage !== undefined && body.usage !== null) {
    usage = normalizeOpenAIResponsesUsage(body.usage, fail);
  }

  const reasoning = reasoningParts.join("");
  return {
    kind: "succeeded",
    completion: {
      text,
      ...(reasoning !== "" ? { reasoning } : {}),
      ...(citations.length > 0 ? { citations } : {}),
      toolCalls,
      finishReason,
      ...(boundedRawFinishReason !== undefined
        ? { rawFinishReason: boundedRawFinishReason }
        : {}),
      ...(usage !== undefined ? { usage } : {}),
    },
  };
}
