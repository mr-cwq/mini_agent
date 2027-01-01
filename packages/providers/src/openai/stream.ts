import {
  boundRawFinishReason,
  type FinishReason,
  MAX_CITATIONS_PER_MESSAGE,
  MAX_PROVIDER_OUTPUT_TEXT_BYTES,
  normalizeFinishReason,
  type ProviderError,
  type ProviderEvent,
  type Usage,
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
import { normalizeOpenAIAnnotations } from "./citations.js";
import { OPENAI_COMPATIBLE_ADAPTER_ID } from "./constants.js";
import type {
  OpenAICompatibleDialectDefinition,
  OpenAICompatibleStreamReasoningHandler,
} from "./dialects.js";
import {
  isJsonRecord,
  type JsonRecord,
  normalizeChatUsage,
  usageEquals,
} from "./usage.js";

export const MAX_OPENAI_TOOL_CALL_INDEX = 512;
export const MAX_OPENAI_TOOL_CALL_ARGUMENT_BYTES = 4 * 1024 * 1024;

interface PendingToolCall {
  id?: string;
  name?: string;
  arguments: string;
  argumentBytes: number;
}

const UTF8_ENCODER = new TextEncoder();

export interface OpenAICompatibleChatStreamOptions {
  readonly transport: ProviderHttpTransport;
  readonly response: ProviderHttpResponse;
  readonly context: ProviderAttemptContext;
  readonly errorMetadata: ProviderTransportErrorMetadata;
  /** Dialect definition supplying streamed reasoning hooks. */
  readonly dialect?: OpenAICompatibleDialectDefinition;
  /** Adapter id bound into opaque reasoning metadata. */
  readonly adapterName?: string;
  /** Connection bound into opaque reasoning metadata. */
  readonly connection?: string;
  /** Request model bound into opaque reasoning metadata. */
  readonly model?: string;
  /** Whether URL citation annotations are mapped for this dialect/provider. */
  readonly enableCitations?: boolean;
}

/**
 * Parses an OpenAI Chat Completions SSE response into normalized provider
 * events. Malformed framing or semantic conflicts fail closed as non-retryable
 * protocol errors; unknown additive fields are ignored.
 */
export async function* streamOpenAICompatibleChat(
  options: OpenAICompatibleChatStreamOptions,
): AsyncGenerator<ProviderEvent> {
  const { transport, response, context, errorMetadata } = options;
  const adapterName = options.adapterName ?? OPENAI_COMPATIBLE_ADAPTER_ID;
  const model = options.model ?? errorMetadata.model ?? "unknown-model";
  const enableCitations = options.enableCitations !== false;
  const fail = (message: string): ProviderError =>
    createProtocolError(message, errorMetadata);
  const reasoningHandler = options.dialect?.createStreamReasoningHandler?.({
    target: {
      adapter: adapterName,
      model,
      connection: options.connection ?? adapterName,
      dialectId: options.dialect.id,
    },
    fail,
  });

  const pending = new Map<number, PendingToolCall>();
  const usedToolCallIds = new Set<string>();
  const outputTextBudget = { bytes: 0 };
  let rawFinishReason: string | undefined;
  let normalizedFinishReason: FinishReason | undefined;
  let bufferedUsage: Usage | undefined;
  let terminatedByDone = false;
  let sawEvent = false;
  const citationBudget = { remaining: MAX_CITATIONS_PER_MESSAGE };

  const takeReasoningEnd = (): ProviderEvent | undefined => {
    if (reasoningHandler?.isActive() !== true) {
      return undefined;
    }
    const end = reasoningHandler.flush();
    if (end === undefined) {
      return undefined;
    }
    return {
      type: "reasoning_end",
      ...(end.summary !== undefined && end.summary !== ""
        ? { summary: end.summary }
        : {}),
      ...(end.providerMetadata !== undefined
        ? { providerMetadata: end.providerMetadata }
        : {}),
    };
  };

  const flushInto = (events: ProviderEvent[]): void => {
    const event = takeReasoningEnd();
    if (event !== undefined) {
      events.push(event);
    }
  };

  for await (const sseEvent of transport.streamSse(response, context)) {
    sawEvent = true;
    const data = sseEvent.data.trim();
    if (data === "[DONE]") {
      terminatedByDone = true;
      break;
    }

    const chunk = parseChunk(data, fail);
    const chunkEvents: ProviderEvent[] = [];
    processChunk({
      chunk,
      pending,
      usedToolCallIds,
      outputTextBudget,
      fail,
      events: chunkEvents,
      citationBudget,
      enableCitations,
      reasoningHandler,
      flushReasoning: () => flushInto(chunkEvents),
      setFinishReason: (raw, normalized) => {
        if (
          normalizedFinishReason !== undefined &&
          normalizedFinishReason !== normalized
        ) {
          throw fail("Provider stream contained conflicting finish reasons.");
        }
        if (normalizedFinishReason === undefined) {
          normalizedFinishReason = normalized;
          rawFinishReason = raw;
        }
      },
      setUsage: (usage) => {
        if (bufferedUsage !== undefined && !usageEquals(bufferedUsage, usage)) {
          throw fail("Provider stream contained conflicting usage values.");
        }
        if (bufferedUsage === undefined) {
          bufferedUsage = usage;
        }
      },
    });
    for (const event of chunkEvents) {
      yield event;
    }
  }

  if (!sawEvent) {
    throw fail("Provider stream ended without any SSE data events.");
  }

  if (reasoningHandler?.isActive() === true) {
    const endEvents: ProviderEvent[] = [];
    flushInto(endEvents);
    for (const event of endEvents) {
      yield event;
    }
  }

  const ordered = [...pending.entries()].sort(
    ([left], [right]) => left - right,
  );
  for (const [, entry] of ordered) {
    if (entry.name === undefined || entry.name === "") {
      throw fail("Provider stream ended with a tool call missing a name.");
    }
  }
  for (const [index, entry] of ordered) {
    yield {
      type: "tool_call_end",
      index,
      id: entry.id ?? `call_${index}`,
      name: entry.name as string,
      arguments: entry.arguments,
    };
  }

  if (bufferedUsage !== undefined) {
    yield { type: "usage", usage: bufferedUsage };
  }

  const boundedRawFinishReason = boundRawFinishReason(rawFinishReason);
  yield {
    type: "done",
    finishReason: terminatedByDone
      ? (normalizedFinishReason ?? null)
      : (normalizedFinishReason ?? "incomplete"),
    ...(boundedRawFinishReason === undefined
      ? {}
      : { rawFinishReason: boundedRawFinishReason }),
  };
}

function parseChunk(
  data: string,
  fail: (message: string) => ProviderError,
): JsonRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw fail("Provider stream contained malformed JSON SSE data.");
  }
  if (!isJsonRecord(parsed)) {
    throw fail("Provider stream contained malformed JSON SSE data.");
  }
  return parsed;
}

