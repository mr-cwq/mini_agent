import {
  boundRawFinishReason,
  type FinishReason,
  MAX_CITATIONS_PER_MESSAGE,
  type ProviderError,
  type ProviderEvent,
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
import { normalizeOpenAIResponsesAnnotations } from "./citations.js";
import { createOpenAIResponsesStreamError } from "./errors.js";
import { mapOpenAIResponsesIncompleteReason } from "./finish.js";
import {
  isJsonRecord,
  isNonNegativeSafeInteger,
  type JsonRecord,
} from "./json.js";
import { parseOpenAIResponsesToolCallArguments } from "./messages.js";
import { normalizeOpenAIResponsesUsage } from "./usage.js";

export const MAX_OPENAI_RESPONSES_OUTPUT_ITEMS = 1024;
export const MAX_OPENAI_RESPONSES_CONTENT_PARTS = 1024;
export const MAX_OPENAI_RESPONSES_TOOL_CALL_ARGUMENT_BYTES = 4 * 1024 * 1024;

const UTF8_ENCODER = new TextEncoder();

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

type ResponsesFail = (message: string) => ProviderError;

interface ContentPartState {
  text: string;
  finalText: string | undefined;
}

interface MessageItemState {
  readonly kind: "message";
  itemId: string | undefined;
  readonly content: Map<number, ContentPartState>;
  done: boolean;
}

interface FunctionCallItemState {
  readonly kind: "function_call";
  readonly index: number;
  itemId: string | undefined;
  readonly callId: string;
  readonly name: string;
  arguments: string;
  argumentBytes: number;
  finalArguments: string | undefined;
  ended: boolean;
  done: boolean;
}

type OutputItemState = MessageItemState | FunctionCallItemState;

interface SequenceState {
  last: number | undefined;
}

interface CitationCollector {
  readonly enable: boolean;
  remaining: number;
  readonly seen: Set<string>;
}

export interface OpenAIResponsesStreamOptions {
  readonly transport: ProviderHttpTransport;
  readonly response: ProviderHttpResponse;
  readonly context: ProviderAttemptContext;
  readonly errorMetadata: ProviderTransportErrorMetadata;
  /** Whether output annotation citations are mapped for this response. */
  readonly enableCitations?: boolean;
}

interface ParsedOutputTextPart {
  readonly text: string;
  readonly annotations: readonly unknown[];
}

interface ParsedOutputMessage {
  readonly itemId?: string;
  readonly content?: readonly ParsedOutputTextPart[];
}

interface ParsedFunctionCall {
  readonly itemId?: string;
  readonly callId: string;
  readonly name: string;
  readonly arguments: string;
}

/**
 * Parses a Responses API SSE response into normalized provider events.
 * Malformed framing, conflicting snapshots, duplicate or out-of-order
 * sequence numbers, and missing/duplicate terminal events fail closed as
 * non-retryable protocol errors. Well-formed unknown event types are ignored
 * for forward compatibility.
 */
export async function* streamOpenAIResponses(
  options: OpenAIResponsesStreamOptions,
): AsyncGenerator<ProviderEvent> {
  const { transport, response, context, errorMetadata } = options;
  const fail: ResponsesFail = (message) =>
    createProtocolError(message, errorMetadata);
  const items = new Map<number, OutputItemState>();
  const sequence: SequenceState = { last: undefined };
  const citations: CitationCollector = {
    enable: options.enableCitations !== false,
    remaining: MAX_CITATIONS_PER_MESSAGE,
    seen: new Set<string>(),
  };
  let terminalSeen = false;

  for await (const sseEvent of transport.streamSse(response, context)) {
    const data = sseEvent.data.trim();
    if (data === "[DONE]") {
      break;
    }

    const record = parseEventData(data, fail);
    const type = validateEventEnvelope(record, sequence, fail);
    if (terminalSeen) {
      throw fail(
        "Provider stream emitted an event after the terminal response event.",
      );
    }

    const events: ProviderEvent[] = [];
    switch (type) {
      case "response.created":
      case "response.in_progress": {
        validateResponseLifecycleEnvelope(record, fail);
        break;
      }
      case "response.output_item.added": {
        processOutputItemAdded(record, items, events, fail);
        break;
      }
      case "response.content_part.added": {
        processContentPartAdded(record, items, events, fail);
        break;
      }
      case "response.output_text.delta": {
        processOutputTextDelta(record, items, events, fail);
        break;
      }
      case "response.output_text.annotation.added": {
        processOutputTextAnnotationAdded(
          record,
          items,
          events,
          citations,
          fail,
        );
        break;
      }
      case "response.output_text.done": {
        processOutputTextDone(record, items, events, fail);
        break;
      }
      case "response.content_part.done": {
        processContentPartDone(record, items, events, citations, fail);
        break;
      }
      case "response.output_item.done": {
        processOutputItemDone(record, items, events, citations, fail);
        break;
      }
      case "response.function_call_arguments.delta": {
        processFunctionCallArgumentsDelta(record, items, events, fail);
        break;
      }
      case "response.function_call_arguments.done": {
        processFunctionCallArgumentsDone(record, items, events, fail);
        break;
      }
      case "response.completed":
      case "response.incomplete": {
        events.push(
          ...processTerminalResponse(type, record, items, citations, fail),
        );
        terminalSeen = true;
        break;
      }
      case "response.failed": {
        throw createFailedResponseError(record, errorMetadata, fail);
      }
      case "error": {
        throw createOpenAIResponsesStreamError(record, errorMetadata);
      }
      default: {
        // Unknown well-formed event types are ignored for forward compatibility.
        break;
      }
    }

    for (const event of events) {
      yield event;
    }
  }

  if (!terminalSeen) {
    throw fail("Provider stream ended without a terminal response event.");
  }
}

function parseEventData(data: string, fail: ResponsesFail): JsonRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw fail("Provider stream contained malformed JSON SSE data.");
  }
  if (!isJsonRecord(parsed)) {
    throw fail("Provider stream contained a malformed SSE event payload.");
  }
  return parsed;
}

