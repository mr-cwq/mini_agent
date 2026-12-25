import {
  errorMessage,
  MAX_PROVIDER_BATCH_JSONL_BYTES,
  MAX_PROVIDER_BATCH_LIST_LIMIT,
  type ProviderBatchJob,
  type ProviderBatchListRequest,
  type ProviderBatchListResponse,
  type ProviderBatchRequest,
  ProviderRequestError,
  preflightProviderBatchId,
  preflightProviderBatchListRequest,
  redactSecrets,
  validateProviderBatchRequest,
} from "@mini-agent/core";
import {
  PROVIDER_NAME_PATTERN,
  type ProviderConfig,
  ProviderFactory,
} from "@mini-agent/providers";
import {
  renderProviderBatchJobText,
  renderProviderBatchListText,
} from "./provider-batch-text.js";
import {
  type ProviderCliCommandResult,
  type ProviderCliContext,
  ProviderCliError,
  type ProviderCliExitCode,
  runProviderCliCommand,
} from "./provider-cli.js";
import { ProviderCliFileReadError } from "./provider-cli-files.js";
import { loadProviderCliConfig } from "./provider-config.js";
import { ProviderBoundedInputError } from "./provider-input.js";

/** Batch submit input read bound: 16 MiB, matching the batch JSONL budget. */
export const MAX_PROVIDER_BATCH_INPUT_BYTES = MAX_PROVIDER_BATCH_JSONL_BYTES;

export interface ProviderBatchSubmitOptions {
  readonly model: string;
  /** JSON input file path, or `-` to read stdin. */
  readonly input: string;
}

export interface ProviderBatchStatusOptions {
  readonly model: string;
}

export interface ProviderBatchListOptions {
  readonly model: string;
  readonly limit?: string;
  readonly cursor?: string;
  readonly after?: string;
}

export interface ProviderBatchCancelOptions {
  readonly model: string;
}

function requireModelProfileName(model: string | undefined): string {
  if (typeof model !== "string" || !PROVIDER_NAME_PATTERN.test(model)) {
    throw new ProviderCliError(
      "invalid_argument",
      "A valid --model <profile> is required. Expected 1-64 safe identifier characters; batch commands never fall back to roles.",
    );
  }
  return model;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses a strict batch submit document. Only a JSON object with an `items`
 * array is accepted; top-level extra keys, `signal`, and per-item `model` or
 * `signal` are rejected through core batch preflight before any I/O.
 */
export function parseProviderBatchInput(text: string): ProviderBatchRequest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Never echo parser snippets: they can include untrusted bodies/secrets.
    throw new ProviderCliError(
      "invalid_input",
      "Batch input is not valid JSON.",
    );
  }
  const result = validateProviderBatchRequest(parsed);
  const issues = [...result.issues];
  if (isPlainObject(parsed) && Object.hasOwn(parsed, "signal")) {
    issues.push({
      path: "signal",
      message: 'Batch input must not set "signal".',
      code: "invalid_request",
    });
  }
  if (issues.length > 0) {
    throw new ProviderRequestError(issues);
  }
  const request = parsed as ProviderBatchRequest;
  return { items: request.items };
}

/** Parses `--limit` strictly as an integer in the core 1..100 paging bound. */
export function parseProviderBatchListLimit(
  value: string | undefined,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!/^[0-9]+$/.test(value)) {
    throw new ProviderCliError(
      "invalid_argument",
      `Invalid limit "${value}". Expected an integer from 1 to ${MAX_PROVIDER_BATCH_LIST_LIMIT}.`,
    );
  }
  const limit = Number(value);
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_PROVIDER_BATCH_LIST_LIMIT
  ) {
    throw new ProviderCliError(
      "invalid_argument",
      `Invalid limit "${value}". Expected an integer from 1 to ${MAX_PROVIDER_BATCH_LIST_LIMIT}.`,
    );
  }
  return limit;
}

function tooLargeError(cause: unknown): ProviderCliError {
  return new ProviderCliError(
    "input_too_large",
    `Batch input exceeds the ${MAX_PROVIDER_BATCH_INPUT_BYTES}-byte limit.`,
    { cause },
  );
}