interface ProcessChunkInput {
  readonly chunk: JsonRecord;
  readonly pending: Map<number, PendingToolCall>;
  readonly usedToolCallIds: Set<string>;
  readonly outputTextBudget: { bytes: number };
  readonly fail: (message: string) => ProviderError;
  readonly events: ProviderEvent[];
  readonly citationBudget: { remaining: number };
  readonly enableCitations: boolean;
  readonly reasoningHandler: OpenAICompatibleStreamReasoningHandler | undefined;
  readonly flushReasoning: () => void;
  readonly setFinishReason: (raw: string, normalized: FinishReason) => void;
  readonly setUsage: (usage: Usage) => void;
}

function processChunk(input: ProcessChunkInput): void {
  const { chunk, fail } = input;
  const rawChoices = chunk.choices;
  if (rawChoices !== undefined && rawChoices !== null) {
    if (!Array.isArray(rawChoices)) {
      throw fail("Provider stream contained an invalid choices field.");
    }
    if (rawChoices.length > 1) {
      throw fail("Provider stream contained multiple choices.");
    }
    if (rawChoices.length === 1) {
      processChoice(rawChoices[0], input);
    }
  }

  const rawUsage = chunk.usage;
  if (rawUsage !== undefined && rawUsage !== null) {
    if (!isJsonRecord(rawUsage)) {
      throw fail("Provider stream contained an invalid usage field.");
    }
    input.setUsage(normalizeChatUsage(rawUsage, fail));
  }
}

