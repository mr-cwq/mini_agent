import {
  errorMessage,
  MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES,
  type ProviderEmbeddingRequest,
  type ProviderEmbeddingResponse,
  preflightProviderEmbeddingRequest,
} from "@mini-agent/core";
import { ProviderFactory } from "@mini-agent/providers";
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

export interface ProviderEmbedCommandOptions {
  /** Explicit model profile name; roles are never resolved or used as fallback. */
  readonly model?: string;
  /** Inline input text; repeat the CLI flag to embed multiple inputs. */
  readonly input?: string | readonly string[];
  /** One input file path, or `-` to read one input from stdin. */
  readonly inputFile?: string | readonly string[];
  /** Requested embedding vector dimensions as a positive integer. */
  readonly dimensions?: string | number;
  /** Optional end-user identifier forwarded to supported adapters. */
  readonly user?: string;
}

function optionValues(
  value: string | readonly string[] | undefined,
): readonly string[] {
  if (value === undefined) {
    return [];
  }
  return typeof value === "string" ? [value] : value;
}

function requireModel(model: string | undefined): string {
  if (model === undefined || model === "") {
    throw new ProviderCliError(
      "invalid_argument",
      "Missing required option --model <profile>.",
    );
  }
  return model;
}

/**
 * Converts `--dimensions` numeric syntax to a number; positive/safe-integer
 * bounds remain owned by core embedding preflight.
 */
export function parseProviderEmbedDimensions(
  value: string | number | undefined,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "number") {
    return value;
  }
  if (!/^[0-9]+$/.test(value)) {
    throw new ProviderCliError(
      "invalid_argument",
      `Invalid dimensions "${value}". Expected a positive integer.`,
    );
  }
  return Number(value);
}

