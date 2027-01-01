import {
  ConfigError,
  isProviderErrorCategory,
  type ProviderErrorCategory,
  providerErrorCategoryFromStatus,
  sanitizeProviderErrorUrl,
} from "@mini-agent/core";
import type { ProviderAttemptContext } from "../attempt.js";
import {
  createFetchError,
  createHttpStatusError,
  extractRequestId,
  type ProviderTransportErrorMetadata,
  parseRetryAfterHeader,
  sanitizeAndBoundRequestId,
} from "./errors.js";
import { readProviderJsonStream } from "./json.js";
import {
  type ProviderTransportLimits,
  resolveProviderTransportLimits,
} from "./limits.js";
import { type ProviderSseEvent, parseProviderSseStream } from "./sse.js";
import {
  abortReason,
  cancelReader,
  concatBytes,
  type ProviderStreamParseOptions,
  readChunkWithAbort,
  releaseReader,
  throwIfAborted,
} from "./streams.js";
import {
  type ProviderTextParseOptions,
  readProviderTextStream,
} from "./text.js";

/** Shared transport redirects are always manual (3xx fails closed). */
export type ProviderRedirectMode = "manual";

/** Bounded error-response context passed to an error-hint parser. */
export interface ProviderHttpErrorHintInput {
  status: number;
  errorText: string;
}

/** Provider-neutral retry and classification hints for an HTTP error. */
export interface ProviderHttpErrorHint {
  retryAfterMs?: number;
  category?: ProviderErrorCategory;
}

/**
 * Extracts bounded retry and classification hints from a provider error body.
 * Invalid or malformed fields are ignored by the transport.
 */
export type ProviderHttpErrorHintParser = (
  input: ProviderHttpErrorHintInput,
) => ProviderHttpErrorHint | undefined;

export interface ProviderHttpTransportOptions {
  /** Fetch implementation; defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Manual-only; any non-`"manual"` runtime value is rejected. */
  redirect?: ProviderRedirectMode;
  /** Per-transport limit overrides merged onto production defaults. */
  limits?: Partial<ProviderTransportLimits>;
  /** Exact secret values redacted from every error and cause. */
  knownSecrets?: readonly string[];
  provider?: string;
  connection?: string;
  /** Default model metadata used when a request omits `model`. */
  model?: string;
  /** Wall clock used for HTTP-date `Retry-After` headers. */
  now?: () => number;
  /**
   * Optional provider-neutral parser that derives retry metadata and
   * classification from non-redirect HTTP error responses. It receives the
   * status and error body text bounded by `maxErrorBodyBytes`. Valid hints
   * take precedence over the `Retry-After` header and status classification;
   * throwing parsers and malformed results are ignored.
   */
  errorHint?: ProviderHttpErrorHintParser;
}

export interface ProviderHttpRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  /** Overrides the transport default model metadata for this request. */
  readonly model?: string;
}

/** Handle for a successful (2xx) HTTP response returned by the transport. */
export interface ProviderHttpResponse {
  readonly status: number;
  readonly headers: Headers;
  /** Sanitized request URL (no userinfo, query, or fragment) for diagnostics. */
  readonly url: string;
  readonly model?: string;
  /** Sanitized, bounded request id from common response headers. */
  readonly requestId?: string;
  readonly body: ReadableStream<Uint8Array> | null;
}

const REDIRECT_LOWER_BOUND = 300;
const REDIRECT_UPPER_BOUND = 400;
const SUCCESS_LOWER_BOUND = 200;
const SUCCESS_UPPER_BOUND = 300;

/**
 * Shared single-attempt HTTP transport for provider adapters.
 *
 * `send` performs one fetch (manual redirects by default), reports response
 * start as soon as headers arrive, and turns 3xx/non-2xx responses into
 * sanitized `ProviderError`s using at most `maxErrorBodyBytes` of body text
 * for classification only. Successful responses are read through
 * {@link readJson} or {@link streamSse}, which report activity for every
 * network chunk and cancel readers on abort, oversize, error, or early return.
 */
export class ProviderHttpTransport {
  readonly limits: ProviderTransportLimits;
  readonly redirect: ProviderRedirectMode;

