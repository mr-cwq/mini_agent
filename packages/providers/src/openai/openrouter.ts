import {
  MAX_PROVIDER_METADATA_ENTRY_BYTES,
  type Message,
  type ProviderError,
  type ProviderEvent,
  type ProviderMetadata,
  type ProviderRequest,
  providerMetadataEntryByteLength,
} from "@mini-agent/core";
import type { OpenAICompatibleStreamReasoningHandler } from "./dialects.js";
import type { OpenAIMultimodalValidationOptions } from "./multimodal.js";
import type { ResolvedOpenAICompatibleProviderOptions } from "./provider-options.js";
import {
  createDialectReasoningMetadata,
  type DialectMetadataTarget,
  selectOpenRouterReasoningDetails,
} from "./reasoning.js";
import {
  isJsonRecord,
  isNonNegativeSafeInteger,
  type JsonRecord,
} from "./usage.js";

export const OPENROUTER_MULTIMODAL_OPTIONS: OpenAIMultimodalValidationOptions =
  {
    allowToolResultAttachments: true,
    dialectLabel: "openrouter",
  };

export function applyOpenRouterReasoningOptions(
  request: ProviderRequest,
  options: ResolvedOpenAICompatibleProviderOptions,
  body: Record<string, unknown>,
): void {
  const effort =
    options.reasoningEffort ?? request.generation?.reasoning?.effort;
  const maxTokens = request.generation?.reasoning?.budgetTokens;
  if (effort === undefined && maxTokens === undefined) {
    return;
  }
  body.reasoning = {
    ...(effort !== undefined ? { effort } : {}),
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
  };
}

export function mapOpenRouterAssistantReasoning(
  message: Message,
  target: DialectMetadataTarget,
): { readonly reasoning_details?: readonly unknown[] } {
  const details = selectOpenRouterReasoningDetails(message, target);
  return details === undefined ? {} : { reasoning_details: details };
}

export function createOpenRouterStreamReasoningHandler(input: {
  readonly target: DialectMetadataTarget;
  readonly fail: (message: string) => ProviderError;
}): OpenAICompatibleStreamReasoningHandler {
  const { target, fail } = input;
  let active = false;
  let sawReasoning = false;
  let hasDetails = false;
  let details: JsonRecord[] = [];
  let detailIndexes = new Map<string, number>();

  const accumulateEntry = (
    entry: JsonRecord,
    position: number,
  ): string | undefined => {
    const type = typeof entry.type === "string" ? entry.type : "";
    const entryIndex = isNonNegativeSafeInteger(entry.index)
      ? String(entry.index)
      : `p${position}`;
    const key = `${type}:${entryIndex}`;
    const existingPosition = detailIndexes.get(key);
    if (existingPosition === undefined) {
      detailIndexes.set(key, details.length);
      details.push({ ...entry });
      return undefined;
    }
    const existing = details[existingPosition] ?? {};
    const previousText =
      typeof existing.text === "string" ? existing.text : undefined;
    details[existingPosition] = mergeDetailRecord(existing, entry);
    return previousText;
  };

  const processMessage = (message: JsonRecord): ProviderEvent[] => {
    const rawDetails = message.reasoning_details;
    if (rawDetails === undefined || rawDetails === null) {
      return [];
    }
    if (!Array.isArray(rawDetails)) {
      throw fail(
        "Provider stream contained an invalid message reasoning_details.",
      );
    }
    const hadReasoning = sawReasoning || active;
    details = [];
    detailIndexes = new Map();
    const detailsDelta = processReasoningDetails(
      rawDetails,
      accumulateEntry,
      fail,
    );
    if (rawDetails.length > 0) {
      hasDetails = true;
      sawReasoning = true;
      if (!hadReasoning) {
        active = true;
        if (detailsDelta !== undefined && detailsDelta !== "") {
          return [{ type: "reasoning_delta", text: detailsDelta }];
        }
      }
    }
    return [];
  };

  return {
    processDelta(delta) {
      const events: ProviderEvent[] = [];
      const rawReasoning = delta.reasoning;
      let emittedReasoningText: string | undefined;
      if (rawReasoning !== undefined && rawReasoning !== null) {
        if (typeof rawReasoning !== "string") {
          throw fail("Provider stream contained an invalid reasoning delta.");
        }
        if (rawReasoning !== "") {
          emittedReasoningText = rawReasoning;
          sawReasoning = true;
          active = true;
          events.push({ type: "reasoning_delta", text: rawReasoning });
        }
      }
      const rawDetails = delta.reasoning_details;
      if (rawDetails !== undefined && rawDetails !== null) {
        if (!Array.isArray(rawDetails)) {
          throw fail(
            "Provider stream contained an invalid reasoning_details delta.",
          );
        }
        const detailsText = processReasoningDetails(
          rawDetails,
          accumulateEntry,
          fail,
        );
        if (rawDetails.length > 0) {
          hasDetails = true;
          sawReasoning = true;
          active = true;
        }
        if (
          detailsText !== undefined &&
          detailsText !== "" &&
          detailsText !== emittedReasoningText
        ) {
          events.push({ type: "reasoning_delta", text: detailsText });
        }
      }
      return events;
    },
    processMessage,
    isActive() {
      return active;
    },
    flush() {
      if (!active) {
        return undefined;
      }
      active = false;
      if (!sawReasoning && !hasDetails) {
        return undefined;
      }
      const metadata: ProviderMetadata = createDialectReasoningMetadata(
        target,
        details.length > 0 ? { reasoning_details: details } : {},
      );
      const entry = metadata[0];
      if (
        entry !== undefined &&
        providerMetadataEntryByteLength(entry) >
          MAX_PROVIDER_METADATA_ENTRY_BYTES
      ) {
        throw fail(
          `Provider reasoning_details metadata exceeded the maximum of ${MAX_PROVIDER_METADATA_ENTRY_BYTES} bytes.`,
        );
      }
      const summary = openRouterSummary(details);
      return {
        ...(summary !== undefined && summary !== "" ? { summary } : {}),
        providerMetadata: metadata,
      };
    },
  };
}

