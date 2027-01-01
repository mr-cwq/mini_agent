import {
  boundRawFinishReason,
  type FinishReason,
  MAX_MESSAGE_PROVIDER_METADATA_BYTES,
  MAX_PROVIDER_METADATA_ENTRY_BYTES,
  type ProviderError,
  type ProviderEvent,
  type ProviderMetadata,
  type ProviderMetadataEntry,
  providerMetadataEntryByteLength,
} from "@mini-agent/core";
import type { ProviderAttemptContext } from "../attempt.js";
import {
  createProtocolError,
  type ProviderTransportErrorMetadata,
} from "../transport/errors.js";
import type {
  ProviderHttpResponse,
  ProviderHttpTransport,
} from "../transport/index.js";
import {
  accumulateGoogleGeminiCitationMetadata,
  appendGoogleGeminiCitationTextPart,
  createGoogleGeminiCitationState,
  finalizeGoogleGeminiCitations,
  type GoogleGeminiCitationState,
  recordGoogleGeminiCitationResponsePart,
} from "./citations.js";
import {
  GOOGLE_GEMINI_ADAPTER_ID,
  GOOGLE_GEMINI_DEFAULT_API_VERSION,
  MAX_GOOGLE_GEMINI_OUTPUT_TEXT_BYTES,
  MAX_GOOGLE_GEMINI_PARTS_PER_CHUNK,
  MAX_GOOGLE_GEMINI_REASONING_BYTES,
  MAX_GOOGLE_GEMINI_STREAM_PARTS,
} from "./constants.js";
import { createGoogleGeminiStreamError } from "./errors.js";
import { mapGoogleGeminiFinishReason } from "./finish.js";
import { isJsonRecord, type JsonRecord, utf8ByteLength } from "./json.js";
import {
  createGoogleGeminiThoughtSignatureMetadataEntry,
  type GoogleGeminiThoughtSignaturePartKind,
  parseGoogleGeminiThoughtSignature,
} from "./thinking.js";
import {
  createGoogleGeminiToolCallIdMetadataEntry,
  type GoogleGeminiToolCallIdMetadataTarget,
  parseGoogleGeminiFunctionCallPart,
  synthesizeUniqueGoogleGeminiToolCallId,
} from "./tools.js";
import {
  type GoogleGeminiUsageSnapshot,
  googleGeminiUsageToUsage,
  hasGoogleGeminiUsage,
  mergeGoogleGeminiUsage,
  parseGoogleGeminiUsage,
} from "./usage.js";

export interface GoogleGeminiStreamOptions {
  readonly transport: ProviderHttpTransport;
  readonly response: ProviderHttpResponse;
  readonly context: ProviderAttemptContext;
  readonly errorMetadata: ProviderTransportErrorMetadata;
  readonly adapterName?: string;
  readonly connection?: string;
  readonly model?: string;
  readonly apiVersion?: string;
}

type GoogleGeminiFail = (message: string) => ProviderError;

interface StreamToolState {
  nextIndex: number;
  readonly usedIds: Set<string>;
}

interface StreamPartState {
  nextIndex: number;
  activeKind?: "text" | "thought";
  activeIndex?: number;
  readonly signedIndexes: Set<number>;
}

interface StreamMetadataState {
  readonly target: GoogleGeminiToolCallIdMetadataTarget;
  readonly entries: ProviderMetadataEntry[];
  bytes: number;
}

interface StreamBudget {
  outputTextBytes: number;
  reasoningBytes: number;
  parts: number;
  readonly tools: StreamToolState;
  readonly partState: StreamPartState;
  readonly metadata: StreamMetadataState;
  readonly citations: GoogleGeminiCitationState;
}

function appendStreamMetadataEntry(
  metadata: StreamMetadataState,
  entry: ProviderMetadataEntry,
  label: string,
  fail: GoogleGeminiFail,
): void {
  const entryBytes = providerMetadataEntryByteLength(entry);
  if (entryBytes > MAX_PROVIDER_METADATA_ENTRY_BYTES) {
    throw fail(
      `Google Gemini stream ${label} metadata exceeded the maximum entry size of ${MAX_PROVIDER_METADATA_ENTRY_BYTES} bytes.`,
    );
  }
  if (metadata.bytes + entryBytes > MAX_MESSAGE_PROVIDER_METADATA_BYTES) {
    throw fail(
      `Google Gemini stream ${label} metadata exceeded the maximum response metadata size of ${MAX_MESSAGE_PROVIDER_METADATA_BYTES} bytes.`,
    );
  }
  metadata.bytes += entryBytes;
  metadata.entries.push(entry);
}