async function readBatchInputText(
  context: ProviderCliContext,
  input: string,
): Promise<string> {
  if (input === "-") {
    let text: string;
    try {
      text = await context.input.readStdin(MAX_PROVIDER_BATCH_INPUT_BYTES);
    } catch (error) {
      if (error instanceof ProviderBoundedInputError) {
        if (error.code === "too_long") {
          throw tooLargeError(error);
        }
        if (error.code === "invalid_utf8") {
          throw new ProviderCliError(
            "invalid_input",
            "Batch input must be valid UTF-8.",
            { cause: error },
          );
        }
      }
      throw new ProviderCliError(
        "input_read_failed",
        "Failed to read batch input from standard input.",
        { cause: error },
      );
    }
    return text;
  }
  if (input === "") {
    throw new ProviderCliError(
      "invalid_argument",
      "Batch input path must not be empty.",
    );
  }
  try {
    return await context.files.readBoundedTextFile(
      input,
      MAX_PROVIDER_BATCH_INPUT_BYTES,
    );
  } catch (error) {
    if (error instanceof ProviderCliFileReadError) {
      if (error.code === "too_large") {
        throw tooLargeError(error);
      }
      throw new ProviderCliError(
        "invalid_input",
        "Batch input must be valid UTF-8.",
        { cause: error },
      );
    }
    throw new ProviderCliError(
      "input_read_failed",
      `Failed to read batch input from "${input}": ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

function sanitizeBatchJob(
  job: ProviderBatchJob,
  knownSecrets: readonly string[],
): ProviderBatchJob {
  if (job.error === undefined) {
    return job;
  }
  const error = job.error;
  return {
    ...job,
    error: {
      ...(error.code !== undefined
        ? { code: redactSecrets(error.code, { knownSecrets }) }
        : {}),
      ...(error.message !== undefined
        ? { message: redactSecrets(error.message, { knownSecrets }) }
        : {}),
    },
  };
}

function sanitizeBatchListResponse(
  response: ProviderBatchListResponse,
  knownSecrets: readonly string[],
): ProviderBatchListResponse {
  return {
    ...response,
    jobs: response.jobs.map((job) => sanitizeBatchJob(job, knownSecrets)),
  };
}

function createBatchFactory(
  context: ProviderCliContext,
  config: ProviderConfig,
): ProviderFactory {
  return new ProviderFactory({
    config,
    registry: context.registry,
    executionRuntime: context.execution,
    credentialResolver: context.credentials,
    fetchImpl: context.fetch,
    env: context.env,
  });
}

function jobResult(
  context: ProviderCliContext,
  job: ProviderBatchJob,
  warnings: ProviderCliCommandResult<ProviderBatchJob>["warnings"],
): ProviderCliCommandResult<ProviderBatchJob> {
  const knownSecrets = context.knownSecrets();
  const data = sanitizeBatchJob(job, knownSecrets);
  return {
    data,
    text: renderProviderBatchJobText(data, { knownSecrets }),
    ...(warnings !== undefined ? { warnings } : {}),
  };
}

/** `provider batch submit`: strict JSON input -> profile batch submit. */
export function providerBatchSubmitCommand(
  context: ProviderCliContext,
  options: ProviderBatchSubmitOptions,
): Promise<ProviderCliExitCode> {
  return runProviderCliCommand(
    context,
    async (): Promise<ProviderCliCommandResult<ProviderBatchJob>> => {
      const model = requireModelProfileName(options.model);
      const raw = await readBatchInputText(context, options.input);
      const request = parseProviderBatchInput(raw);
      const { config, warnings } = await loadProviderCliConfig(context);
      const job = await createBatchFactory(context, config).submitBatch(model, {
        ...request,
        ...(context.signal !== undefined ? { signal: context.signal } : {}),
      });
      return jobResult(context, job, warnings);
    },
  );
}

/** `provider batch status <batchId>`: fetch one normalized batch job. */
export function providerBatchStatusCommand(
  context: ProviderCliContext,
  batchId: string,
  options: ProviderBatchStatusOptions,
): Promise<ProviderCliExitCode> {
  return runProviderCliCommand(
    context,
    async (): Promise<ProviderCliCommandResult<ProviderBatchJob>> => {
      const model = requireModelProfileName(options.model);
      const id = preflightProviderBatchId(batchId, {
        path: "batchId",
        label: "batch id",
      });
      const { config, warnings } = await loadProviderCliConfig(context);
      const job = await createBatchFactory(context, config).getBatch(
        model,
        id,
        context.signal !== undefined ? { signal: context.signal } : {},
      );
      return jobResult(context, job, warnings);
    },
  );
}

/** `provider batch list`: bounded paging over profile-connection batches. */
export function providerBatchListCommand(
  context: ProviderCliContext,
  options: ProviderBatchListOptions,
): Promise<ProviderCliExitCode> {
  return runProviderCliCommand(
    context,
    async (): Promise<ProviderCliCommandResult<ProviderBatchListResponse>> => {
      const model = requireModelProfileName(options.model);
      const limit = parseProviderBatchListLimit(options.limit);
      if (options.cursor !== undefined && options.after !== undefined) {
        throw new ProviderCliError(
          "invalid_argument",
          'Options "--cursor" and "--after" are mutually exclusive.',
        );
      }
      const request: ProviderBatchListRequest = {
        ...(limit !== undefined ? { limit } : {}),
        ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
        ...(options.after !== undefined ? { after: options.after } : {}),
      };
      preflightProviderBatchListRequest(request);
      const { config, warnings } = await loadProviderCliConfig(context);
      const response = await createBatchFactory(context, config).listBatches(
        model,
        {
          ...request,
          ...(context.signal !== undefined ? { signal: context.signal } : {}),
        },
      );
      const knownSecrets = context.knownSecrets();
      const data = sanitizeBatchListResponse(response, knownSecrets);
      return {
        data,
        text: renderProviderBatchListText(data, { knownSecrets }),
        warnings,
      };
    },
  );
}

/** `provider batch cancel <batchId>`: cancel one batch job by id. */
export function providerBatchCancelCommand(
  context: ProviderCliContext,
  batchId: string,
  options: ProviderBatchCancelOptions,
): Promise<ProviderCliExitCode> {
  return runProviderCliCommand(
    context,
    async (): Promise<ProviderCliCommandResult<ProviderBatchJob>> => {
      const model = requireModelProfileName(options.model);
      const id = preflightProviderBatchId(batchId, {
        path: "batchId",
        label: "batch id",
      });
      const { config, warnings } = await loadProviderCliConfig(context);
      const job = await createBatchFactory(context, config).cancelBatch(
        model,
        id,
        context.signal !== undefined ? { signal: context.signal } : {},
      );
      return jobResult(context, job, warnings);
    },
  );
}
