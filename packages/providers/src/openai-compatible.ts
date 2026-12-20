import {
  boundRawFinishReason,
  type CapabilityDescriptor,
  createEmptyCapabilityDescriptor,
  type Message,
  normalizeFinishReason,
  ProviderError,
  type ProviderEvent,
  type ProviderRequest,
  preflightProviderRequest,
  type ToolDefinition,
  type Usage,
} from "@mini-agent/core";
import type {
  AttemptAwareLLMProvider,
  ProviderAttemptContext,
} from "./attempt.js";
import {
  type ProviderHttpResponse,
  ProviderHttpTransport,
} from "./transport/index.js";

export interface OpenAICompatibleProviderOptions {
  baseURL: string;
  apiKey: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  name?: string;
}

interface OpenAIToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

type OpenAIMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: OpenAIToolCall[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

interface PendingToolCall {
  id?: string;
  name?: string;
  arguments: string;
  argumentBytes: number;
}

type JsonRecord = Record<string, unknown>;

interface ProcessedChunk {
  events: ProviderEvent[];
  finishReason?: string;
  usage?: JsonRecord;
}

const MAX_OPENAI_TOOL_CALL_INDICES = 512;
const MAX_OPENAI_TOOL_CALL_ARGUMENT_BYTES = 4 * 1024 * 1024;
const UTF8_ENCODER = new TextEncoder();
const NEVER_ABORTED_SIGNAL = new AbortController().signal;

// The Stage 1 legacy adapter supports only basic text/tool streaming. Anything
// newer fails preflight instead of being silently dropped; Stage 4 expands it.
export const OPENAI_COMPATIBLE_CAPABILITIES: CapabilityDescriptor = (() => {
  const capabilities = createEmptyCapabilityDescriptor();
  capabilities.streaming = true;
  capabilities.tools = true;
  capabilities.inputModalities.text = true;
  capabilities.tokenCounting.estimated = true;
  return capabilities;
})();

export class OpenAICompatibleProvider implements AttemptAwareLLMProvider {
  readonly name: string;
  readonly capabilities: CapabilityDescriptor = OPENAI_COMPATIBLE_CAPABILITIES;
  private readonly endpoint: string;
  private readonly headers: Record<string, string>;
  private readonly knownSecrets: readonly string[];
  private readonly transport: ProviderHttpTransport;

  constructor(options: OpenAICompatibleProviderOptions) {
    this.name = options.name ?? "openai-compatible";
    this.endpoint = `${options.baseURL.replace(/\/+$/, "")}/chat/completions`;
    this.headers = {
      "content-type": "application/json",
      authorization: `Bearer ${options.apiKey}`,
      ...options.headers,
    };
    this.knownSecrets = [
      options.apiKey,
      ...Object.values(options.headers ?? {}),
    ].filter((value): value is string => value.length > 0);
    this.transport = new ProviderHttpTransport({
      ...(options.fetchImpl !== undefined
        ? { fetchImpl: options.fetchImpl }
        : {}),
      provider: this.name,
      knownSecrets: this.knownSecrets,
    });
  }

  stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    return this.streamAttempt(
      request,
      createBareAttemptContext(request.signal),
    );
  }

  streamAttempt(
    request: ProviderRequest,
    context: ProviderAttemptContext,
  ): AsyncIterable<ProviderEvent> {
    return this.runAttempt(request, context);
  }

  private async *runAttempt(
    request: ProviderRequest,
    context: ProviderAttemptContext,
  ): AsyncGenerator<ProviderEvent> {
    preflightProviderRequest(request, {
      adapter: "openai-compatible",
      capabilities: this.capabilities,
      validateProviderOptions: (options) =>
        Object.keys(options).length === 0
          ? undefined
          : "The legacy openai-compatible adapter supports no providerOptions yet.",
    });

    const response = await this.transport.send(
      {
        url: this.endpoint,
        method: "POST",
        headers: this.headers,
        body: JSON.stringify(buildRequestBody(request)),
        model: request.model,
      },
      context,
    );
    const protocolError = createProtocolErrorFactory(
      response,
      request,
      context,
      this.name,
      this.knownSecrets,
    );
    if (response.body === null) {
      throw protocolError("Provider returned an empty response body.");
    }

    const pending = new Map<number, PendingToolCall>();
    let rawFinishReason: string | null = null;
    let terminatedByDone = false;
    let sawEvent = false;

    for await (const sseEvent of this.transport.streamSse(response, context)) {
      sawEvent = true;
      const data = sseEvent.data.trim();
      if (data === "[DONE]") {
        terminatedByDone = true;
        break;
      }
      const chunk = parseChatCompletionChunk(data, protocolError);
      const processed = processChunk(chunk, pending, protocolError);
      if (processed.finishReason !== undefined) {
        rawFinishReason = processed.finishReason;
      }
      for (const event of processed.events) {
        yield event;
      }
      if (processed.usage !== undefined) {
        yield { type: "usage", usage: normalizeUsage(processed.usage) };
      }
    }

    if (!sawEvent) {
      throw protocolError("Provider returned an empty response body.");
    }

    const ordered = [...pending.entries()].sort(([a], [b]) => a - b);
    for (const [index, entry] of ordered) {
      yield {
        type: "tool_call_end",
        index,
        id: entry.id ?? `call_${index}`,
        name: entry.name ?? "",
        arguments: entry.arguments,
      };
    }

    const boundedRawFinishReason = boundRawFinishReason(rawFinishReason);
    const normalizedFinishReason = normalizeFinishReason(rawFinishReason);
    yield {
      type: "done",
      finishReason: terminatedByDone
        ? normalizedFinishReason
        : (normalizedFinishReason ?? "incomplete"),
      ...(boundedRawFinishReason === undefined
        ? {}
        : { rawFinishReason: boundedRawFinishReason }),
    };
  }
}