function recordGoogleGeminiThoughtSignature(
  budget: StreamBudget,
  partIndex: number,
  partKind: GoogleGeminiThoughtSignaturePartKind,
  signature: string,
  fail: GoogleGeminiFail,
): void {
  if (budget.partState.signedIndexes.has(partIndex)) {
    throw fail(
      "Google Gemini stream contained duplicate thoughtSignature metadata for one content part.",
    );
  }
  const entry = createGoogleGeminiThoughtSignatureMetadataEntry(
    budget.metadata.target,
    { partIndex, partKind, signature },
  );
  appendStreamMetadataEntry(budget.metadata, entry, "thought-signature", fail);
  budget.partState.signedIndexes.add(partIndex);
}

function parsePromptBlockReason(
  record: JsonRecord,
  fail: GoogleGeminiFail,
): string | undefined {
  if (
    !Object.hasOwn(record, "promptFeedback") ||
    record.promptFeedback === undefined
  ) {
    return undefined;
  }
  const feedback = record.promptFeedback;
  if (!isJsonRecord(feedback)) {
    throw fail(
      "Google Gemini stream contained an invalid promptFeedback field.",
    );
  }
  if (
    !Object.hasOwn(feedback, "blockReason") ||
    feedback.blockReason === undefined
  ) {
    return undefined;
  }
  const blockReason = feedback.blockReason;
  if (typeof blockReason !== "string" || blockReason.trim() === "") {
    throw fail(
      "Google Gemini stream contained an invalid promptFeedback.blockReason.",
    );
  }
  return blockReason.trim();
}