function validateEventEnvelope(
  record: JsonRecord,
  sequence: SequenceState,
  fail: ResponsesFail,
): string {
  const type = record.type;
  if (typeof type !== "string" || type.trim() === "") {
    throw fail("Provider stream event was missing a string type field.");
  }
  if (
    Object.hasOwn(record, "sequence_number") &&
    record.sequence_number !== undefined
  ) {
    const value = record.sequence_number;
    if (!isNonNegativeSafeInteger(value)) {
      throw fail(
        "Provider stream event contained an invalid sequence_number field.",
      );
    }
    if (sequence.last !== undefined && value <= sequence.last) {
      throw fail(
        "Provider stream sequence_number values were duplicated or out of order.",
      );
    }
    sequence.last = value;
  }
  return type;
}

function validateResponseLifecycleEnvelope(
  record: JsonRecord,
  fail: ResponsesFail,
): void {
  if (record.response !== undefined) {
    if (!isJsonRecord(record.response)) {
      throw fail("Provider stream contained an invalid response envelope.");
    }
    const status = record.response.status;
    if (status !== undefined && status !== null && typeof status !== "string") {
      throw fail("Provider stream contained an invalid response status.");
    }
  }
}

function readRequiredIndex(
  record: JsonRecord,
  key: string,
  maxExclusive: number,
  fail: ResponsesFail,
): number {
  const value = record[key];
  if (!isNonNegativeSafeInteger(value) || value >= maxExclusive) {
    throw fail(
      `Provider stream contained an invalid ${key} field outside the allowed range (0-${maxExclusive - 1}).`,
    );
  }
  return value;
}

function readOptionalItemId(
  value: unknown,
  fail: ResponsesFail,
): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string" || value === "") {
    throw fail("Provider stream contained an invalid output item id.");
  }
  return value;
}

function resolveItemIdReference(
  record: JsonRecord,
  item: { itemId: string | undefined },
  fail: ResponsesFail,
): void {
  const referenced = readOptionalItemId(record.item_id, fail);
  if (referenced === undefined) {
    return;
  }
  if (item.itemId === undefined) {
    item.itemId = referenced;
    return;
  }
  if (item.itemId !== referenced) {
    throw fail("Provider stream changed an output item id.");
  }
}

