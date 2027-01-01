import {
  MAX_PROVIDER_METADATA_ENTRY_BYTES,
  type ProviderMetadata,
  type ProviderMetadataEntry,
  type ProviderRequest,
  type ProviderValidationIssue,
  providerMetadataEntryByteLength,
} from "@mini-agent/core";
import { OPENAI_RESPONSES_ADAPTER_ID } from "./constants.js";
import { isJsonRecord, isPlainObject } from "./json.js";
import {
  type OpenAIResponsesReasoningEffort,
  type OpenAIResponsesReasoningSummary,
  parseValidOpenAIResponsesReasoningOption,
} from "./provider-options.js";

function readOpenAIResponsesReasoningOption(
  request: ProviderRequest,
  adapterName: string,
): unknown {
  const rawEntry = request.providerOptions?.[adapterName];
  return isPlainObject(rawEntry) ? rawEntry.reasoning : undefined;
}

/**
 * Validates reasoning request controls. `generation.reasoning.budgetTokens` is
 * unsupported; core and adapter-owned effort values must agree when both set.
 */
export function validateOpenAIResponsesReasoning(
  request: ProviderRequest,
  adapterName = OPENAI_RESPONSES_ADAPTER_ID,
): readonly ProviderValidationIssue[] {
  const issues: ProviderValidationIssue[] = [];
  if (request.generation?.reasoning?.budgetTokens !== undefined) {
    issues.push({
      path: "generation.reasoning.budgetTokens",
      message:
        "Request sets generation.reasoning.budgetTokens, which OpenAI Responses does not support.",
      code: "unsupported_capability",
    });
  }

  const coreEffort = request.generation?.reasoning?.effort;
  const rawReasoning = readOpenAIResponsesReasoningOption(request, adapterName);
  if (rawReasoning === undefined) {
    return issues;
  }
  const providerReasoning =
    parseValidOpenAIResponsesReasoningOption(rawReasoning);
  if (providerReasoning === undefined) {
    // Shape diagnostics are reported by the providerOptions validator.
    return issues;
  }
  const providerEffort = providerReasoning.effort;
  if (
    providerEffort !== undefined &&
    coreEffort !== undefined &&
    providerEffort !== coreEffort
  ) {
    issues.push({
      path: `providerOptions.${adapterName}.reasoning.effort`,
      message: `reasoning.effort "${providerEffort}" conflicts with generation.reasoning.effort "${coreEffort}".`,
      code: "invalid_request",
    });
  }
  return issues;
}

export interface OpenAIResponsesReasoningBody {
  readonly effort?: OpenAIResponsesReasoningEffort;
  readonly summary?: OpenAIResponsesReasoningSummary;
}

/**
 * Builds the top-level Responses `reasoning` object from core effort and
 * adapter-owned reasoning options. Conflicting or malformed combinations fail
 * closed (undefined) so direct body builders never emit invalid configuration.
 */
export function toOpenAIResponsesReasoning(
  request: ProviderRequest,
  adapterName = OPENAI_RESPONSES_ADAPTER_ID,
): OpenAIResponsesReasoningBody | undefined {
  const coreEffort = request.generation?.reasoning?.effort;
  const rawReasoning = readOpenAIResponsesReasoningOption(request, adapterName);
  if (rawReasoning === undefined) {
    return coreEffort === undefined ? undefined : { effort: coreEffort };
  }
  const providerReasoning =
    parseValidOpenAIResponsesReasoningOption(rawReasoning);
  if (providerReasoning === undefined) {
    return undefined;
  }
  const providerEffort = providerReasoning.effort;
  if (
    providerEffort !== undefined &&
    coreEffort !== undefined &&
    providerEffort !== coreEffort
  ) {
    return undefined;
  }
  const effort = providerEffort ?? coreEffort;
  const summary = providerReasoning.summary;
  if (effort === undefined && summary === undefined) {
    return undefined;
  }
  return {
    ...(effort !== undefined ? { effort } : {}),
    ...(summary !== undefined ? { summary } : {}),
  };
}

/** Dialect marker stored inside reasoning metadata to avoid cross-adapter reuse. */
export const OPENAI_RESPONSES_REASONING_DIALECT_ID =
  "openai-responses-reasoning";

export interface OpenAIResponsesReasoningMetadataTarget {
  readonly adapter: string;
  readonly model: string;
  readonly connection: string;
}

export interface OpenAIResponsesReasoningMetadataContent {
  readonly itemId: string;
  readonly encryptedContent: string;
}

/**
 * Creates provider metadata bound to one exact adapter/model/connection for a
 * Responses reasoning item. The dialect and kind intentionally live inside the
 * opaque data payload so foreign dialects are never replayed.
 */
export function createOpenAIResponsesReasoningMetadata(
  target: OpenAIResponsesReasoningMetadataTarget,
  content: OpenAIResponsesReasoningMetadataContent,
): ProviderMetadata {
  return [
    {
      adapter: target.adapter,
      model: target.model,
      connection: target.connection,
      data: {
        kind: "reasoning",
        dialect: OPENAI_RESPONSES_REASONING_DIALECT_ID,
        itemId: content.itemId,
        encryptedContent: content.encryptedContent,
      },
    },
  ];
}

/**
 * Selects replayable reasoning item payloads for the exact
 * adapter/model/connection target. Entries that are malformed, foreign,
 * legacy, dialect/kind mismatched, missing non-empty item id or encrypted
 * content, or over the metadata entry bound are dropped instead of throwing
 * during history mapping.
 */
export function selectOpenAIResponsesReasoningMetadata(
  metadata: ProviderMetadata | undefined,
  target: OpenAIResponsesReasoningMetadataTarget,
): OpenAIResponsesReasoningMetadataContent[] {
  if (
    !Array.isArray(metadata) ||
    typeof target.adapter !== "string" ||
    target.adapter === "" ||
    typeof target.model !== "string" ||
    target.model === "" ||
    typeof target.connection !== "string" ||
    target.connection === ""
  ) {
    return [];
  }
  const matching: OpenAIResponsesReasoningMetadataContent[] = [];
  for (const entry of metadata) {
    if (!isJsonRecord(entry)) {
      continue;
    }
    if (
      entry.adapter !== target.adapter ||
      entry.model !== target.model ||
      entry.connection !== target.connection
    ) {
      continue;
    }
    if (
      providerMetadataEntryByteLength(entry as ProviderMetadataEntry) >
      MAX_PROVIDER_METADATA_ENTRY_BYTES
    ) {
      continue;
    }
    const data = entry.data;
    if (!isJsonRecord(data)) {
      continue;
    }
    if (
      data.kind !== "reasoning" ||
      data.dialect !== OPENAI_RESPONSES_REASONING_DIALECT_ID
    ) {
      continue;
    }
    if (
      typeof data.itemId !== "string" ||
      data.itemId.trim() === "" ||
      typeof data.encryptedContent !== "string" ||
      data.encryptedContent.trim() === ""
    ) {
      continue;
    }
    matching.push({
      itemId: data.itemId,
      encryptedContent: data.encryptedContent,
    });
  }
  return matching;
}