function prepareCandidateEvents(
  candidate: JsonRecord,
  budget: StreamBudget,
  reasoningOpen: boolean,
  fail: GoogleGeminiFail,
): {
  readonly candidateFinish: string | undefined;
  readonly events: readonly ProviderEvent[];
  readonly reasoningOpen: boolean;
} {
  if (
    Object.hasOwn(candidate, "index") &&
    candidate.index !== undefined &&
    candidate.index !== 0
  ) {
    throw fail(
      "Google Gemini stream contained a candidate index other than 0.",
    );
  }

  let candidateFinish: string | undefined;
  if (
    Object.hasOwn(candidate, "finishReason") &&
    candidate.finishReason !== undefined
  ) {
    if (
      typeof candidate.finishReason !== "string" ||
      candidate.finishReason.trim() === ""
    ) {
      throw fail("Google Gemini stream contained an invalid finishReason.");
    }
    candidateFinish = candidate.finishReason.trim();
  }

  const hasContent =
    Object.hasOwn(candidate, "content") && candidate.content !== undefined;
  const hasCitationMetadata =
    (Object.hasOwn(candidate, "groundingMetadata") &&
      candidate.groundingMetadata !== undefined) ||
    (Object.hasOwn(candidate, "citationMetadata") &&
      candidate.citationMetadata !== undefined);
  if (!hasContent && candidateFinish === undefined && !hasCitationMetadata) {
    throw fail(
      "Google Gemini stream contained a malformed candidate without content or finishReason.",
    );
  }

  const events: ProviderEvent[] = [];
  let openReasoning = reasoningOpen;
  if (hasContent) {
    const content = candidate.content;
    if (!isJsonRecord(content)) {
      throw fail(
        "Google Gemini stream contained an invalid candidate content field.",
      );
    }
    if (Object.hasOwn(content, "role") && content.role !== undefined) {
      if (content.role !== "model") {
        throw fail(
          "Google Gemini stream contained an unsupported candidate content role.",
        );
      }
    }
    if (!Object.hasOwn(content, "parts") || !Array.isArray(content.parts)) {
      throw fail(
        "Google Gemini stream contained candidate content without a parts array.",
      );
    }
    const parts = content.parts;
    if (parts.length > MAX_GOOGLE_GEMINI_PARTS_PER_CHUNK) {
      throw fail(
        `Google Gemini stream chunk exceeded the maximum of ${MAX_GOOGLE_GEMINI_PARTS_PER_CHUNK} content parts.`,
      );
    }

    for (const rawPart of parts) {
      budget.parts += 1;
      if (budget.parts > MAX_GOOGLE_GEMINI_STREAM_PARTS) {
        throw fail(
          `Google Gemini stream exceeded the maximum of ${MAX_GOOGLE_GEMINI_STREAM_PARTS} content parts.`,
        );
      }
      if (!isJsonRecord(rawPart)) {
        throw fail("Google Gemini stream contained a malformed content part.");
      }
      if (
        Object.hasOwn(rawPart, "thought") &&
        rawPart.thought !== undefined &&
        typeof rawPart.thought !== "boolean"
      ) {
        throw fail("Google Gemini stream contained a malformed thought flag.");
      }
      const signature = parseGoogleGeminiThoughtSignature(rawPart, fail);
      const hasFunctionCall =
        Object.hasOwn(rawPart, "functionCall") &&
        rawPart.functionCall !== undefined;
      const hasText =
        Object.hasOwn(rawPart, "text") && rawPart.text !== undefined;
      if (hasFunctionCall) {
        if (hasText) {
          throw fail(
            "Google Gemini stream content part cannot contain both text and functionCall.",
          );
        }
        if (rawPart.thought === true) {
          throw fail(
            "Google Gemini stream functionCall part cannot be marked as thought.",
          );
        }
        const call = parseGoogleGeminiFunctionCallPart(rawPart, fail);
        const callIndex = budget.tools.nextIndex;
        budget.tools.nextIndex += 1;
        let id: string;
        let origin: "provider" | "synthetic";
        if (call.providerId !== undefined) {
          if (budget.tools.usedIds.has(call.providerId)) {
            throw fail(
              "Google Gemini stream contained a duplicate functionCall id.",
            );
          }
          id = call.providerId;
          origin = "provider";
        } else {
          id = synthesizeUniqueGoogleGeminiToolCallId(
            callIndex,
            budget.tools.usedIds,
          );
          origin = "synthetic";
        }
        budget.tools.usedIds.add(id);
        const metadataEntry = createGoogleGeminiToolCallIdMetadataEntry(
          budget.metadata.target,
          { callIndex, callId: id, origin },
        );
        appendStreamMetadataEntry(
          budget.metadata,
          metadataEntry,
          "tool-call",
          fail,
        );
        const partIndex = budget.partState.nextIndex;
        budget.partState.nextIndex += 1;
        budget.partState.activeKind = undefined;
        budget.partState.activeIndex = undefined;
        recordGoogleGeminiCitationResponsePart(budget.citations, {
          kind: "functionCall",
        });
        if (signature !== undefined) {
          recordGoogleGeminiThoughtSignature(
            budget,
            partIndex,
            "functionCall",
            signature,
            fail,
          );
        }
        if (openReasoning) {
          events.push({ type: "reasoning_end" });
          openReasoning = false;
        }
        events.push({
          type: "tool_call_delta",
          index: callIndex,
          id,
          name: call.name,
          argumentsDelta: call.argumentsText,
        });
        events.push({
          type: "tool_call_end",
          index: callIndex,
          id,
          name: call.name,
          arguments: call.argumentsText,
        });
        continue;
      }
      if (typeof rawPart.text !== "string") {
        throw fail(
          signature !== undefined
            ? "Google Gemini stream contained a thoughtSignature without matching content metadata."
            : "Google Gemini stream contained an unsupported or malformed content part.",
        );
      }

      const text = rawPart.text;
      const bytes = utf8ByteLength(text);
      if (rawPart.thought === true) {
        if (budget.reasoningBytes + bytes > MAX_GOOGLE_GEMINI_REASONING_BYTES) {
          throw fail(
            `Google Gemini stream exceeded the maximum accumulated reasoning content of ${MAX_GOOGLE_GEMINI_REASONING_BYTES} bytes.`,
          );
        }
        budget.reasoningBytes += bytes;
        if (text === "") {
          if (signature !== undefined) {
            if (
              budget.partState.activeKind !== "thought" ||
              budget.partState.activeIndex === undefined
            ) {
              throw fail(
                "Google Gemini stream contained a thoughtSignature without a matching thought part.",
              );
            }
            recordGoogleGeminiThoughtSignature(
              budget,
              budget.partState.activeIndex,
              "thought",
              signature,
              fail,
            );
          }
          continue;
        }
        if (budget.partState.activeKind !== "thought") {
          budget.partState.activeKind = "thought";
          budget.partState.activeIndex = budget.partState.nextIndex;
          budget.partState.nextIndex += 1;
          recordGoogleGeminiCitationResponsePart(budget.citations, {
            kind: "thought",
          });
        }
        if (
          signature !== undefined &&
          budget.partState.activeIndex !== undefined
        ) {
          recordGoogleGeminiThoughtSignature(
            budget,
            budget.partState.activeIndex,
            "thought",
            signature,
            fail,
          );
        }
        openReasoning = true;
        events.push({ type: "reasoning_delta", text });
        continue;
      }

      if (openReasoning) {
        events.push({ type: "reasoning_end" });
        openReasoning = false;
        budget.partState.activeKind = undefined;
        budget.partState.activeIndex = undefined;
      }
      if (
        budget.outputTextBytes + bytes >
        MAX_GOOGLE_GEMINI_OUTPUT_TEXT_BYTES
      ) {
        throw fail(
          `Google Gemini stream exceeded the maximum accumulated output text of ${MAX_GOOGLE_GEMINI_OUTPUT_TEXT_BYTES} bytes.`,
        );
      }
      budget.outputTextBytes += bytes;
      if (text === "") {
        if (signature !== undefined) {
          if (
            budget.partState.activeKind !== "text" ||
            budget.partState.activeIndex === undefined
          ) {
            throw fail(
              "Google Gemini stream contained a thoughtSignature without a matching text part.",
            );
          }
          recordGoogleGeminiThoughtSignature(
            budget,
            budget.partState.activeIndex,
            "text",
            signature,
            fail,
          );
        }
        continue;
      }
      if (
        budget.partState.activeKind === "text" &&
        budget.partState.activeIndex !== undefined
      ) {
        appendGoogleGeminiCitationTextPart(
          budget.citations,
          budget.partState.activeIndex,
          text,
        );
      } else {
        budget.partState.activeKind = "text";
        budget.partState.activeIndex = budget.partState.nextIndex;
        budget.partState.nextIndex += 1;
        recordGoogleGeminiCitationResponsePart(budget.citations, {
          kind: "text",
          text,
        });
      }
      if (
        signature !== undefined &&
        budget.partState.activeIndex !== undefined
      ) {
        recordGoogleGeminiThoughtSignature(
          budget,
          budget.partState.activeIndex,
          "text",
          signature,
          fail,
        );
      }
      events.push({ type: "text_delta", text });
    }
  }

  return {
    candidateFinish,
    events,
    reasoningOpen: openReasoning,
  };
}