function collectCitations(
  citations: CitationCollector,
  raw: unknown,
): ProviderEvent[] {
  if (!citations.enable || citations.remaining <= 0) {
    return [];
  }
  const normalized = normalizeOpenAIResponsesAnnotations(raw, {
    limit: citations.remaining,
    seen: citations.seen,
  });
  if (normalized.length === 0) {
    return [];
  }
  citations.remaining -= normalized.length;
  return [{ type: "citations", citations: normalized }];
}

function parseOutputTextPart(
  rawPart: unknown,
  fail: ResponsesFail,
): ParsedOutputTextPart {
  if (!isJsonRecord(rawPart)) {
    throw fail("Provider stream contained an invalid output content part.");
  }
  if (rawPart.type !== "output_text") {
    throw fail(
      "Provider stream contained an unsupported output content part type.",
    );
  }
  if (typeof rawPart.text !== "string") {
    throw fail("Provider stream contained an invalid output text part.");
  }
  // Annotation payloads are untrusted data: non-array fields are treated as
  // empty and malformed entries are dropped during normalization.
  return {
    text: rawPart.text,
    annotations: Array.isArray(rawPart.annotations) ? rawPart.annotations : [],
  };
}

function parseOutputMessageItem(
  rawItem: unknown,
  fail: ResponsesFail,
): ParsedOutputMessage {
  if (!isJsonRecord(rawItem)) {
    throw fail("Provider stream contained an invalid output item.");
  }
  if (rawItem.type !== "message") {
    throw fail("Provider stream contained an unsupported output item type.");
  }
  if (
    rawItem.role !== undefined &&
    rawItem.role !== null &&
    rawItem.role !== "assistant"
  ) {
    throw fail(
      "Provider stream contained an output message with an invalid role.",
    );
  }
  const itemId = readOptionalItemId(rawItem.id, fail);
  let content: ParsedOutputTextPart[] | undefined;
  if (rawItem.content !== undefined && rawItem.content !== null) {
    if (!Array.isArray(rawItem.content)) {
      throw fail(
        "Provider stream contained an invalid output message content field.",
      );
    }
    if (rawItem.content.length > MAX_OPENAI_RESPONSES_CONTENT_PARTS) {
      throw fail(
        `Provider stream exceeded the maximum of ${MAX_OPENAI_RESPONSES_CONTENT_PARTS} content parts per output item.`,
      );
    }
    content = rawItem.content.map((part) => parseOutputTextPart(part, fail));
  }
  return {
    ...(itemId !== undefined ? { itemId } : {}),
    ...(content !== undefined ? { content } : {}),
  };
}

function parseFunctionCallItem(
  rawItem: unknown,
  options: { readonly argumentsOptional: boolean },
  fail: ResponsesFail,
): ParsedFunctionCall {
  if (!isJsonRecord(rawItem)) {
    throw fail("Provider stream contained an invalid output item.");
  }
  if (rawItem.type !== "function_call") {
    throw fail("Provider stream contained an unsupported output item type.");
  }
  const itemId = readOptionalItemId(rawItem.id, fail);
  const callId = rawItem.call_id;
  if (typeof callId !== "string" || callId.trim() === "") {
    throw fail(
      "Provider stream contained a function_call output item without a valid call_id.",
    );
  }
  const name = rawItem.name;
  if (typeof name !== "string" || name.trim() === "") {
    throw fail(
      "Provider stream contained a function_call output item without a valid name.",
    );
  }
  let argumentText: string;
  if (options.argumentsOptional) {
    const rawArguments = rawItem.arguments;
    if (rawArguments === undefined || rawArguments === null) {
      argumentText = "";
    } else if (typeof rawArguments !== "string") {
      throw fail(
        "Provider stream contained an invalid function_call arguments field.",
      );
    } else {
      argumentText = rawArguments;
    }
  } else if (typeof rawItem.arguments !== "string") {
    throw fail(
      "Provider stream contained an invalid function_call arguments field.",
    );
  } else {
    argumentText = rawItem.arguments;
  }
  return {
    ...(itemId !== undefined ? { itemId } : {}),
    callId,
    name,
    arguments: argumentText,
  };
}

