import {
  type ProviderEmbeddingRequest,
  type ProviderEmbeddingResponse,
  type ProviderEmbeddingVector,
  type ProviderError,
  preflightProviderEmbeddingRequest,
  type Usage,
} from "@mini-agent/core";
import {
  requireValidProviderBaseURL,
  requireValidProviderCredential,
  requireValidProviderHeaders,
} from "../adapters/resolution.js";
import {
  mergeProviderRequestHeaders,
  PROVIDER_REDIRECT_POLICY,
} from "../adapters/security.js";
import type { ProviderAdapterOperationContext } from "../adapters/types.js";
import {
  createProtocolError,
  type ProviderTransportErrorMetadata,
} from "../transport/errors.js";
import { ProviderHttpTransport } from "../transport/index.js";
import { OPENAI_COMPATIBLE_ADAPTER_ID } from "./constants.js";
import type { OpenAICompatibleFields } from "./fields.js";
import { resolveOpenAICompatibleConfig } from "./fields.js";
import {
  createOpenAICompatibleRoutes,
  preflightAzureDeploymentName,
} from "./routes.js";
import {
  isJsonRecord,
  isNonNegativeSafeInteger,
  type JsonRecord,
} from "./usage.js";

export function resolveEmbeddingRequestInputCount(
  input: ProviderEmbeddingRequest["input"],
): number {
  return typeof input === "string" ? 1 : input.length;
}

export async function embedOpenAICompatible(
  context: ProviderAdapterOperationContext<OpenAICompatibleFields>,
  request: ProviderEmbeddingRequest,
): Promise<ProviderEmbeddingResponse> {
  const config = resolveOpenAICompatibleConfig(context.fields);
  const capabilities = config.dialect.createCapabilities(config.variant);
  preflightProviderEmbeddingRequest(request, { capabilities });
  if (config.variant === "azure") {
    preflightAzureDeploymentName(context.model);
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
    "content-type": "application/json",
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

  const input = request.input;
  const body: Record<string, unknown> = {
    model: context.model,
    input: Array.isArray(input) ? [...input] : input,
    encoding_format: "float",
  };
  if (request.dimensions !== undefined) {
    body.dimensions = request.dimensions;
  }
  if (request.user !== undefined) {
    body.user = request.user;
  }

  const response = await transport.send(
    {
      url: routes.embeddings(context.model),
      method: "POST",
      headers,
      body: JSON.stringify(body),
      model: context.model,
    },
    context.attempt,
  );
  const metadata: ProviderTransportErrorMetadata = {
    provider: OPENAI_COMPATIBLE_ADAPTER_ID,
    connection: context.connectionName,
    model: context.model,
    attempt: context.attempt.attempt,
    ...(response.requestId !== undefined
      ? { requestId: response.requestId }
      : {}),
    knownSecrets,
  };
  const payload = await transport.readJson<unknown>(response, context.attempt);
  return parseEmbeddingResponse(payload, {
    expectedCount: resolveEmbeddingRequestInputCount(request.input),
    model: context.model,
    ...(request.dimensions !== undefined
      ? { dimensions: request.dimensions }
      : {}),
    metadata,
  });
}

export interface ParseEmbeddingResponseOptions {
  readonly expectedCount: number;
  readonly model: string;
  readonly dimensions?: number;
  readonly metadata: ProviderTransportErrorMetadata;
}

/**
 * Strictly validates an OpenAI `/embeddings` response payload: entry count and
 * indices, finite equal-length float vectors, requested dimensions, and
 * optional provider usage. Malformed payloads fail as sanitized non-retryable
 * protocol errors. Shared by OpenAI-compatible and OpenAI Responses adapters.
 */
export function parseEmbeddingResponse(
  payload: unknown,
  options: ParseEmbeddingResponseOptions,
): ProviderEmbeddingResponse {
  const fail = (message: string): ProviderError =>
    createProtocolError(message, options.metadata);
  if (!isJsonRecord(payload)) {
    throw fail("Provider embeddings response must be a JSON object.");
  }
  const data = payload.data;
  if (!Array.isArray(data)) {
    throw fail("Provider embeddings response is missing a data array.");
  }
  if (data.length !== options.expectedCount) {
    throw fail(
      `Provider embeddings response returned ${data.length} entries for ${options.expectedCount} inputs.`,
    );
  }

  const vectors: ProviderEmbeddingVector[] = [];
  const seenIndices = new Set<number>();
  let expectedLength: number | undefined;
  for (const rawEntry of data) {
    if (!isJsonRecord(rawEntry)) {
      throw fail("Provider embeddings response contained a malformed entry.");
    }
    const index = rawEntry.index;
    if (
      !isNonNegativeSafeInteger(index) ||
      index >= options.expectedCount ||
      seenIndices.has(index)
    ) {
      throw fail("Provider embeddings response contained an invalid index.");
    }
    seenIndices.add(index);
    const rawVector = rawEntry.embedding;
    if (!Array.isArray(rawVector) || rawVector.length === 0) {
      throw fail(
        "Provider embeddings response contained an invalid embedding vector.",
      );
    }
    if (expectedLength === undefined) {
      expectedLength = rawVector.length;
    } else if (rawVector.length !== expectedLength) {
      throw fail(
        "Provider embeddings response contained inconsistent vector lengths.",
      );
    }
    if (
      options.dimensions !== undefined &&
      rawVector.length !== options.dimensions
    ) {
      throw fail(
        "Provider embeddings response vector length does not match requested dimensions.",
      );
    }
    for (const value of rawVector) {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw fail(
          "Provider embeddings response contained a non-finite vector value.",
        );
      }
    }
    vectors.push({
      index,
      vector: rawVector as number[],
    });
  }
  vectors.sort((left, right) => left.index - right.index);

  let usage: Usage | undefined;
  if (payload.usage !== undefined && payload.usage !== null) {
    if (!isJsonRecord(payload.usage)) {
      throw fail(
        "Provider embeddings response contained an invalid usage field.",
      );
    }
    usage = normalizeEmbeddingUsage(payload.usage, fail);
  }

  if (
    payload.model !== undefined &&
    payload.model !== null &&
    typeof payload.model !== "string"
  ) {
    throw fail(
      "Provider embeddings response contained an invalid model field.",
    );
  }
  const model =
    typeof payload.model === "string" && payload.model !== ""
      ? payload.model
      : options.model;
  return {
    embeddings: vectors,
    model,
    ...(usage !== undefined ? { usage } : {}),
  };
}

function normalizeEmbeddingUsage(
  raw: JsonRecord,
  fail: (message: string) => ProviderError,
): Usage {
  const promptTokens = raw.prompt_tokens;
  if (!isNonNegativeSafeInteger(promptTokens)) {
    throw fail(
      "Provider embeddings response contained an invalid prompt_tokens.",
    );
  }
  let totalTokens = promptTokens;
  if (raw.total_tokens !== undefined && raw.total_tokens !== null) {
    if (!isNonNegativeSafeInteger(raw.total_tokens)) {
      throw fail(
        "Provider embeddings response contained an invalid total_tokens.",
      );
    }
    totalTokens = raw.total_tokens;
  }
  return {
    inputTokens: promptTokens,
    outputTokens: 0,
    totalTokens,
    source: "provider",
  };
}