  private readonly fetchImpl: typeof fetch;
  private readonly knownSecrets: readonly string[];
  private readonly provider: string | undefined;
  private readonly connection: string | undefined;
  private readonly defaultModel: string | undefined;
  private readonly now: () => number;
  private readonly errorHint: ProviderHttpErrorHintParser | undefined;

  constructor(options: ProviderHttpTransportOptions = {}) {
    this.fetchImpl =
      options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    if (options.redirect !== undefined && options.redirect !== "manual") {
      throw new ConfigError(
        'Provider transport redirect mode is fixed to "manual".',
      );
    }
    this.redirect = "manual";
    this.limits = resolveProviderTransportLimits(options.limits);
    this.knownSecrets = options.knownSecrets ?? [];
    this.provider = options.provider;
    this.connection = options.connection;
    this.defaultModel = options.model;
    this.now = options.now ?? Date.now;
    this.errorHint = options.errorHint;
  }

  /**
   * Sends one HTTP request attempt. Reports response start when fetch
   * resolves (before status/body handling), cancels bodies on 3xx, and
   * classifies non-2xx responses with bounded, body-free errors.
   */
  async send(
    request: ProviderHttpRequest,
    context: ProviderAttemptContext,
  ): Promise<ProviderHttpResponse> {
    const { signal } = context;
    if (signal.aborted) {
      throw abortReason(signal);
    }

    const model = request.model ?? this.defaultModel;
    const sanitizedUrl = sanitizeProviderErrorUrl(request.url, {
      knownSecrets: this.knownSecrets,
    });
    const fetchMetadata = this.metadataFor(context, { model });

    const init: RequestInit = {
      ...(request.method !== undefined ? { method: request.method } : {}),
      ...(request.headers !== undefined
        ? { headers: { ...request.headers } }
        : {}),
      ...(request.body !== undefined ? { body: request.body } : {}),
      redirect: this.redirect,
      signal,
    };

    const fetchImpl = this.fetchImpl;
    let response: Response;
    try {
      response = await fetchImpl(request.url, init);
    } catch (error) {
      if (signal.aborted) {
        throw abortReason(signal);
      }
      throw createFetchError(error, sanitizedUrl, fetchMetadata);
    }

    // Headers have arrived: report response start and the sanitized request id
    // before any status or body handling, even if the signal raced with fetch.
    context.reportResponseStart();
    const rawRequestId = extractRequestId(response.headers);
    const requestId =
      rawRequestId === undefined
        ? undefined
        : sanitizeAndBoundRequestId(rawRequestId, this.knownSecrets);
    if (requestId !== undefined) {
      context.reportRequestId?.(requestId);
    }
    if (signal.aborted) {
      await cancelResponseBody(response.body);
      throw abortReason(signal);
    }

    const status = response.status;
    const responseMetadata = this.metadataFor(context, { model, requestId });

    if (status >= REDIRECT_LOWER_BOUND && status < REDIRECT_UPPER_BOUND) {
      await cancelResponseBody(response.body);
      throwIfAborted(signal);
      throw createHttpStatusError({
        status,
        category: "protocol",
        metadata: responseMetadata,
      });
    }

    if (status >= SUCCESS_LOWER_BOUND && status < SUCCESS_UPPER_BOUND) {
      return {
        status,
        headers: response.headers,
        url: sanitizedUrl,
        ...(model !== undefined ? { model } : {}),
        ...(requestId !== undefined ? { requestId } : {}),
        body: response.body,
      };
    }

    const errorText = await readErrorBodyText(
      response.body,
      context,
      this.limits.maxErrorBodyBytes,
    );
    throwIfAborted(signal);
    const hint =
      this.errorHint === undefined
        ? undefined
        : extractErrorHint(this.errorHint, { status, errorText });
    const category =
      hint?.category ?? providerErrorCategoryFromStatus(status, errorText);
    const retryAfterMs =
      hint?.retryAfterMs ??
      parseRetryAfterHeader(response.headers.get("retry-after"), this.now);
    throw createHttpStatusError({
      status,
      category,
      metadata: responseMetadata,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
  }

  /** Reads a successful response body as JSON within transport bounds. */
  async readJson<T = unknown>(
    response: ProviderHttpResponse,
    context: ProviderAttemptContext,
  ): Promise<T> {
    return readProviderJsonStream<T>(
      response.body,
      this.streamOptions(response, context),
    );
  }

  /** Reads a successful response body as bounded UTF-8 text. */
  async readText(
    response: ProviderHttpResponse,
    context: ProviderAttemptContext,
    options: { readonly maxBytes?: number } = {},
  ): Promise<string> {
    const parseOptions: ProviderTextParseOptions = {
      ...this.streamOptions(response, context),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    };
    return readProviderTextStream(response.body, parseOptions);
  }

  /** Parses a successful response body as an incremental SSE event stream. */
  streamSse(
    response: ProviderHttpResponse,
    context: ProviderAttemptContext,
  ): AsyncGenerator<ProviderSseEvent, void, unknown> {
    return parseProviderSseStream(
      response.body,
      this.streamOptions(response, context),
    );
  }

  /** Cancels and releases a response body that will not be consumed. */
  async cancel(response: ProviderHttpResponse): Promise<void> {
    await cancelResponseBody(response.body);
  }

  private metadataFor(
    context: ProviderAttemptContext,
    fields: { model?: string; requestId?: string } = {},
  ): ProviderTransportErrorMetadata {
    const model = fields.model ?? this.defaultModel;
    return {
      ...(this.provider !== undefined ? { provider: this.provider } : {}),
      ...(this.connection !== undefined ? { connection: this.connection } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(fields.requestId !== undefined
        ? { requestId: fields.requestId }
        : {}),
      attempt: context.attempt,
      knownSecrets: this.knownSecrets,
    };
  }

  private streamOptions(
    response: ProviderHttpResponse,
    context: ProviderAttemptContext,
  ): ProviderStreamParseOptions {
    return {
      ...this.metadataFor(context, {
        model: response.model,
        requestId: response.requestId,
      }),
      limits: this.limits,
      signal: context.signal,
      onActivity: () => {
        context.reportActivity();
      },
    };
  }
}

function extractErrorHint(
  parser: ProviderHttpErrorHintParser,
  input: ProviderHttpErrorHintInput,
): ProviderHttpErrorHint {
  let raw: unknown;
  try {
    raw = parser(input);
  } catch {
    return {};
  }
  try {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return {};
    }
  } catch {
    return {};
  }

  const retryAfterMs = readOwnHintField(
    raw,
    "retryAfterMs",
    isValidRetryAfterMs,
  );
  const category = readOwnHintField(raw, "category", isProviderErrorCategory);

  return {
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(category !== undefined ? { category } : {}),
  };
}

function readOwnHintField<T>(
  raw: object,
  key: string,
  guard: (value: unknown) => value is T,
): T | undefined {
  try {
    if (!Object.hasOwn(raw, key)) {
      return undefined;
    }
    const value = (raw as Record<string, unknown>)[key];
    return guard(value) ? value : undefined;
  } catch {
    // A throwing or malformed getter only drops this field.
    return undefined;
  }
}

function isValidRetryAfterMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

async function cancelResponseBody(
  body: ReadableStream<Uint8Array> | null,
): Promise<void> {
  if (body === null) {
    return;
  }
  try {
    await body.cancel();
  } catch {
    // The body may already be locked, closed, or errored.
  }
}

async function readErrorBodyText(
  body: ReadableStream<Uint8Array> | null,
  context: ProviderAttemptContext,
  maxBytes: number,
): Promise<string> {
  if (body === null) {
    return "";
  }
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = body.getReader();
  } catch {
    if (context.signal.aborted) {
      throw abortReason(context.signal);
    }
    return "";
  }
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let done = false;

  try {
    while (totalBytes < maxBytes) {
      throwIfAborted(context.signal);
      const result = await readChunkWithAbort(reader, context.signal);
      if (result.done) {
        done = true;
        break;
      }
      const chunk = result.value;
      context.reportActivity();
      if (chunk.byteLength === 0) {
        continue;
      }
      const remaining = maxBytes - totalBytes;
      const piece =
        chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      chunks.push(piece);
      totalBytes += piece.byteLength;
    }
  } catch {
    if (context.signal.aborted) {
      throw abortReason(context.signal);
    }
    // Error-body read failures never mask the HTTP status classification.
  } finally {
    if (done) {
      releaseReader(reader);
    } else {
      await cancelReader(
        reader,
        context.signal.aborted ? abortReason(context.signal) : undefined,
      );
    }
  }

  if (totalBytes === 0) {
    return "";
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(
    concatBytes(chunks, totalBytes),
  );
}