function processOutputItemAdded(
  record: JsonRecord,
  items: Map<number, OutputItemState>,
  events: ProviderEvent[],
  fail: ResponsesFail,
): void {
  const outputIndex = readRequiredIndex(
    record,
    "output_index",
    MAX_OPENAI_RESPONSES_OUTPUT_ITEMS,
    fail,
  );
  if (items.has(outputIndex)) {
    throw fail("Provider stream contained a duplicate output item index.");
  }
  const rawItem = record.item;
  if (!isJsonRecord(rawItem)) {
    throw fail("Provider stream contained an invalid output item.");
  }
  if (rawItem.type === "message") {
    const parsed = parseOutputMessageItem(rawItem, fail);
    items.set(outputIndex, {
      kind: "message",
      itemId: parsed.itemId,
      content: new Map(),
      done: false,
    });
    return;
  }
  if (rawItem.type === "function_call") {
    const parsed = parseFunctionCallItem(
      rawItem,
      { argumentsOptional: true },
      fail,
    );
    const argumentBytes = utf8ByteLength(parsed.arguments);
    if (argumentBytes > MAX_OPENAI_RESPONSES_TOOL_CALL_ARGUMENT_BYTES) {
      throw fail(
        `Provider stream exceeded the maximum accumulated tool call arguments of ${MAX_OPENAI_RESPONSES_TOOL_CALL_ARGUMENT_BYTES} bytes.`,
      );
    }
    items.set(outputIndex, {
      kind: "function_call",
      index: outputIndex,
      itemId: parsed.itemId,
      callId: parsed.callId,
      name: parsed.name,
      arguments: parsed.arguments,
      argumentBytes,
      finalArguments: undefined,
      ended: false,
      done: false,
    });
    events.push({
      type: "tool_call_delta",
      index: outputIndex,
      id: parsed.callId,
      name: parsed.name,
      ...(parsed.arguments !== "" ? { argumentsDelta: parsed.arguments } : {}),
    });
    return;
  }
  throw fail("Provider stream contained an unsupported output item type.");
}

function resolveMessageItem(
  record: JsonRecord,
  items: Map<number, OutputItemState>,
  fail: ResponsesFail,
): MessageItemState {
  const outputIndex = readRequiredIndex(
    record,
    "output_index",
    MAX_OPENAI_RESPONSES_OUTPUT_ITEMS,
    fail,
  );
  const item = items.get(outputIndex);
  if (item === undefined || item.kind !== "message") {
    throw fail("Provider stream referenced an unknown output item.");
  }
  resolveItemIdReference(record, item, fail);
  return item;
}

function resolveFunctionCallItem(
  record: JsonRecord,
  items: Map<number, OutputItemState>,
  fail: ResponsesFail,
): FunctionCallItemState {
  const outputIndex = readRequiredIndex(
    record,
    "output_index",
    MAX_OPENAI_RESPONSES_OUTPUT_ITEMS,
    fail,
  );
  const item = items.get(outputIndex);
  if (item === undefined || item.kind !== "function_call") {
    throw fail(
      "Provider stream referenced an unknown function_call output item.",
    );
  }
  resolveItemIdReference(record, item, fail);
  if (item.done) {
    throw fail(
      "Provider stream contained an event for a completed output item.",
    );
  }
  return item;
}

function resolveContentPart(
  record: JsonRecord,
  items: Map<number, OutputItemState>,
  fail: ResponsesFail,
): { readonly item: MessageItemState; readonly part: ContentPartState } {
  const item = resolveMessageItem(record, items, fail);
  if (item.done) {
    throw fail(
      "Provider stream contained an event for a completed output item.",
    );
  }
  const contentIndex = readRequiredIndex(
    record,
    "content_index",
    MAX_OPENAI_RESPONSES_CONTENT_PARTS,
    fail,
  );
  const part = item.content.get(contentIndex);
  if (part === undefined) {
    throw fail("Provider stream referenced an unknown content part.");
  }
  return { item, part };
}