function processChoice(rawChoice: unknown, input: ProcessChunkInput): void {
  const { fail, pending } = input;
  const choice = expectRecord(rawChoice, fail, "choice");
  const rawIndex = choice.index;
  if (rawIndex !== undefined && rawIndex !== null) {
    if (
      typeof rawIndex !== "number" ||
      !Number.isSafeInteger(rawIndex) ||
      rawIndex !== 0
    ) {
      throw fail("Provider stream contained a non-zero choice index.");
    }
  }

  const rawFinish = choice.finish_reason;
  if (rawFinish !== undefined && rawFinish !== null) {
    if (typeof rawFinish !== "string") {
      throw fail("Provider stream contained an invalid finish_reason field.");
    }
    if (rawFinish.trim() !== "") {
      const normalized = normalizeFinishReason(rawFinish);
      if (normalized !== null) {
        input.setFinishReason(rawFinish, normalized);
      }
    }
  }

  const rawDelta = choice.delta;
  let messageRecord: JsonRecord | undefined;
  const rawMessage = choice.message;
  if (rawMessage !== undefined && rawMessage !== null) {
    messageRecord = expectRecord(rawMessage, fail, "message");
  }
  if (rawDelta !== undefined && rawDelta !== null) {
    const delta = expectRecord(rawDelta, fail, "delta");
    const nonReasoningEvents: ProviderEvent[] = [];
    const rawContent = delta.content;
    if (rawContent !== undefined && rawContent !== null) {
      if (typeof rawContent !== "string") {
        throw fail("Provider stream contained an invalid content delta.");
      }
      if (rawContent !== "") {
        const contentBytes = UTF8_ENCODER.encode(rawContent).byteLength;
        if (
          input.outputTextBudget.bytes + contentBytes >
          MAX_PROVIDER_OUTPUT_TEXT_BYTES
        ) {
          throw fail(
            `Provider stream exceeded the maximum accumulated output text of ${MAX_PROVIDER_OUTPUT_TEXT_BYTES} bytes.`,
          );
        }
        input.outputTextBudget.bytes += contentBytes;
        nonReasoningEvents.push({ type: "text_delta", text: rawContent });
      }
    }

    const rawToolCalls = delta.tool_calls;
    if (rawToolCalls !== undefined && rawToolCalls !== null) {
      if (!Array.isArray(rawToolCalls)) {
        throw fail("Provider stream contained an invalid tool_calls delta.");
      }
      for (const rawToolCall of rawToolCalls) {
        nonReasoningEvents.push(
          processToolCallDelta(
            rawToolCall,
            pending,
            input.usedToolCallIds,
            fail,
          ),
        );
      }
    }

    const deltaReasoningEvents =
      input.reasoningHandler?.processDelta(delta) ?? [];
    input.events.push(...deltaReasoningEvents);
    if (messageRecord !== undefined) {
      const messageReasoningEvents =
        input.reasoningHandler?.processMessage?.(messageRecord) ?? [];
      input.events.push(...messageReasoningEvents);
    }
    if (nonReasoningEvents.length > 0) {
      input.flushReasoning();
      input.events.push(...nonReasoningEvents);
    }
    if (delta.annotations !== undefined) {
      input.flushReasoning();
      appendCitations(delta.annotations, input);
    }
    if (messageRecord?.annotations !== undefined) {
      input.flushReasoning();
      appendCitations(messageRecord.annotations, input);
    }
  } else if (messageRecord !== undefined) {
    const messageReasoningEvents =
      input.reasoningHandler?.processMessage?.(messageRecord) ?? [];
    input.events.push(...messageReasoningEvents);
    if (messageRecord.annotations !== undefined) {
      input.flushReasoning();
      appendCitations(messageRecord.annotations, input);
    }
  }
}

