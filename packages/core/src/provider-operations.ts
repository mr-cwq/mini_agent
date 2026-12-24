import type { FinishReason } from "./events.js";
import {
  MAX_PROVIDER_BATCH_CUSTOM_ID_LENGTH,
  MAX_PROVIDER_BATCH_ID_LENGTH,
  MAX_PROVIDER_BATCH_ITEMS,
  MAX_PROVIDER_BATCH_JSONL_BYTES,
  MAX_PROVIDER_BATCH_LINE_BYTES,
  MAX_PROVIDER_BATCH_LIST_CURSOR_LENGTH,
  MAX_PROVIDER_BATCH_LIST_LIMIT,
  MAX_PROVIDER_BATCH_RESULT_BYTES,
  MAX_PROVIDER_EMBEDDING_INPUTS,
  MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES,
  MAX_PROVIDER_EMBEDDING_USER_LENGTH,
} from "./limits.js";
import {
  type ProviderRequest,
  ProviderRequestError,
  type ProviderValidationIssue,
  validateProviderRequest,
} from "./provider.js";
import type { CapabilityDescriptor } from "./provider-schemas.js";
import type { Citation, ToolCallPart, Usage, UsageSource } from "./types.js";

export {
  MAX_PROVIDER_BATCH_CUSTOM_ID_LENGTH,
  MAX_PROVIDER_BATCH_ID_LENGTH,
  MAX_PROVIDER_BATCH_ITEMS,
  MAX_PROVIDER_BATCH_JSONL_BYTES,
  MAX_PROVIDER_BATCH_LINE_BYTES,
  MAX_PROVIDER_BATCH_LIST_CURSOR_LENGTH,
  MAX_PROVIDER_BATCH_LIST_LIMIT,
  MAX_PROVIDER_BATCH_RESULT_BYTES,
  MAX_PROVIDER_EMBEDDING_INPUTS,
  MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES,
  MAX_PROVIDER_EMBEDDING_USER_LENGTH,
};

export interface ProviderEmbeddingRequest {
  /** Non-empty string or non-empty list of non-empty strings. */
  readonly input: string | readonly string[];
  readonly dimensions?: number;
  readonly user?: string;
  readonly signal?: AbortSignal;
}

export interface ProviderEmbeddingVector {
  readonly index: number;
  readonly vector: readonly number[];
}

export interface ProviderEmbeddingResponse {
  readonly embeddings: readonly ProviderEmbeddingVector[];
  readonly model?: string;
  readonly usage?: Usage;
}

export type ProviderTokenCountRequest = Pick<
  ProviderRequest,
  "model" | "system" | "messages" | "tools"
> & {
  /** Optional caller cancellation linked into the shared operation attempt. */
  readonly signal?: AbortSignal;
};

export interface ProviderTokenCountResult {
  readonly inputTokens: number;
  readonly source: UsageSource;
}

export const PROVIDER_BATCH_JOB_STATUSES = [
  "validating",
  "in_progress",
  "finalizing",
  "completed",
  "expired",
  "cancelling",
  "cancelled",
  "failed",
] as const;

export type ProviderBatchJobStatus =
  (typeof PROVIDER_BATCH_JOB_STATUSES)[number];

export const PROVIDER_BATCH_RESULT_REF_KINDS = ["file", "batch"] as const;

export type ProviderBatchResultRefKind =
  (typeof PROVIDER_BATCH_RESULT_REF_KINDS)[number];

/** Provider-neutral reference to batch results stored by file or batch id. */
export interface ProviderBatchResultRef {
  readonly kind: ProviderBatchResultRefKind;
  readonly id: string;
}

export type ProviderBatchItemRequest = Omit<
  ProviderRequest,
  "model" | "signal"
>;

export interface ProviderBatchItem {
  readonly customId: string;
  readonly request: ProviderBatchItemRequest;
}

export interface ProviderBatchRequest {
  readonly items: readonly ProviderBatchItem[];
  readonly signal?: AbortSignal;
}