function processReasoningDetails(
  rawEntries: readonly unknown[],
  accumulateEntry: (entry: JsonRecord, position: number) => string | undefined,
  fail: (message: string) => ProviderError,
): string | undefined {
  const textParts: string[] = [];
  for (const [position, rawEntry] of rawEntries.entries()) {
    if (!isJsonRecord(rawEntry)) {
      throw fail(
        "Provider stream contained a malformed reasoning_details entry.",
      );
    }
    const entry: JsonRecord = { ...rawEntry };
    if (entry.text !== undefined && typeof entry.text !== "string") {
      throw fail(
        "Provider stream contained a malformed reasoning_details text field.",
      );
    }
    if (entry.summary !== undefined && typeof entry.summary !== "string") {
      throw fail(
        "Provider stream contained a malformed reasoning_details summary field.",
      );
    }
    const previousText = accumulateEntry(entry, position);
    const incomingText =
      typeof entry.text === "string" ? entry.text : undefined;
    if (incomingText !== undefined && incomingText !== "") {
      if (previousText === undefined) {
        textParts.push(incomingText);
      } else {
        const delta = incrementalText(previousText, incomingText);
        if (delta !== "") {
          textParts.push(delta);
        }
      }
    }
  }
  return textParts.length > 0 ? textParts.join("") : undefined;
}

function incrementalText(previous: string, incoming: string): string {
  if (incoming === "" || incoming === previous) {
    return "";
  }
  if (incoming.startsWith(previous)) {
    return incoming.slice(previous.length);
  }
  if (previous.endsWith(incoming)) {
    return "";
  }
  return incoming;
}

function mergeDetailRecord(
  existing: JsonRecord,
  incoming: JsonRecord,
): JsonRecord {
  const merged: JsonRecord = { ...existing };
  for (const [key, value] of Object.entries(incoming)) {
    const current = merged[key];
    if (typeof value === "string" && typeof current === "string") {
      merged[key] = mergeDetailString(current, value);
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

function mergeDetailString(existing: string, incoming: string): string {
  if (incoming === "" || incoming === existing) {
    return existing;
  }
  if (incoming.startsWith(existing)) {
    return incoming;
  }
  if (existing.endsWith(incoming)) {
    return existing;
  }
  return existing + incoming;
}

function openRouterSummary(details: readonly JsonRecord[]): string | undefined {
  const summaries: string[] = [];
  for (const entry of details) {
    if (typeof entry.summary === "string" && entry.summary !== "") {
      summaries.push(entry.summary);
    }
  }
  return summaries.length > 0 ? summaries.join("") : undefined;
}