function processContentPartAdded(
  record: JsonRecord,
  items: Map<number, OutputItemState>,
  events: ProviderEvent[],
  fail: ResponsesFail,
): void {
  const item = resolveMessageItem(record, items, fail);
  if (item.done) {
    throw fail("Provider stream added content to a completed output item.");
  }
  const contentIndex = readRequiredIndex(
    record,
    "content_index",
    MAX_OPENAI_RESPONSES_CONTENT_PARTS,
    fail,
  );
  if (item.content.has(contentIndex)) {
    throw fail("Provider stream contained a duplicate content part index.");
  }
  const parsed = parseOutputTextPart(record.part, fail);
  const part: ContentPartState = { text: "", finalText: undefined };
  item.content.set(contentIndex, part);
  if (parsed.text !== "") {
    part.text = parsed.text;
    events.push({ type: "text_delta", text: parsed.text });
  }
}

function processOutputTextDelta(
  record: JsonRecord,
  items: Map<number, OutputItemState>,
  events: ProviderEvent[],
  fail: ResponsesFail,
): void {
  const { part } = resolveContentPart(record, items, fail);
  if (typeof record.delta !== "string") {
    throw fail("Provider stream contained an invalid output_text delta field.");
  }
  if (part.finalText !== undefined) {
    throw fail(
      "Provider stream contained an output_text delta after final text.",
    );
  }
  if (record.delta !== "") {
    part.text += record.delta;
    events.push({ type: "text_delta", text: record.delta });
  }
}

function processOutputTextDone(
  record: JsonRecord,
  items: Map<number, OutputItemState>,
  events: ProviderEvent[],
  fail: ResponsesFail,
): void {
  const { part } = resolveContentPart(record, items, fail);
  if (typeof record.text !== "string") {
    throw fail("Provider stream contained an invalid output_text done field.");
  }
  reconcileContentText(part, record.text, events, fail);
}

function processOutputTextAnnotationAdded(
  record: JsonRecord,
  items: Map<number, OutputItemState>,
  events: ProviderEvent[],
  citations: CitationCollector,
  fail: ResponsesFail,
): void {
  // Annotation payloads are untrusted data; the part reference must still be
  // valid and open, but malformed annotation entries are dropped silently.
  resolveContentPart(record, items, fail);
  events.push(...collectCitations(citations, [record.annotation]));
}

function processContentPartDone(
  record: JsonRecord,
  items: Map<number, OutputItemState>,
  events: ProviderEvent[],
  citations: CitationCollector,
  fail: ResponsesFail,
): void {
  const { part } = resolveContentPart(record, items, fail);
  const parsed = parseOutputTextPart(record.part, fail);
  reconcileContentText(part, parsed.text, events, fail);
  events.push(...collectCitations(citations, parsed.annotations));
}

function appendFunctionCallArguments(
  item: FunctionCallItemState,
  delta: string,
  events: ProviderEvent[],
  fail: ResponsesFail,
): void {
  const deltaBytes = utf8ByteLength(delta);
  if (
    item.argumentBytes + deltaBytes >
    MAX_OPENAI_RESPONSES_TOOL_CALL_ARGUMENT_BYTES
  ) {
    throw fail(
      `Provider stream exceeded the maximum accumulated tool call arguments of ${MAX_OPENAI_RESPONSES_TOOL_CALL_ARGUMENT_BYTES} bytes.`,
    );
  }
  item.argumentBytes += deltaBytes;
  item.arguments += delta;
  events.push({
    type: "tool_call_delta",
    index: item.index,
    argumentsDelta: delta,
  });
}

function validateFunctionCallArgumentsJson(
  argumentsText: string,
  fail: ResponsesFail,
): void {
  try {
    parseOpenAIResponsesToolCallArguments(argumentsText);
  } catch {
    throw fail(
      "Provider stream function_call arguments were not a valid JSON object string.",
    );
  }
}