function appendCitations(
  rawAnnotations: unknown,
  input: ProcessChunkInput,
): void {
  if (!input.enableCitations || rawAnnotations === undefined) {
    return;
  }
  const citations = normalizeOpenAIAnnotations(rawAnnotations, {
    limit: input.citationBudget.remaining,
  });
  if (citations.length === 0) {
    return;
  }
  input.citationBudget.remaining -= citations.length;
  input.events.push({ type: "citations", citations });
}

function processToolCallDelta(
  rawToolCall: unknown,
  pending: Map<number, PendingToolCall>,
  usedToolCallIds: Set<string>,
  fail: (message: string) => ProviderError,
): ProviderEvent {
  const toolCall = expectRecord(rawToolCall, fail, "tool_call");
  const rawIndex = toolCall.index;
  let index: number;
  if (rawIndex === undefined || rawIndex === null) {
    index = 0;
  } else if (
    typeof rawIndex === "number" &&
    Number.isSafeInteger(rawIndex) &&
    rawIndex >= 0 &&
    rawIndex < MAX_OPENAI_TOOL_CALL_INDEX
  ) {
    index = rawIndex;
  } else {
    throw fail(
      `Provider stream contained a tool call index outside the maximum of ${MAX_OPENAI_TOOL_CALL_INDEX} indices (0-${MAX_OPENAI_TOOL_CALL_INDEX - 1}).`,
    );
  }

  const existing = pending.get(index);
  const entry: PendingToolCall = existing ?? {
    arguments: "",
    argumentBytes: 0,
  };
  const id = readOptionalString(toolCall.id, fail, "tool call id");
  const fn = readOptionalRecord(toolCall.function, fail, "tool call function");
  const name =
    fn === undefined
      ? undefined
      : readOptionalString(fn.name, fail, "tool call function name");
  const argumentsDelta =
    fn === undefined
      ? undefined
      : readOptionalString(fn.arguments, fail, "tool call function arguments");

  if (id !== undefined && id !== "") {
    if (entry.id !== undefined && entry.id !== id) {
      throw fail("Provider stream changed a tool call id for one index.");
    }
    if (entry.id === undefined) {
      if (usedToolCallIds.has(id)) {
        throw fail("Provider stream contained a duplicate tool call id.");
      }
      usedToolCallIds.add(id);
    }
    entry.id = id;
  }
  if (name !== undefined && name !== "") {
    if (entry.name !== undefined && entry.name !== name) {
      throw fail("Provider stream changed a tool call name for one index.");
    }
    entry.name = name;
  }
  if (argumentsDelta !== undefined && argumentsDelta !== "") {
    const deltaBytes = UTF8_ENCODER.encode(argumentsDelta).byteLength;
    if (
      entry.argumentBytes + deltaBytes >
      MAX_OPENAI_TOOL_CALL_ARGUMENT_BYTES
    ) {
      throw fail(
        `Provider stream exceeded the maximum accumulated tool call arguments of ${MAX_OPENAI_TOOL_CALL_ARGUMENT_BYTES} bytes.`,
      );
    }
    entry.argumentBytes += deltaBytes;
    entry.arguments += argumentsDelta;
  }
  pending.set(index, entry);

  return {
    type: "tool_call_delta",
    index,
    ...(id !== undefined && id !== "" ? { id } : {}),
    ...(name !== undefined && name !== "" ? { name } : {}),
    ...(argumentsDelta !== undefined && argumentsDelta !== ""
      ? { argumentsDelta }
      : {}),
  };
}

function expectRecord(
  value: unknown,
  fail: (message: string) => ProviderError,
  label: string,
): JsonRecord {
  if (!isJsonRecord(value)) {
    throw fail(`Provider stream contained an invalid ${label} field.`);
  }
  return value;
}

function readOptionalRecord(
  value: unknown,
  fail: (message: string) => ProviderError,
  label: string,
): JsonRecord | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  return expectRecord(value, fail, label);
}

function readOptionalString(
  value: unknown,
  fail: (message: string) => ProviderError,
  label: string,
): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw fail(`Provider stream contained an invalid ${label} field.`);
  }
  return value;
}