function createBareAttemptContext(
  signal: AbortSignal | undefined,
): ProviderAttemptContext {
  return {
    attempt: 1,
    signal: signal ?? NEVER_ABORTED_SIGNAL,
    reportResponseStart() {
      // Bare single attempts have no execution timers to observe.
    },
    reportActivity() {
      // Bare single attempts have no execution timers to observe.
    },
  };
}

function createProtocolErrorFactory(
  response: ProviderHttpResponse,
  request: ProviderRequest,
  context: ProviderAttemptContext,
  provider: string,
  knownSecrets: readonly string[],
): (message: string) => ProviderError {
  return (message) =>
    new ProviderError(message, {
      category: "protocol",
      retryable: false,
      provider,
      model: request.model,
      attempt: context.attempt,
      ...(response.requestId !== undefined
        ? { requestId: response.requestId }
        : {}),
      knownSecrets,
    });
}

function parseChatCompletionChunk(
  data: string,
  fail: (message: string) => ProviderError,
): JsonRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw fail("Provider stream contained malformed JSON SSE data.");
  }
  if (!isRecord(parsed)) {
    throw fail("Provider stream contained malformed JSON SSE data.");
  }
  return parsed;
}

function processChunk(
  chunk: JsonRecord,
  pending: Map<number, PendingToolCall>,
  fail: (message: string) => ProviderError,
): ProcessedChunk {
  const events: ProviderEvent[] = [];
  let finishReason: string | undefined;

  const rawChoices = chunk.choices;
  if (rawChoices !== undefined && rawChoices !== null) {
    if (!Array.isArray(rawChoices)) {
      throw fail("Provider stream contained an invalid choices field.");
    }
    for (const rawChoice of rawChoices) {
      const choice = expectRecord(rawChoice, fail, "choice");
      if (finishReason === undefined) {
        const rawFinish = choice.finish_reason;
        if (typeof rawFinish === "string" && rawFinish !== "") {
          finishReason = rawFinish;
        }
      }
      const rawDelta = choice.delta;
      if (rawDelta === undefined || rawDelta === null) {
        continue;
      }
      const delta = expectRecord(rawDelta, fail, "delta");
      const rawContent = delta.content;
      if (rawContent !== undefined && rawContent !== null) {
        if (typeof rawContent !== "string") {
          throw fail("Provider stream contained an invalid content delta.");
        }
        if (rawContent !== "") {
          events.push({ type: "text_delta", text: rawContent });
        }
      }

      const rawToolCalls = delta.tool_calls;
      if (rawToolCalls === undefined || rawToolCalls === null) {
        continue;
      }
      if (!Array.isArray(rawToolCalls)) {
        throw fail("Provider stream contained an invalid tool_calls delta.");
      }
      for (const rawToolCall of rawToolCalls) {
        events.push(processToolCallDelta(rawToolCall, pending, fail));
      }
    }
  }

  let usage: JsonRecord | undefined;
  if (chunk.usage !== undefined && chunk.usage !== null) {
    if (!isRecord(chunk.usage)) {
      throw fail("Provider stream contained an invalid usage field.");
    }
    usage = chunk.usage;
  }

  return {
    events,
    ...(finishReason !== undefined ? { finishReason } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

function processToolCallDelta(
  rawToolCall: unknown,
  pending: Map<number, PendingToolCall>,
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
    rawIndex >= 0
  ) {
    index = rawIndex;
  } else {
    throw fail("Provider stream contained an invalid tool call index.");
  }

  const existing = pending.get(index);
  if (existing === undefined && pending.size >= MAX_OPENAI_TOOL_CALL_INDICES) {
    throw fail(
      `Provider stream exceeded the maximum of ${MAX_OPENAI_TOOL_CALL_INDICES} pending tool call indices.`,
    );
  }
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
    entry.id = id;
  }
  if (name !== undefined && name !== "") {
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

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectRecord(
  value: unknown,
  fail: (message: string) => ProviderError,
  label: string,
): JsonRecord {
  if (!isRecord(value)) {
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

function normalizeUsage(usage: JsonRecord): Usage {
  const inputTokens = readTokenCount(usage.prompt_tokens);
  const outputTokens = readTokenCount(usage.completion_tokens);
  const promptDetails = isRecord(usage.prompt_tokens_details)
    ? usage.prompt_tokens_details
    : undefined;
  const completionDetails = isRecord(usage.completion_tokens_details)
    ? usage.completion_tokens_details
    : undefined;
  const cacheReadInputTokens = promptDetails?.cached_tokens;
  const reasoningTokens = completionDetails?.reasoning_tokens;
  const totalTokens = usage.total_tokens;
  return {
    inputTokens,
    outputTokens,
    totalTokens:
      typeof totalTokens === "number" && Number.isFinite(totalTokens)
        ? totalTokens
        : inputTokens + outputTokens,
    ...(isNonNegativeSafeInteger(cacheReadInputTokens)
      ? { cacheReadInputTokens }
      : {}),
    ...(isNonNegativeSafeInteger(reasoningTokens) ? { reasoningTokens } : {}),
    source: "provider",
  };
}

function readTokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function buildRequestBody(request: ProviderRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: request.model,
    messages: toOpenAIMessages(request.system, request.messages),
    stream: true,
  };

  if (request.tools.length > 0) {
    body.tools = toOpenAITools(request.tools);
  }
  if (request.temperature !== undefined) {
    body.temperature = request.temperature;
  }
  if (request.maxOutputTokens !== undefined) {
    body.max_tokens = request.maxOutputTokens;
  }

  return body;
}

function toOpenAIMessages(
  system: string | undefined,
  messages: Message[],
): OpenAIMessage[] {
  const output: OpenAIMessage[] = [];

  if (system) {
    output.push({ role: "system", content: system });
  }

  for (const message of messages) {
    if (message.role === "tool") {
      for (const part of message.parts) {
        if (part.type === "tool_result") {
          output.push({
            role: "tool",
            tool_call_id: part.toolCallId,
            content: part.content,
          });
        }
      }
      continue;
    }

    const text = message.parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");

    if (message.role === "user") {
      output.push({ role: "user", content: text });
      continue;
    }

    const toolCalls: OpenAIToolCall[] = message.parts
      .filter((part) => part.type === "tool_call")
      .map((part) => ({
        id: part.id,
        type: "function",
        function: { name: part.name, arguments: part.arguments },
      }));

    if (toolCalls.length > 0) {
      output.push({
        role: "assistant",
        content: text === "" ? null : text,
        tool_calls: toolCalls,
      });
    } else {
      output.push({ role: "assistant", content: text });
    }
  }

  return output;
}

function toOpenAITools(tools: ToolDefinition[]): unknown[] {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}