export interface ProviderBatchListRequest {
  readonly limit?: number;
  readonly after?: string;
  readonly cursor?: string;
  readonly signal?: AbortSignal;
}

export interface ProviderBatchJobRequestCounts {
  readonly total: number;
  readonly completed: number;
  readonly failed: number;
  readonly processing?: number;
  readonly cancelled?: number;
  readonly expired?: number;
}

export interface ProviderBatchJobError {
  readonly code?: string;
  readonly message?: string;
}

export interface ProviderBatchJob {
  readonly id: string;
  readonly status: ProviderBatchJobStatus;
  readonly inputFileId?: string;
  readonly outputFileId?: string;
  readonly errorFileId?: string;
  readonly createdAt?: number;
  readonly completedAt?: number;
  readonly expiresAt?: number;
  readonly cancellingAt?: number;
  readonly failedAt?: number;
  readonly requestCounts?: ProviderBatchJobRequestCounts;
  readonly error?: ProviderBatchJobError;
}

export interface ProviderBatchListResponse {
  readonly jobs: readonly ProviderBatchJob[];
  readonly hasMore?: boolean;
  readonly firstId?: string;
  readonly lastId?: string;
  readonly nextCursor?: string;
}

export interface ProviderCompletion {
  readonly text: string;
  readonly reasoning?: string;
  readonly citations?: readonly Citation[];
  readonly toolCalls: readonly ToolCallPart[];
  readonly finishReason: FinishReason | null;
  readonly rawFinishReason?: string;
  readonly usage?: Usage;
}

export interface ProviderBatchResultSuccess {
  readonly customId: string;
  readonly status: "succeeded";
  readonly response: ProviderCompletion;
}

export interface ProviderBatchResultError {
  readonly customId: string;
  readonly status: "error";
  readonly error: ProviderBatchJobError;
}

export type ProviderBatchResult =
  ProviderBatchResultSuccess | ProviderBatchResultError;

export interface ProviderBatchResults {
  readonly results: readonly ProviderBatchResult[];
}

export interface ProviderEmbeddingValidationResult {
  readonly ok: boolean;
  readonly issues: readonly ProviderValidationIssue[];
}

const EMBEDDING_REQUEST_KEYS = new Set([
  "input",
  "dimensions",
  "user",
  "signal",
]);

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      return true;
    }
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates a normalized embedding request before any provider I/O. Rejects
 * empty inputs, more than 2048 inputs, more than 4 MiB of UTF-8 input, invalid
 * options, and requests against a capability descriptor without embeddings.
 */
