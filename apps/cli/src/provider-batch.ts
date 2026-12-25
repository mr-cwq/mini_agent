import path from "node:path";
import {
  errorMessage,
  isValidProviderBatchResultRefKind,
  MAX_PROVIDER_BATCH_JSONL_BYTES,
  MAX_PROVIDER_BATCH_LIST_LIMIT,
  MAX_PROVIDER_BATCH_RESULT_BYTES,
  type ProviderBatchJob,
  type ProviderBatchListRequest,
  type ProviderBatchListResponse,
  type ProviderBatchRequest,
  type ProviderBatchResult,
  type ProviderBatchResultRef,
  type ProviderBatchResults,
  ProviderRequestError,
  preflightProviderBatchId,
  preflightProviderBatchListRequest,
  preflightProviderBatchResultRef,
  redactSecrets,
  validateProviderBatchRequest,
} from "@mini-agent/core";
import {
  hasControlCharacters,
  PROVIDER_NAME_PATTERN,
  type ProviderConfig,
  ProviderFactory,
} from "@mini-agent/providers";
import {
  renderProviderBatchDownloadText,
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
import {
  ProviderCliDownloadWriteError,
  type ProviderCliExclusiveDownloadFile,
  ProviderCliFileReadError,
} from "./provider-cli-files.js";
import { loadProviderCliConfig } from "./provider-config.js";
import { ProviderBoundedInputError } from "./provider-input.js";

export const PROVIDER_BATCH_DOWNLOAD_SCHEMA_VERSION = 1 as const;
export const PROVIDER_BATCH_DOWNLOAD_MANIFEST_FILENAME = "manifest.json";
export const PROVIDER_BATCH_DOWNLOAD_RESULTS_FILENAME = "results.jsonl";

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

export interface ProviderBatchDownloadOptions {
  readonly model: string;
  /** Explicit destination directory: missing with real parent, or empty real. */
  readonly destination: string;
  /** Override result reference kind; must be paired with `resultId`. */
  readonly resultKind?: string;
  /** Override result reference id; must be paired with `resultKind`. */
  readonly resultId?: string;
}

export interface ProviderBatchDownloadResultCounts {
  readonly success: number;
  readonly error: number;
}

export interface ProviderBatchDownloadManifest {
  readonly schemaVersion: typeof PROVIDER_BATCH_DOWNLOAD_SCHEMA_VERSION;
  readonly profile: string;
  readonly adapter: string;
  readonly resultRef: ProviderBatchResultRef;
  readonly resultCounts: ProviderBatchDownloadResultCounts;
  readonly bytes: number;
  readonly files: {
    readonly manifest: string;
    readonly results: string;
  };
}

export interface ProviderBatchDownloadData {
  readonly destination: string;
  readonly manifestPath: string;
  readonly resultsPath: string;
  readonly manifest: ProviderBatchDownloadManifest;
}

export interface ProviderBatchSerializedResults {
  readonly content: Buffer;
  readonly counts: ProviderBatchDownloadResultCounts;
  readonly bytes: number;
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

function parseProviderBatchDownloadResultOptions(
  options: ProviderBatchDownloadOptions,
): ProviderBatchResultRef | undefined {
  if (options.resultKind === undefined && options.resultId === undefined) {
    return undefined;
  }
  if (options.resultKind === undefined || options.resultId === undefined) {
    throw new ProviderCliError(
      "invalid_argument",
      'Options "--result-kind" and "--result-id" must be provided together.',
    );
  }
  if (!isValidProviderBatchResultRefKind(options.resultKind)) {
    throw new ProviderCliError(
      "invalid_argument",
      `Invalid --result-kind "${options.resultKind}". Expected one of: file, batch.`,
    );
  }
  return preflightProviderBatchResultRef(
    { kind: options.resultKind, id: options.resultId },
    { path: "resultRef" },
  );
}

function resolveProviderBatchDownloadDestination(
  cwd: string,
  destination: string,
): string {
  if (
    typeof destination !== "string" ||
    destination === "" ||
    hasControlCharacters(destination)
  ) {
    throw new ProviderCliError(
      "invalid_argument",
      "Destination must be a non-empty path without control characters.",
    );
  }
  return path.resolve(cwd, destination);
}

/**
 * Serializes normalized batch results as one JSON object per line in provider
 * order, enforcing the 16 MiB written-bytes bound before any destination write.
 */
export function serializeProviderBatchResults(
  results: readonly ProviderBatchResult[],
): ProviderBatchSerializedResults {
  let success = 0;
  let error = 0;
  let bytes = 0;
  const lines: string[] = [];
  for (const result of results) {
    if (result.status === "succeeded") {
      success += 1;
    } else if (result.status === "error") {
      error += 1;
    } else {
      throw new ProviderCliError(
        "invalid_response",
        "Batch result entry had an unrecognized status.",
      );
    }
    let line: string;
    try {
      line = JSON.stringify(result);
    } catch (cause) {
      throw new ProviderCliError(
        "invalid_response",
        "Batch result entry could not be serialized.",
        { cause },
      );
    }
    if (typeof line !== "string") {
      throw new ProviderCliError(
        "invalid_response",
        "Batch result entry could not be serialized.",
      );
    }
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    if (bytes + lineBytes > MAX_PROVIDER_BATCH_RESULT_BYTES) {
      throw new ProviderCliError(
        "result_too_large",
        `Batch results exceed the ${MAX_PROVIDER_BATCH_RESULT_BYTES}-byte limit.`,
      );
    }
    bytes += lineBytes;
    lines.push(`${line}\n`);
  }
  return {
    content: Buffer.from(lines.join(""), "utf8"),
    counts: { success, error },
    bytes,
  };
}

function buildProviderBatchDownloadManifest(
  profile: string,
  adapter: string,
  resultRef: ProviderBatchResultRef,
  serialized: ProviderBatchSerializedResults,
): ProviderBatchDownloadManifest {
  return {
    schemaVersion: PROVIDER_BATCH_DOWNLOAD_SCHEMA_VERSION,
    profile,
    adapter,
    resultRef: { kind: resultRef.kind, id: resultRef.id },
    resultCounts: {
      success: serialized.counts.success,
      error: serialized.counts.error,
    },
    bytes: serialized.bytes,
    files: {
      manifest: PROVIDER_BATCH_DOWNLOAD_MANIFEST_FILENAME,
      results: PROVIDER_BATCH_DOWNLOAD_RESULTS_FILENAME,
    },
  };
}

async function resolveProviderBatchDownloadResultRef(
  context: ProviderCliContext,
  factory: ProviderFactory,
  model: string,
  batchId: string,
  explicitRef: ProviderBatchResultRef | undefined,
): Promise<ProviderBatchResultRef> {
  if (explicitRef !== undefined) {
    return explicitRef;
  }
  const job = await factory.getBatch(
    model,
    batchId,
    context.signal !== undefined ? { signal: context.signal } : {},
  );
  // Never consult provider-supplied result URLs; adapters use fixed routes.
  const candidate: ProviderBatchResultRef =
    job.outputFileId !== undefined
      ? { kind: "file", id: job.outputFileId }
      : { kind: "batch", id: batchId };
  return preflightProviderBatchResultRef(candidate, { path: "resultRef" });
}

async function fetchProviderBatchDownloadResults(
  context: ProviderCliContext,
  factory: ProviderFactory,
  model: string,
  batchId: string,
  explicitRef: ProviderBatchResultRef | undefined,
): Promise<{
  readonly resultRef: ProviderBatchResultRef;
  readonly results: ProviderBatchResults;
}> {
  try {
    const resultRef = await resolveProviderBatchDownloadResultRef(
      context,
      factory,
      model,
      batchId,
      explicitRef,
    );
    const results = await factory.downloadBatchResults(
      model,
      resultRef,
      context.signal !== undefined ? { signal: context.signal } : {},
    );
    return { resultRef, results };
  } catch (error) {
    if (context.signal?.aborted === true) {
      throw new ProviderCliError(
        "cancelled",
        "Provider batch download was cancelled.",
        { cause: error },
      );
    }
    throw error;
  }
}

function throwIfProviderBatchDownloadAborted(
  context: ProviderCliContext,
): void {
  if (context.signal?.aborted === true) {
    throw new ProviderCliError(
      "cancelled",
      "Provider batch download was cancelled.",
    );
  }
}

function throwProviderBatchDownloadWriteError(error: unknown): never {
  if (error instanceof ProviderCliDownloadWriteError) {
    throw new ProviderCliError(error.code, error.message, { cause: error });
  }
  throw new ProviderCliError(
    "download_write_failed",
    `Failed to write batch download files: ${errorMessage(error)}`,
    { cause: error },
  );
}

async function preflightProviderBatchDownloadDestination(
  context: ProviderCliContext,
  destination: string,
): Promise<void> {
  try {
    await context.files.preflightDownloadDestination(destination);
  } catch (error) {
    throwProviderBatchDownloadWriteError(error);
  }
}

async function writeProviderBatchDownloadFiles(
  context: ProviderCliContext,
  destination: string,
  files: readonly ProviderCliExclusiveDownloadFile[],
): Promise<void> {
  try {
    await context.files.writeExclusiveDownloadFiles(destination, files);
  } catch (error) {
    throwProviderBatchDownloadWriteError(error);
  }
}

/**
 * `provider batch download <batchId> --model <profile> --destination <dir>`:
 * resolves the result reference, downloads normalized results through the
 * shared pipeline, and writes fixed-name files with exclusive no-overwrite
 * destination semantics.
 */
export function providerBatchDownloadCommand(
  context: ProviderCliContext,
  batchId: string,
  options: ProviderBatchDownloadOptions,
): Promise<ProviderCliExitCode> {
  return runProviderCliCommand(
    context,
    async (): Promise<ProviderCliCommandResult<ProviderBatchDownloadData>> => {
      const model = requireModelProfileName(options.model);
      const id = preflightProviderBatchId(batchId, {
        path: "batchId",
        label: "batch id",
      });
      const explicitRef = parseProviderBatchDownloadResultOptions(options);
      const destination = resolveProviderBatchDownloadDestination(
        context.cwd,
        options.destination,
      );
      const { config, warnings } = await loadProviderCliConfig(context);
      const factory = createBatchFactory(context, config);
      const adapterId = factory.resolveProfile(model).adapter.id;
      await preflightProviderBatchDownloadDestination(context, destination);
      throwIfProviderBatchDownloadAborted(context);

      const { resultRef, results } = await fetchProviderBatchDownloadResults(
        context,
        factory,
        model,
        id,
        explicitRef,
      );
      const serialized = serializeProviderBatchResults(results.results);
      const manifest = buildProviderBatchDownloadManifest(
        model,
        adapterId,
        resultRef,
        serialized,
      );
      const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
      const files: ProviderCliExclusiveDownloadFile[] = [
        {
          name: PROVIDER_BATCH_DOWNLOAD_RESULTS_FILENAME,
          content: serialized.content,
        },
        {
          name: PROVIDER_BATCH_DOWNLOAD_MANIFEST_FILENAME,
          content: Buffer.from(manifestText, "utf8"),
        },
      ];
      throwIfProviderBatchDownloadAborted(context);
      await writeProviderBatchDownloadFiles(context, destination, files);

      const manifestPath = path.join(
        destination,
        PROVIDER_BATCH_DOWNLOAD_MANIFEST_FILENAME,
      );
      const resultsPath = path.join(
        destination,
        PROVIDER_BATCH_DOWNLOAD_RESULTS_FILENAME,
      );
      const data: ProviderBatchDownloadData = {
        destination,
        manifestPath,
        resultsPath,
        manifest,
      };
      const knownSecrets = context.knownSecrets();
      return {
        data,
        text: renderProviderBatchDownloadText(data, { knownSecrets }),
        warnings,
      };
    },
  );
}