function reconcileFunctionCallArguments(
  item: FunctionCallItemState,
  finalArguments: string,
  events: ProviderEvent[],
  fail: ResponsesFail,
): void {
  if (item.finalArguments !== undefined) {
    if (item.finalArguments !== finalArguments) {
      throw fail(
        "Provider stream contained conflicting final arguments for a function_call item.",
      );
    }
    return;
  }
  validateFunctionCallArgumentsJson(finalArguments, fail);
  if (item.arguments !== "" && item.arguments !== finalArguments) {
    throw fail(
      "Provider stream function_call arguments did not match the final arguments snapshot.",
    );
  }
  if (item.arguments === "" && finalArguments !== "") {
    appendFunctionCallArguments(item, finalArguments, events, fail);
  }
  item.finalArguments = finalArguments;
}

function reconcileFunctionCallSnapshot(
  item: FunctionCallItemState,
  parsed: ParsedFunctionCall,
  fail: ResponsesFail,
): void {
  if (parsed.itemId !== undefined) {
    if (item.itemId !== undefined && item.itemId !== parsed.itemId) {
      throw fail("Provider stream changed an output item id.");
    }
    item.itemId = parsed.itemId;
  }
  if (item.callId !== parsed.callId) {
    throw fail("Provider stream changed a function_call call_id.");
  }
  if (item.name !== parsed.name) {
    throw fail("Provider stream changed a function_call name.");
  }
}

function completeFunctionCall(
  item: FunctionCallItemState,
  events: ProviderEvent[],
): void {
  events.push({
    type: "tool_call_end",
    index: item.index,
    id: item.callId,
    name: item.name,
    arguments: item.arguments,
  });
  item.ended = true;
}

function processFunctionCallArgumentsDelta(
  record: JsonRecord,
  items: Map<number, OutputItemState>,
  events: ProviderEvent[],
  fail: ResponsesFail,
): void {
  const item = resolveFunctionCallItem(record, items, fail);
  if (typeof record.delta !== "string") {
    throw fail(
      "Provider stream contained an invalid function_call_arguments delta field.",
    );
  }
  if (item.finalArguments !== undefined) {
    throw fail(
      "Provider stream contained function_call arguments after final arguments.",
    );
  }
  if (record.delta === "") {
    return;
  }
  appendFunctionCallArguments(item, record.delta, events, fail);
}

function processFunctionCallArgumentsDone(
  record: JsonRecord,
  items: Map<number, OutputItemState>,
  events: ProviderEvent[],
  fail: ResponsesFail,
): void {
  const item = resolveFunctionCallItem(record, items, fail);
  if (typeof record.arguments !== "string") {
    throw fail(
      "Provider stream contained an invalid function_call_arguments done field.",
    );
  }
  reconcileFunctionCallArguments(item, record.arguments, events, fail);
}

function processOutputItemDone(
  record: JsonRecord,
  items: Map<number, OutputItemState>,
  events: ProviderEvent[],
  citations: CitationCollector,
  fail: ResponsesFail,
): void {
  const outputIndex = readRequiredIndex(
    record,
    "output_index",
    MAX_OPENAI_RESPONSES_OUTPUT_ITEMS,
    fail,
  );
  const item = items.get(outputIndex);
  if (item === undefined) {
    throw fail("Provider stream completed an unknown output item.");
  }
  if (item.done) {
    throw fail("Provider stream contained a duplicate output item done event.");
  }
  if (item.kind === "message") {
    const parsed = parseOutputMessageItem(record.item, fail);
    if (parsed.content === undefined) {
      throw fail(
        "Provider stream contained an output message missing content.",
      );
    }
    const rawAnnotations: unknown[] = [];
    reconcileMessageSnapshot(item, parsed, events, fail, rawAnnotations);
    events.push(...collectCitations(citations, rawAnnotations));
    item.done = true;
    return;
  }
  const parsed = parseFunctionCallItem(
    record.item,
    { argumentsOptional: false },
    fail,
  );
  reconcileFunctionCallSnapshot(item, parsed, fail);
  reconcileFunctionCallArguments(item, parsed.arguments, events, fail);
  completeFunctionCall(item, events);
  item.done = true;
}