export function validateProviderEmbeddingRequest(
  request: unknown,
  options: {
    readonly capabilities?: CapabilityDescriptor;
  } = {},
): ProviderEmbeddingValidationResult {
  const issues: ProviderValidationIssue[] = [];
  const issue = (path: string, message: string, code = "invalid_request") => {
    issues.push({ path, message, code });
  };

  if (!isRecord(request)) {
    issue("request", "Embedding request must be an object.");
    return { ok: false, issues };
  }
  for (const key of Object.keys(request)) {
    if (!EMBEDDING_REQUEST_KEYS.has(key)) {
      issue(key, `Unrecognized embedding request option "${key}".`);
    }
  }

  const input = request.input;
  if (typeof input === "string") {
    if (input.length === 0) {
      issue("input", "Embedding input must not be empty.");
    } else if (
      Buffer.byteLength(input, "utf8") >
      MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES
    ) {
      issue(
        "input",
        `Embedding input must not exceed ${MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES} bytes.`,
      );
    }
  } else if (Array.isArray(input)) {
    if (input.length === 0) {
      issue("input", "Embedding input array must not be empty.");
    } else if (input.length > MAX_PROVIDER_EMBEDDING_INPUTS) {
      issue(
        "input",
        `Embedding input must contain at most ${MAX_PROVIDER_EMBEDDING_INPUTS} entries.`,
      );
    } else {
      let totalBytes = 0;
      for (const [index, entry] of input.entries()) {
        if (typeof entry !== "string") {
          issue(`input[${index}]`, "Embedding input entries must be strings.");
          continue;
        }
        if (entry.length === 0) {
          issue(
            `input[${index}]`,
            "Embedding input entries must not be empty.",
          );
          continue;
        }
        totalBytes += Buffer.byteLength(entry, "utf8");
      }
      if (totalBytes > MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES) {
        issue(
          "input",
          `Embedding input must not exceed ${MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES} bytes.`,
        );
      }
    }
  } else {
    issue("input", "Embedding input must be a string or an array of strings.");
  }

  if (request.dimensions !== undefined) {
    if (
      typeof request.dimensions !== "number" ||
      !Number.isSafeInteger(request.dimensions) ||
      request.dimensions <= 0
    ) {
      issue(
        "dimensions",
        "Embedding dimensions must be a positive safe integer.",
      );
    }
  }

  if (request.user !== undefined) {
    if (
      typeof request.user !== "string" ||
      request.user.length === 0 ||
      request.user.length > MAX_PROVIDER_EMBEDDING_USER_LENGTH ||
      hasControlCharacters(request.user)
    ) {
      issue(
        "user",
        `Embedding user must be a non-empty string of at most ${MAX_PROVIDER_EMBEDDING_USER_LENGTH} printable characters without control characters.`,
      );
    }
  }

  if (options.capabilities !== undefined && !options.capabilities.embeddings) {
    issue(
      "embeddings",
      'Embedding request requires capability "embeddings".',
      "unsupported_capability",
    );
  }

  return { ok: issues.length === 0, issues };
}

export function preflightProviderEmbeddingRequest(
  request: unknown,
  options: {
    readonly capabilities?: CapabilityDescriptor;
  } = {},
): ProviderEmbeddingRequest {
  const result = validateProviderEmbeddingRequest(request, options);
  if (result.ok) {
    return request as ProviderEmbeddingRequest;
  }
  throw new ProviderRequestError(result.issues);
}

export interface ProviderBatchValidationResult {
  readonly ok: boolean;
  readonly issues: readonly ProviderValidationIssue[];
}

export interface ProviderBatchValidationOptions {
  readonly capabilities?: CapabilityDescriptor;
  readonly maxItems?: number;
}

const BATCH_PREFLIGHT_MODEL = "batch-profile-model";

const SAFE_PROVIDER_BATCH_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/** True for bounded opaque provider batch/file ids without traversal characters. */
export function isValidProviderBatchId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_PROVIDER_BATCH_ID_LENGTH &&
    SAFE_PROVIDER_BATCH_ID_PATTERN.test(value)
  );
}

/**
 * Validates a normalized batch submit request before any provider I/O:
 * items/customId shape and uniqueness, forbidden per-item model/signal, and
 * normalized provider request options plus capabilities.
 */
