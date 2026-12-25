import {
  type CapabilityDescriptor,
  type ProviderEmbeddingRequest,
  type ProviderEmbeddingResponse,
  type ProviderEmbeddingVector,
  type ProviderError,
  ProviderRequestError,
  type ProviderValidationIssue,
  type Usage,
  validateProviderEmbeddingRequest,
} from "@mini-agent/core";
import type { ProviderAdapterOperationContext } from "../adapters/types.js";
import {
  createProtocolError,
  type ProviderTransportErrorMetadata,
} from "../transport/errors.js";
import { GOOGLE_GEMINI_CAPABILITIES } from "./capabilities.js";
import { GOOGLE_GEMINI_ADAPTER_ID } from "./constants.js";
import {
  type GoogleGeminiFields,
  resolveGoogleGeminiConfig,
} from "./fields.js";
import { isJsonRecord, isNonNegativeSafeInteger } from "./json.js";
import {
  normalizeGoogleGeminiModelId,
  validateGoogleGeminiModelId,
} from "./models.js";
import { createGoogleGeminiHttpClient } from "./operation-client.js";

export const GOOGLE_GEMINI_MAX_EMBED_BATCH_SIZE = 100;

export interface GoogleGeminiEmbeddingPreflightOptions {
  readonly capabilities?: CapabilityDescriptor;
}

/**
 * Validates a Gemini embedding request before credentials or network I/O.
 * Core request bounds and capability gating apply, and the unsupported core
 * `user` field is rejected with a path-named issue.
 */
export function preflightGoogleGeminiEmbeddingRequest(
  request: unknown,
  options: GoogleGeminiEmbeddingPreflightOptions = {},
): ProviderEmbeddingRequest {
  const result = validateProviderEmbeddingRequest(request, {
    ...(options.capabilities !== undefined
      ? { capabilities: options.capabilities }
      : {}),
  });
  const issues: ProviderValidationIssue[] = result.ok ? [] : [...result.issues];
  if (
    isJsonRecord(request) &&
    request.user !== undefined &&
    !issues.some((issue) => issue.path === "user")
  ) {
    issues.push({
      path: "user",
      message: "Google Gemini embeddings do not support the user option.",
      code: "unsupported_capability",
    });
  }
  if (issues.length > 0) {
    throw new ProviderRequestError(issues);
  }
  return request as ProviderEmbeddingRequest;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) {
    return;
  }
  if (signal.reason !== undefined) {
    throw signal.reason;
  }
  throw new DOMException(
    "Google Gemini embedding request aborted.",
    "AbortError",
  );
}

function assertGoogleGeminiEmbeddingNotCancelled(
  request: ProviderEmbeddingRequest,
  context: ProviderAdapterOperationContext<GoogleGeminiFields>,
): void {
  throwIfAborted(request.signal);
  throwIfAborted(context.attempt.signal);
}

function buildEmbedContentRequest(
  modelResource: string,
  text: string,
  dimensions: number | undefined,
): Record<string, unknown> {
  return {
    model: modelResource,
    content: { parts: [{ text }] },
    ...(dimensions !== undefined ? { outputDimensionality: dimensions } : {}),
  };
}

function parseUsageMetadata(
  payload: Record<string, unknown>,
  fail: (message: string) => ProviderError,
): { readonly promptTokens: number; readonly totalTokens: number } | undefined {
  if (payload.usageMetadata === undefined) {
    return undefined;
  }
  const raw = payload.usageMetadata;
  if (!isJsonRecord(raw)) {
    throw fail(
      "Google Gemini embedding response contained an invalid usageMetadata field.",
    );
  }
  const promptTokens = raw.promptTokenCount;
  if (!isNonNegativeSafeInteger(promptTokens)) {
    throw fail(
      "Google Gemini embedding response contained an invalid promptTokenCount.",
    );
  }
  let totalTokens = promptTokens;
  if (raw.totalTokenCount !== undefined) {
    if (!isNonNegativeSafeInteger(raw.totalTokenCount)) {
      throw fail(
        "Google Gemini embedding response contained an invalid totalTokenCount.",
      );
    }
    totalTokens = raw.totalTokenCount;
  }
  return { promptTokens, totalTokens };
}