function reconcileContentText(
  part: ContentPartState,
  text: string,
  events: ProviderEvent[],
  fail: ResponsesFail,
): void {
  if (part.finalText !== undefined) {
    if (part.finalText !== text) {
      throw fail(
        "Provider stream contained conflicting final text for a content part.",
      );
    }
    return;
  }
  if (part.text !== "" && part.text !== text) {
    throw fail(
      "Provider stream text did not match the final content snapshot.",
    );
  }
  if (part.text === "" && text !== "") {
    part.text = text;
    events.push({ type: "text_delta", text });
  }
  part.finalText = text;
}

function reconcileMessageSnapshot(
  item: MessageItemState,
  parsed: ParsedOutputMessage,
  events: ProviderEvent[],
  fail: ResponsesFail,
  rawAnnotations: unknown[],
): void {
  if (parsed.itemId !== undefined) {
    if (item.itemId !== undefined && item.itemId !== parsed.itemId) {
      throw fail("Provider stream changed an output item id.");
    }
    item.itemId = parsed.itemId;
  }
  const content = parsed.content;
  if (content === undefined) {
    throw fail("Provider stream contained an output message missing content.");
  }
  for (const [contentIndex] of item.content) {
    if (contentIndex >= content.length) {
      throw fail(
        "Provider stream content snapshot was missing a content part.",
      );
    }
  }
  for (const [contentIndex, rawPart] of content.entries()) {
    let part = item.content.get(contentIndex);
    if (part === undefined) {
      part = { text: "", finalText: undefined };
      item.content.set(contentIndex, part);
    }
    reconcileContentText(part, rawPart.text, events, fail);
    rawAnnotations.push(...rawPart.annotations);
  }
}