export function validateProviderBatchRequest(
  request: unknown,
  options: ProviderBatchValidationOptions = {},
): ProviderBatchValidationResult {
  const issues: ProviderValidationIssue[] = [];
  const issue = (path: string, message: string, code = "invalid_request") => {
    issues.push({ path, message, code });
  };
  if (!isRecord(request)) {
    issue("request", "Batch request must be an object.");
    return { ok: false, issues };
  }
  for (const key of Object.keys(request)) {
    if (key !== "items" && key !== "signal") {
      issue(key, `Unrecognized batch request option "${key}".`);
    }
  }
  const items = request.items;
  if (!Array.isArray(items)) {
    issue("items", "Batch request items must be an array.");
    return { ok: false, issues };
  }
  if (items.length === 0) {
    issue("items", "Batch request must contain at least one item.");
    return { ok: false, issues };
  }
  const maxItems = options.maxItems ?? MAX_PROVIDER_BATCH_ITEMS;
  if (items.length > maxItems) {
    issue("items", `Batch request must contain at most ${maxItems} items.`);
  }
  const seenCustomIds = new Set<string>();
  for (const [index, rawItem] of items.entries()) {
    const itemPath = `items.${index}`;
    if (!isRecord(rawItem)) {
      issue(itemPath, "Batch item must be an object.");
      continue;
    }
    for (const key of Object.keys(rawItem)) {
      if (key !== "customId" && key !== "request") {
        issue(`${itemPath}.${key}`, `Unrecognized batch item option "${key}".`);
      }
    }
    const customId = rawItem.customId;
    if (typeof customId !== "string" || customId.length === 0) {
      issue(
        `${itemPath}.customId`,
        "Batch item customId must be a non-empty string.",
      );
    } else if (customId.length > MAX_PROVIDER_BATCH_CUSTOM_ID_LENGTH) {
      issue(
        `${itemPath}.customId`,
        `Batch item customId must not exceed ${MAX_PROVIDER_BATCH_CUSTOM_ID_LENGTH} characters.`,
      );
    } else if (hasControlCharacters(customId)) {
      issue(
        `${itemPath}.customId`,
        "Batch item customId must not contain control characters.",
      );
    } else if (seenCustomIds.has(customId)) {
      issue(
        `${itemPath}.customId`,
        `Duplicate batch item customId "${customId}".`,
      );
    } else {
      seenCustomIds.add(customId);
    }

    const itemRequest = rawItem.request;
    if (!isRecord(itemRequest)) {
      issue(`${itemPath}.request`, "Batch item request must be an object.");
      continue;
    }
    if (Object.hasOwn(itemRequest, "model")) {
      issue(
        `${itemPath}.request.model`,
        "Batch item requests must not set model; the profile model is used.",
      );
    }
    if (Object.hasOwn(itemRequest, "signal")) {
      issue(
        `${itemPath}.request.signal`,
        "Batch item requests must not set signal.",
      );
    }
    const candidate: Record<string, unknown> = { ...itemRequest };
    delete candidate.model;
    delete candidate.signal;
    candidate.model = BATCH_PREFLIGHT_MODEL;
    const result = validateProviderRequest(
      candidate as unknown as ProviderRequest,
      {
        ...(options.capabilities !== undefined
          ? { capabilities: options.capabilities }
          : {}),
      },
    );
    if (!result.ok) {
      for (const entry of result.issues) {
        issues.push({
          ...entry,
          path:
            entry.path === ""
              ? `${itemPath}.request`
              : `${itemPath}.request.${entry.path}`,
        });
      }
    }
  }
  if (options.capabilities !== undefined && !options.capabilities.batch) {
    issue(
      "batch",
      'Batch requests require capability "batch".',
      "unsupported_capability",
    );
  }
  return { ok: issues.length === 0, issues };
}

export function preflightProviderBatchRequest(
  request: unknown,
  options: ProviderBatchValidationOptions = {},
): ProviderBatchRequest {
  const result = validateProviderBatchRequest(request, options);
  if (result.ok) {
    return request as ProviderBatchRequest;
  }
  throw new ProviderRequestError(result.issues);
}

/** True for bounded opaque batch list cursors without control characters. */
export function isValidProviderBatchListCursor(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_PROVIDER_BATCH_LIST_CURSOR_LENGTH &&
    !hasControlCharacters(value)
  );
}