/**
 * Parses a Gemini `streamGenerateContent?alt=sse` response into normalized
 * provider events. Gemini streams full GenerateContentResponse chunks without
 * SSE event names or `[DONE]`; a single candidate at index 0 is supported.
 * Malformed chunks, unsupported parts, conflicting terminal state, missing
 * terminal finish/prompt block, and oversized output fail closed as
 * non-retryable protocol errors.
 */
export async function* streamGoogleGeminiContent(
  options: GoogleGeminiStreamOptions,
): AsyncGenerator<ProviderEvent> {
  const { transport, response, context, errorMetadata } = options;
  const fail: GoogleGeminiFail = (message) =>
    createProtocolError(message, errorMetadata);

  let sawEvent = false;
  let terminalSeen = false;
  let finishReason: FinishReason | undefined;
  let rawFinishReason: string | undefined;
  let usageSnapshot: GoogleGeminiUsageSnapshot | undefined;
  let reasoningOpen = false;
  const budget: StreamBudget = {
    outputTextBytes: 0,
    reasoningBytes: 0,
    parts: 0,
    tools: {
      nextIndex: 0,
      usedIds: new Set<string>(),
    },
    partState: {
      nextIndex: 0,
      signedIndexes: new Set<number>(),
    },
    metadata: {
      entries: [],
      bytes: 0,
      target: {
        adapter: options.adapterName ?? GOOGLE_GEMINI_ADAPTER_ID,
        model: options.model ?? errorMetadata.model ?? "unknown-model",
        connection:
          options.connection ?? options.adapterName ?? GOOGLE_GEMINI_ADAPTER_ID,
        apiVersion: options.apiVersion ?? GOOGLE_GEMINI_DEFAULT_API_VERSION,
      },
    },
    citations: createGoogleGeminiCitationState(),
  };

  for await (const sseEvent of transport.streamSse(response, context)) {
    sawEvent = true;
    if (sseEvent.event !== undefined) {
      throw fail("Google Gemini SSE stream must not contain event names.");
    }
    const data = sseEvent.data.trim();
    if (data === "[DONE]") {
      throw fail(
        "Google Gemini SSE stream must not contain the [DONE] marker.",
      );
    }
    if (data === "") {
      throw fail("Google Gemini SSE stream contained an empty data event.");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      throw fail("Google Gemini SSE stream contained malformed JSON SSE data.");
    }
    if (!isJsonRecord(parsed)) {
      throw fail(
        "Google Gemini SSE stream event payload must be a JSON object.",
      );
    }
    if (Object.hasOwn(parsed, "error")) {
      throw createGoogleGeminiStreamError(parsed.error, errorMetadata);
    }

    const hasCandidates =
      Object.hasOwn(parsed, "candidates") && parsed.candidates !== undefined;
    const hasPromptFeedback =
      Object.hasOwn(parsed, "promptFeedback") &&
      parsed.promptFeedback !== undefined;
    const hasUsage =
      Object.hasOwn(parsed, "usageMetadata") &&
      parsed.usageMetadata !== undefined;
    if (!hasCandidates && !hasPromptFeedback && !hasUsage) {
      throw fail(
        "Google Gemini stream chunk contained no candidates, promptFeedback, or usageMetadata.",
      );
    }

    const promptBlock = parsePromptBlockReason(parsed, fail);

    let candidates: readonly unknown[] = [];
    if (hasCandidates) {
      if (!Array.isArray(parsed.candidates)) {
        throw fail(
          "Google Gemini stream contained an invalid candidates field.",
        );
      }
      candidates = parsed.candidates;
      if (candidates.length > 1) {
        throw fail(
          "Google Gemini stream contained multiple candidates; only a single candidate is supported.",
        );
      }
    }

    if (promptBlock !== undefined && candidates.length > 0) {
      throw fail(
        "Google Gemini stream contained conflicting promptFeedback and candidate terminal state.",
      );
    }

    let candidateFinish: string | undefined;
    let events: readonly ProviderEvent[] = [];
    let nextReasoningOpen: boolean = reasoningOpen;
    if (candidates.length === 1) {
      const candidate = candidates[0];
      if (!isJsonRecord(candidate)) {
        throw fail("Google Gemini stream contained a malformed candidate.");
      }
      accumulateGoogleGeminiCitationMetadata(budget.citations, candidate);
      if (
        candidate.groundingMetadata === undefined &&
        candidate.citationMetadata === undefined
      ) {
        accumulateGoogleGeminiCitationMetadata(budget.citations, parsed);
      }
      const prepared = prepareCandidateEvents(
        candidate,
        budget,
        reasoningOpen,
        fail,
      );
      candidateFinish = prepared.candidateFinish;
      events = prepared.events;
      nextReasoningOpen = prepared.reasoningOpen;
    }

    if (terminalSeen) {
      if (candidates.length > 0) {
        throw fail(
          "Google Gemini stream contained candidate data after a terminal state.",
        );
      }
      if (promptBlock !== undefined) {
        throw fail(
          "Google Gemini stream contained a conflicting promptFeedback block after a terminal state.",
        );
      }
    }

    let mappedFinish: FinishReason | undefined;
    if (candidateFinish !== undefined) {
      mappedFinish = mapGoogleGeminiFinishReason(candidateFinish, {
        hasToolCalls: budget.tools.nextIndex > 0,
      });
      if (mappedFinish === undefined) {
        throw fail("Google Gemini stream contained an unknown finishReason.");
      }
    }

    const nextUsage = hasUsage
      ? parseGoogleGeminiUsage(parsed.usageMetadata, fail)
      : undefined;

    reasoningOpen = nextReasoningOpen;
    if (promptBlock !== undefined) {
      terminalSeen = true;
      finishReason = "content_filter";
      rawFinishReason = promptBlock;
    } else if (mappedFinish !== undefined) {
      terminalSeen = true;
      finishReason = mappedFinish;
      rawFinishReason = candidateFinish;
    }
    if (nextUsage !== undefined && hasGoogleGeminiUsage(nextUsage)) {
      usageSnapshot = mergeGoogleGeminiUsage(usageSnapshot, nextUsage);
    }

    for (const event of events) {
      yield event;
    }
  }

  if (!sawEvent) {
    throw fail("Google Gemini stream ended without any SSE data events.");
  }
  if (!terminalSeen) {
    throw fail(
      "Google Gemini stream ended without a terminal finishReason or promptFeedback block.",
    );
  }
  if (reasoningOpen) {
    reasoningOpen = false;
    yield { type: "reasoning_end" };
  }
  const citations = finalizeGoogleGeminiCitations(budget.citations);
  if (citations.length > 0) {
    yield { type: "citations", citations };
  }
  if (usageSnapshot !== undefined) {
    yield {
      type: "usage",
      usage: googleGeminiUsageToUsage(usageSnapshot, fail),
    };
  }
  const boundedRawFinishReason = boundRawFinishReason(rawFinishReason);
  const providerMetadata: ProviderMetadata | undefined =
    budget.metadata.entries.length > 0
      ? [...budget.metadata.entries]
      : undefined;
  yield {
    type: "done",
    finishReason: finishReason ?? "incomplete",
    ...(boundedRawFinishReason !== undefined
      ? { rawFinishReason: boundedRawFinishReason }
      : {}),
    ...(providerMetadata !== undefined ? { providerMetadata } : {}),
  };
}