function processTerminalResponse(
  eventType: "response.completed" | "response.incomplete",
  record: JsonRecord,
  items: Map<number, OutputItemState>,
  citations: CitationCollector,
  fail: ResponsesFail,
): ProviderEvent[] {
  const response = record.response;
  if (!isJsonRecord(response)) {
    throw fail("Provider stream terminal event was missing a response object.");
  }
  const expectedStatus =
    eventType === "response.completed" ? "completed" : "incomplete";
  if (
    response.status !== undefined &&
    response.status !== null &&
    response.status !== expectedStatus
  ) {
    throw fail(
      "Provider stream terminal response status did not match the event type.",
    );
  }

  const events: ProviderEvent[] = [];
  if (!Array.isArray(response.output)) {
    throw fail(
      response.output === undefined || response.output === null
        ? "Provider stream terminal response was missing an output array."
        : "Provider stream contained an invalid response output field.",
    );
  }
  if (response.output.length > MAX_OPENAI_RESPONSES_OUTPUT_ITEMS) {
    throw fail(
      `Provider stream exceeded the maximum of ${MAX_OPENAI_RESPONSES_OUTPUT_ITEMS} output items.`,
    );
  }
  const seen = new Set<number>();
  const rawAnnotations: unknown[] = [];
  let hasFunctionCall = false;
  for (const [index, rawItem] of response.output.entries()) {
    if (!isJsonRecord(rawItem)) {
      throw fail("Provider stream contained an invalid output item.");
    }
    if (rawItem.type === "message") {
      const parsed = parseOutputMessageItem(rawItem, fail);
      if (parsed.content === undefined) {
        throw fail(
          "Provider stream contained an output message missing content.",
        );
      }
      let item = items.get(index);
      if (item === undefined) {
        item = {
          kind: "message",
          itemId: parsed.itemId,
          content: new Map(),
          done: false,
        };
        items.set(index, item);
      } else if (item.kind !== "message") {
        throw fail("Provider stream changed an output item type.");
      }
      reconcileMessageSnapshot(item, parsed, events, fail, rawAnnotations);
      item.done = true;
      seen.add(index);
      continue;
    }

    if (rawItem.type === "function_call") {
      hasFunctionCall = true;
      const parsed = parseFunctionCallItem(
        rawItem,
        { argumentsOptional: false },
        fail,
      );
      let item = items.get(index);
      if (item !== undefined && item.kind !== "function_call") {
        throw fail("Provider stream changed an output item type.");
      }
      if (item === undefined) {
        validateFunctionCallArgumentsJson(parsed.arguments, fail);
        const argumentBytes = utf8ByteLength(parsed.arguments);
        if (argumentBytes > MAX_OPENAI_RESPONSES_TOOL_CALL_ARGUMENT_BYTES) {
          throw fail(
            `Provider stream exceeded the maximum accumulated tool call arguments of ${MAX_OPENAI_RESPONSES_TOOL_CALL_ARGUMENT_BYTES} bytes.`,
          );
        }
        item = {
          kind: "function_call",
          index,
          itemId: parsed.itemId,
          callId: parsed.callId,
          name: parsed.name,
          arguments: parsed.arguments,
          argumentBytes,
          finalArguments: parsed.arguments,
          ended: false,
          done: false,
        };
        items.set(index, item);
        events.push({
          type: "tool_call_delta",
          index,
          id: parsed.callId,
          name: parsed.name,
          ...(parsed.arguments !== ""
            ? { argumentsDelta: parsed.arguments }
            : {}),
        });
        completeFunctionCall(item, events);
        item.done = true;
        seen.add(index);
        continue;
      }
      reconcileFunctionCallSnapshot(item, parsed, fail);
      reconcileFunctionCallArguments(item, parsed.arguments, events, fail);
      if (!item.ended) {
        completeFunctionCall(item, events);
      }
      item.done = true;
      seen.add(index);
      continue;
    }

    throw fail("Provider stream contained an unsupported output item type.");
  }
  for (const index of items.keys()) {
    if (!seen.has(index)) {
      throw fail(
        "Provider stream terminal response was missing a streamed output item.",
      );
    }
  }
  events.push(...collectCitations(citations, rawAnnotations));

  if (response.usage === undefined || response.usage === null) {
    throw fail(
      "Provider stream terminal response was missing usage information.",
    );
  }
  const usage = normalizeOpenAIResponsesUsage(response.usage, fail);

  let finishReason: FinishReason;
  let rawFinishReason: string;
  if (eventType === "response.completed") {
    finishReason = hasFunctionCall ? "tool_calls" : "stop";
    rawFinishReason = "completed";
  } else {
    let reason: string | undefined;
    if (
      response.incomplete_details !== undefined &&
      response.incomplete_details !== null
    ) {
      if (!isJsonRecord(response.incomplete_details)) {
        throw fail(
          "Provider stream contained an invalid incomplete_details field.",
        );
      }
      const rawReason = response.incomplete_details.reason;
      if (rawReason !== undefined && rawReason !== null) {
        if (typeof rawReason !== "string") {
          throw fail(
            "Provider stream contained an invalid incomplete_details reason.",
          );
        }
        reason = rawReason;
      }
    }
    finishReason = mapOpenAIResponsesIncompleteReason(reason);
    rawFinishReason =
      reason !== undefined && reason.trim() !== "" ? reason : "incomplete";
  }

  events.push({ type: "usage", usage });
  const boundedRawReason = boundRawFinishReason(rawFinishReason);
  events.push({
    type: "done",
    finishReason,
    ...(boundedRawReason !== undefined
      ? { rawFinishReason: boundedRawReason }
      : {}),
  });
  return events;
}

function createFailedResponseError(
  record: JsonRecord,
  errorMetadata: ProviderTransportErrorMetadata,
  fail: ResponsesFail,
): ProviderError {
  const response = record.response;
  if (!isJsonRecord(response)) {
    throw fail("Provider stream failed event was missing a response object.");
  }
  if (
    response.status !== undefined &&
    response.status !== null &&
    response.status !== "failed"
  ) {
    throw fail(
      "Provider stream failed response status did not match the event type.",
    );
  }
  const rawError = response.error ?? record.error;
  if (!isJsonRecord(rawError)) {
    throw fail("OpenAI Responses stream reported a failed response.");
  }
  return createOpenAIResponsesStreamError(
    rawError,
    errorMetadata,
    "OpenAI Responses stream reported a failed response.",
  );
}