/** Validates batch list paging options before any provider I/O. */
export function validateProviderBatchListRequest(
  request: unknown,
): ProviderBatchValidationResult {
  const issues: ProviderValidationIssue[] = [];
  const issue = (path: string, message: string) => {
    issues.push({ path, message, code: "invalid_request" });
  };
  if (!isRecord(request)) {
    issue("request", "Batch list request must be an object.");
    return { ok: false, issues };
  }
  for (const key of Object.keys(request)) {
    if (
      key !== "limit" &&
      key !== "after" &&
      key !== "cursor" &&
      key !== "signal"
    ) {
      issue(key, `Unrecognized batch list option "${key}".`);
    }
  }
  if (request.limit !== undefined) {
    if (
      typeof request.limit !== "number" ||
      !Number.isSafeInteger(request.limit) ||
      request.limit < 1 ||
      request.limit > MAX_PROVIDER_BATCH_LIST_LIMIT
    ) {
      issue(
        "limit",
        `Batch list limit must be an integer from 1 to ${MAX_PROVIDER_BATCH_LIST_LIMIT}.`,
      );
    }
  }
  if (request.after !== undefined && !isValidProviderBatchId(request.after)) {
    issue(
      "after",
      `Batch list after id must be a bounded id of at most ${MAX_PROVIDER_BATCH_ID_LENGTH} safe characters.`,
    );
  }
  if (request.after !== undefined && request.cursor !== undefined) {
    issue(
      "cursor",
      'Batch list request must not set both "after" and "cursor".',
    );
  } else if (
    request.cursor !== undefined &&
    !isValidProviderBatchListCursor(request.cursor)
  ) {
    issue(
      "cursor",
      `Batch list cursor must be a non-empty opaque token of at most ${MAX_PROVIDER_BATCH_LIST_CURSOR_LENGTH} printable characters without control characters.`,
    );
  }
  return { ok: issues.length === 0, issues };
}

export function preflightProviderBatchListRequest(
  request: unknown,
): ProviderBatchListRequest {
  const result = validateProviderBatchListRequest(request);
  if (result.ok) {
    return request as ProviderBatchListRequest;
  }
  throw new ProviderRequestError(result.issues);
}

/** Validates one batch or file id used in batch status/cancel/download paths. */
export function validateProviderBatchId(
  value: unknown,
  options: { readonly path?: string; readonly label?: string } = {},
): readonly ProviderValidationIssue[] {
  if (isValidProviderBatchId(value)) {
    return [];
  }
  const label = options.label ?? "batch id";
  return [
    {
      path: options.path ?? "id",
      message: `${label} must be a bounded id of at most ${MAX_PROVIDER_BATCH_ID_LENGTH} safe characters without path separators or control characters.`,
      code: "invalid_request",
    },
  ];
}

export function preflightProviderBatchId(
  value: unknown,
  options: { readonly path?: string; readonly label?: string } = {},
): string {
  const issues = validateProviderBatchId(value, options);
  if (issues.length === 0) {
    return value as string;
  }
  throw new ProviderRequestError(issues);
}

export function isValidProviderBatchResultRefKind(
  value: unknown,
): value is ProviderBatchResultRefKind {
  return (
    typeof value === "string" &&
    (PROVIDER_BATCH_RESULT_REF_KINDS as readonly string[]).includes(value)
  );
}

/** Validates a provider-neutral batch result reference and its safe id. */
export function validateProviderBatchResultRef(
  value: unknown,
  options: { readonly path?: string } = {},
): readonly ProviderValidationIssue[] {
  const path = options.path ?? "resultRef";
  if (!isRecord(value)) {
    return [
      {
        path,
        message: "Batch result reference must be an object.",
        code: "invalid_request",
      },
    ];
  }
  const issues: ProviderValidationIssue[] = [];
  for (const key of Object.keys(value)) {
    if (key !== "kind" && key !== "id") {
      issues.push({
        path: `${path}.${key}`,
        message: `Unrecognized batch result reference option "${key}".`,
        code: "invalid_request",
      });
    }
  }
  const kind = value.kind;
  const kindValid = isValidProviderBatchResultRefKind(kind);
  if (!kindValid) {
    issues.push({
      path: `${path}.kind`,
      message: `Batch result reference kind must be one of: ${PROVIDER_BATCH_RESULT_REF_KINDS.join(", ")}.`,
      code: "invalid_request",
    });
  }
  issues.push(
    ...validateProviderBatchId(value.id, {
      path: `${path}.id`,
      label: kindValid ? `${kind} id` : "result id",
    }),
  );
  return issues;
}

export function preflightProviderBatchResultRef(
  value: unknown,
  options: { readonly path?: string } = {},
): ProviderBatchResultRef {
  const issues = validateProviderBatchResultRef(value, options);
  if (issues.length === 0) {
    return value as ProviderBatchResultRef;
  }
  throw new ProviderRequestError(issues);
}