async function readFileInput(
  context: ProviderCliContext,
  filePath: string,
): Promise<string> {
  try {
    return await context.files.readBoundedTextFile(
      filePath,
      MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES,
    );
  } catch (error) {
    if (error instanceof ProviderCliFileReadError) {
      if (error.code === "too_large") {
        throw new ProviderCliError(
          "input_too_large",
          `Embedding input file "${filePath}" exceeds the ${MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES}-byte limit.`,
          { cause: error },
        );
      }
      throw new ProviderCliError(
        "input_invalid_utf8",
        `Embedding input file "${filePath}" is not valid UTF-8.`,
        { cause: error },
      );
    }
    throw new ProviderCliError(
      "input_read_failed",
      `Failed to read embedding input file "${filePath}": ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

async function readStdinInput(context: ProviderCliContext): Promise<string> {
  try {
    return await context.input.readStdin(
      MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES,
    );
  } catch (error) {
    if (error instanceof ProviderBoundedInputError) {
      if (error.code === "too_long") {
        throw new ProviderCliError(
          "input_too_large",
          `Embedding input from stdin exceeds the ${MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES}-byte limit.`,
          { cause: error },
        );
      }
      if (error.code === "invalid_utf8") {
        throw new ProviderCliError(
          "input_invalid_utf8",
          "Embedding input from stdin is not valid UTF-8.",
          { cause: error },
        );
      }
      throw new ProviderCliError(
        "input_read_failed",
        `Failed to read embedding input from stdin: ${error.message}`,
        { cause: error },
      );
    }
    throw new ProviderCliError(
      "input_read_failed",
      `Failed to read embedding input from stdin: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

async function resolveEmbeddingInput(
  context: ProviderCliContext,
  options: ProviderEmbedCommandOptions,
): Promise<string | readonly string[]> {
  const inlineInputs = optionValues(options.input);
  const inputFiles = optionValues(options.inputFile);
  if (inlineInputs.length > 0 && inputFiles.length > 0) {
    throw new ProviderCliError(
      "invalid_argument",
      "Use either --input or --input-file, not both.",
    );
  }
  if (inputFiles.length > 1) {
    throw new ProviderCliError(
      "invalid_argument",
      "Provide at most one --input-file.",
    );
  }
  if (inputFiles.length === 0 && inlineInputs.length === 0) {
    throw new ProviderCliError(
      "invalid_argument",
      "Provide at least one --input or --input-file.",
    );
  }
  if (inputFiles.length === 1) {
    const inputFile = inputFiles[0];
    if (inputFile === undefined) {
      throw new ProviderCliError(
        "invalid_argument",
        "Provide at most one --input-file.",
      );
    }
    return inputFile === "-"
      ? readStdinInput(context)
      : readFileInput(context, inputFile);
  }
  return inlineInputs.length === 1
    ? (inlineInputs[0] ?? "")
    : [...inlineInputs];
}

/** Renders one embedding line per vector plus a concise summary line. */
export function renderProviderEmbedText(
  profileName: string,
  response: ProviderEmbeddingResponse,
): string {
  const lines = response.embeddings.map(
    (embedding) =>
      `[${embedding.index}] dim=${embedding.vector.length} [${embedding.vector.join(", ")}]`,
  );
  const summary = [`profile=${profileName}`];
  if (response.model !== undefined) {
    summary.push(`model=${response.model}`);
  }
  if (response.usage !== undefined) {
    const source =
      response.usage.source !== undefined
        ? ` source=${response.usage.source}`
        : "";
    summary.push(
      `usage=input=${response.usage.inputTokens} output=${response.usage.outputTokens} total=${response.usage.totalTokens}${source}`,
    );
  }
  lines.push(summary.join(" "));
  return `${lines.join("\n")}\n`;
}

function embeddingResponseData(
  response: ProviderEmbeddingResponse,
): ProviderEmbeddingResponse {
  return {
    embeddings: response.embeddings.map((embedding) => ({
      index: embedding.index,
      vector: [...embedding.vector],
    })),
    ...(response.model !== undefined ? { model: response.model } : {}),
    ...(response.usage !== undefined ? { usage: response.usage } : {}),
  };
}

function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * `provider embed --model <profile> [--input ... | --input-file ...]`:
 * validates and preflights locally, then runs one embedding operation through
 * the shared profile-scoped execution pipeline.
 */
export function providerEmbedCommand(
  context: ProviderCliContext,
  options: ProviderEmbedCommandOptions = {},
): Promise<ProviderCliExitCode> {
  return runProviderCliCommand(
    context,
    async (): Promise<ProviderCliCommandResult<ProviderEmbeddingResponse>> => {
      const profile = requireModel(options.model);
      const dimensions = parseProviderEmbedDimensions(options.dimensions);
      const input = await resolveEmbeddingInput(context, options);
      const request: ProviderEmbeddingRequest = {
        input,
        ...(dimensions !== undefined ? { dimensions } : {}),
        ...(options.user !== undefined ? { user: options.user } : {}),
      };
      preflightProviderEmbeddingRequest(request);
      if (signalAborted(context.signal)) {
        throw new ProviderCliError(
          "cancelled",
          "Provider embedding request was cancelled.",
        );
      }

      const { config, warnings } = await loadProviderCliConfig(context);
      const factory = new ProviderFactory({
        config,
        registry: context.registry,
        executionRuntime: context.execution,
        credentialResolver: context.credentials,
        fetchImpl: context.fetch,
        env: context.env,
      });
      let response: ProviderEmbeddingResponse;
      try {
        response = await factory.embed(profile, {
          ...request,
          ...(context.signal !== undefined ? { signal: context.signal } : {}),
        });
      } catch (error) {
        if (signalAborted(context.signal)) {
          throw new ProviderCliError(
            "cancelled",
            "Provider embedding request was cancelled.",
            { cause: error },
          );
        }
        throw error;
      }
      const data = embeddingResponseData(response);
      return {
        data,
        text: renderProviderEmbedText(profile, data),
        warnings,
      };
    },
  );
}
