import type { Message, ProviderMetadata } from "@mini-agent/core";
import { isJsonRecord, type JsonRecord } from "./usage.js";

export interface DialectMetadataTarget {
  readonly adapter: string;
  readonly model: string;
  readonly connection: string;
  readonly dialectId: string;
}

/**
 * Creates provider metadata bound to one adapter, model, and connection. The
 * dialect id lives inside the opaque data payload so switching dialects never
 * reuses another dialect's reasoning state.
 */
export function createDialectReasoningMetadata(
  target: DialectMetadataTarget,
  data: JsonRecord = {},
): ProviderMetadata {
  return [
    {
      adapter: target.adapter,
      model: target.model,
      connection: target.connection,
      data: { ...data, dialect: target.dialectId },
    },
  ];
}

/**
 * Returns matching metadata data records for the exact
 * adapter/model/connection/dialect target. Foreign, legacy, or malformed
 * entries are ignored.
 */
export function selectDialectMetadata(
  metadata: ProviderMetadata | undefined,
  target: DialectMetadataTarget,
): JsonRecord[] {
  if (!Array.isArray(metadata)) {
    return [];
  }
  const matching: JsonRecord[] = [];
  for (const entry of metadata) {
    if (
      !isJsonRecord(entry) ||
      entry.adapter !== target.adapter ||
      entry.model !== target.model ||
      entry.connection !== target.connection ||
      !isJsonRecord(entry.data) ||
      entry.data.dialect !== target.dialectId
    ) {
      continue;
    }
    matching.push(entry.data);
  }
  return matching;
}

function effectiveMetadata(
  partMetadata: ProviderMetadata | undefined,
  messageMetadata: ProviderMetadata | undefined,
): ProviderMetadata | undefined {
  // A part that explicitly carries metadata is authoritative, including
  // foreign metadata; only an unbound part falls back to message metadata.
  return partMetadata !== undefined ? partMetadata : messageMetadata;
}

/** Returns reasoning_content only for a matching DeepSeek-bound assistant message. */
export function selectDeepSeekReasoningContent(
  message: Message,
  target: DialectMetadataTarget,
): string | undefined {
  if (message.role !== "assistant") {
    return undefined;
  }
  let matched = false;
  let content = "";
  for (const part of message.parts) {
    if (part.type !== "reasoning") {
      continue;
    }
    const metadata = effectiveMetadata(
      part.providerMetadata,
      message.providerMetadata,
    );
    if (selectDialectMetadata(metadata, target).length === 0) {
      continue;
    }
    matched = true;
    if (typeof part.text === "string") {
      content += part.text;
    }
  }
  return matched && content !== "" ? content : undefined;
}

/** Returns reasoning_details only for matching OpenRouter-bound reasoning parts. */
export function selectOpenRouterReasoningDetails(
  message: Message,
  target: DialectMetadataTarget,
): readonly unknown[] | undefined {
  if (message.role !== "assistant") {
    return undefined;
  }
  const arrays: (readonly unknown[])[] = [];
  for (const part of message.parts) {
    if (part.type !== "reasoning") {
      continue;
    }
    const metadata = effectiveMetadata(
      part.providerMetadata,
      message.providerMetadata,
    );
    arrays.push(
      ...findReasoningDetails(selectDialectMetadata(metadata, target)),
    );
  }
  arrays.push(
    ...findReasoningDetails(
      selectDialectMetadata(message.providerMetadata, target),
    ),
  );
  if (arrays.length === 0) {
    return undefined;
  }
  if (arrays.length === 1) {
    return arrays[0];
  }
  const combined: unknown[] = [];
  const seen = new Set<string>();
  for (const entry of arrays.flat()) {
    const key = JSON.stringify(entry);
    if (key !== undefined && !seen.has(key)) {
      seen.add(key);
      combined.push(entry);
    }
  }
  return combined;
}

function findReasoningDetails(
  records: readonly JsonRecord[],
): readonly (readonly unknown[])[] {
  const arrays: (readonly unknown[])[] = [];
  for (const record of records) {
    if (Array.isArray(record.reasoning_details)) {
      arrays.push(record.reasoning_details);
    } else if (Array.isArray(record.reasoningDetails)) {
      arrays.push(record.reasoningDetails);
    }
  }
  return arrays;
}