function parseEmbeddingVector(
  rawEmbedding: unknown,
  fail: (message: string) => ProviderError,
  expectedDimensions: number | undefined,
  expectedLength: number | undefined,
): number[] {
  if (!isJsonRecord(rawEmbedding)) {
    throw fail(
      "Google Gemini embedding response contained a malformed embedding entry.",
    );
  }
  const values = rawEmbedding.values;
  if (!Array.isArray(values) || values.length === 0) {
    throw fail(
      "Google Gemini embedding response contained an invalid embedding vector.",
    );
  }
  if (
    expectedDimensions !== undefined &&
    values.length !== expectedDimensions
  ) {
    throw fail(
      "Google Gemini embedding response vector length does not match requested dimensions.",
    );
  }
  if (expectedLength !== undefined && values.length !== expectedLength) {
    throw fail(
      "Google Gemini embedding response contained inconsistent vector lengths.",
    );
  }
  for (const value of values) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw fail(
        "Google Gemini embedding response contained a non-finite vector value.",
      );
    }
  }
  return values.map((value) => value as number);
}

export interface ParsedGoogleGeminiEmbeddingChunk {
  readonly vectors: readonly ProviderEmbeddingVector[];
  readonly vectorLength: number;
  readonly usage?: {
    readonly promptTokens: number;
    readonly totalTokens: number;
  };
}

function usageForChunks(
  chunks: readonly ParsedGoogleGeminiEmbeddingChunk[],
  metadata: ProviderTransportErrorMetadata,
): Usage | undefined {
  let promptTokens = 0;
  let totalTokens = 0;
  let found = false;
  for (const chunk of chunks) {
    if (chunk.usage === undefined) {
      continue;
    }
    found = true;
    const nextPrompt = promptTokens + chunk.usage.promptTokens;
    const nextTotal = totalTokens + chunk.usage.totalTokens;
    if (!Number.isSafeInteger(nextPrompt) || !Number.isSafeInteger(nextTotal)) {
      throw createProtocolError(
        "Google Gemini embedding usage total exceeds safe bounds.",
        metadata,
      );
    }
    promptTokens = nextPrompt;
    totalTokens = nextTotal;
  }
  if (!found) {
    return undefined;
  }
  return {
    inputTokens: promptTokens,
    outputTokens: 0,
    totalTokens,
    source: "provider",
  };
}

function parseSingleEmbedContentResponse(
  payload: unknown,
  dimensions: number | undefined,
  metadata: ProviderTransportErrorMetadata,
): ParsedGoogleGeminiEmbeddingChunk {
  const fail = (message: string): ProviderError =>
    createProtocolError(message, metadata);
  if (!isJsonRecord(payload)) {
    throw fail("Google Gemini embedding response must be a JSON object.");
  }
  const vector = parseEmbeddingVector(
    payload.embedding,
    fail,
    dimensions,
    undefined,
  );
  const usage = parseUsageMetadata(payload, fail);
  return {
    vectors: [{ index: 0, vector }],
    vectorLength: vector.length,
    ...(usage !== undefined ? { usage } : {}),
  };
}

function parseBatchEmbedContentsResponse(
  payload: unknown,
  expectedCount: number,
  startIndex: number,
  dimensions: number | undefined,
  expectedLength: number | undefined,
  metadata: ProviderTransportErrorMetadata,
): ParsedGoogleGeminiEmbeddingChunk {
  const fail = (message: string): ProviderError =>
    createProtocolError(message, metadata);
  if (!isJsonRecord(payload)) {
    throw fail("Google Gemini batch embedding response must be a JSON object.");
  }
  const rawEmbeddings = payload.embeddings;
  if (!Array.isArray(rawEmbeddings)) {
    throw fail(
      "Google Gemini batch embedding response is missing an embeddings array.",
    );
  }
  if (rawEmbeddings.length !== expectedCount) {
    throw fail(
      `Google Gemini batch embedding response returned ${rawEmbeddings.length} embeddings for ${expectedCount} inputs.`,
    );
  }
  const vectors: ProviderEmbeddingVector[] = [];
  let vectorLength = expectedLength;
  for (const [offset, rawEmbedding] of rawEmbeddings.entries()) {
    const vector = parseEmbeddingVector(
      rawEmbedding,
      fail,
      dimensions,
      vectorLength,
    );
    if (vectorLength === undefined) {
      vectorLength = vector.length;
    }
    vectors.push({ index: startIndex + offset, vector });
  }
  const usage = parseUsageMetadata(payload, fail);
  return {
    vectors,
    vectorLength: vectorLength ?? 0,
    ...(usage !== undefined ? { usage } : {}),
  };
}

function createEmbeddingMetadata(
  client: ReturnType<typeof createGoogleGeminiHttpClient>,
  context: ProviderAdapterOperationContext<GoogleGeminiFields>,
  requestId?: string,
): ProviderTransportErrorMetadata {
  return {
    provider: GOOGLE_GEMINI_ADAPTER_ID,
    connection: client.connectionName,
    model: context.model,
    attempt: context.attempt.attempt,
    ...(requestId !== undefined ? { requestId } : {}),
    knownSecrets: client.knownSecrets,
  };
}

/**
 * Embeds text inputs through Gemini `embedContent` (single string) or
 * sequential `batchEmbedContents` chunks of at most 100 requests (arrays).
 * Request/capability preflight runs before credential or network I/O; malformed
 * responses fail closed as sanitized protocol errors.
 */
export async function embedGoogleGemini(
  context: ProviderAdapterOperationContext<GoogleGeminiFields>,
  request: ProviderEmbeddingRequest,
): Promise<ProviderEmbeddingResponse> {
  const capabilities = context.capabilities ?? GOOGLE_GEMINI_CAPABILITIES;
  preflightGoogleGeminiEmbeddingRequest(request, { capabilities });
  const modelIssues = validateGoogleGeminiModelId(context.model);
  if (modelIssues.length > 0) {
    throw new ProviderRequestError(modelIssues);
  }
  assertGoogleGeminiEmbeddingNotCancelled(request, context);
  const normalizedModel = normalizeGoogleGeminiModelId(context.model);
  if (normalizedModel === undefined) {
    throw new ProviderRequestError(validateGoogleGeminiModelId(context.model));
  }
  const config = resolveGoogleGeminiConfig(context.fields);
  const client = createGoogleGeminiHttpClient(
    {
      connectionName: context.connectionName,
      baseURL: context.baseURL,
      headers: context.headers,
      auth: context.auth,
      credential: context.credential,
      apiVersion: config.apiVersion,
      provider: GOOGLE_GEMINI_ADAPTER_ID,
      ...(context.fetchImpl !== undefined
        ? { fetchImpl: context.fetchImpl }
        : {}),
      ...(context.now !== undefined ? { now: context.now } : {}),
    },
    { contentType: "application/json", accept: "application/json" },
  );
  const modelResource = `models/${normalizedModel}`;

  if (typeof request.input === "string") {
    assertGoogleGeminiEmbeddingNotCancelled(request, context);
    const response = await client.transport.send(
      {
        url: client.routes.embedContent(normalizedModel),
        method: "POST",
        headers: client.headers,
        body: JSON.stringify(
          buildEmbedContentRequest(
            modelResource,
            request.input,
            request.dimensions,
          ),
        ),
        model: context.model,
      },
      context.attempt,
    );
    const metadata = createEmbeddingMetadata(
      client,
      context,
      response.requestId,
    );
    const payload = await client.transport.readJson<unknown>(
      response,
      context.attempt,
    );
    const parsed = parseSingleEmbedContentResponse(
      payload,
      request.dimensions,
      metadata,
    );
    return {
      embeddings: parsed.vectors,
      ...(parsed.usage !== undefined
        ? {
            usage: {
              inputTokens: parsed.usage.promptTokens,
              outputTokens: 0,
              totalTokens: parsed.usage.totalTokens,
              source: "provider",
            },
          }
        : {}),
    };
  }

  const inputs = [...request.input];
  const chunks: ParsedGoogleGeminiEmbeddingChunk[] = [];
  let vectorLength: number | undefined;
  let startIndex = 0;
  for (
    let offset = 0;
    offset < inputs.length;
    offset += GOOGLE_GEMINI_MAX_EMBED_BATCH_SIZE
  ) {
    assertGoogleGeminiEmbeddingNotCancelled(request, context);
    const chunk = inputs.slice(
      offset,
      offset + GOOGLE_GEMINI_MAX_EMBED_BATCH_SIZE,
    );
    const requestObjects = chunk.map((text) =>
      buildEmbedContentRequest(modelResource, text, request.dimensions),
    );
    const response = await client.transport.send(
      {
        url: client.routes.batchEmbedContents(normalizedModel),
        method: "POST",
        headers: client.headers,
        body: JSON.stringify({ requests: requestObjects }),
        model: context.model,
      },
      context.attempt,
    );
    const metadata = createEmbeddingMetadata(
      client,
      context,
      response.requestId,
    );
    const payload = await client.transport.readJson<unknown>(
      response,
      context.attempt,
    );
    const parsed = parseBatchEmbedContentsResponse(
      payload,
      chunk.length,
      startIndex,
      request.dimensions,
      vectorLength,
      metadata,
    );
    if (vectorLength === undefined) {
      vectorLength = parsed.vectorLength;
    }
    chunks.push(parsed);
    startIndex += chunk.length;
  }
  const embeddings = chunks.flatMap((chunk) => [...chunk.vectors]);
  const usage = usageForChunks(
    chunks,
    createEmbeddingMetadata(client, context),
  );
  return {
    embeddings,
    ...(usage !== undefined ? { usage } : {}),
  };
}
