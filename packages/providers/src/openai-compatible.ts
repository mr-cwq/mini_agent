import {
  boundRawFinishReason,
  type CapabilityDescriptor,
  createEmptyCapabilityDescriptor,
  type LLMProvider,
  MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH,
  type Message,
  normalizeFinishReason,
  ProviderError,
  type ProviderErrorCategory,
  type ProviderEvent,
  type ProviderRequest,
  preflightProviderRequest,
  providerErrorCategoryFromStatus,
  sanitizeProviderErrorText,
  sanitizeProviderErrorUrl,
  type ToolDefinition,
  type Usage,
} from "@mini-agent/core";

export interface OpenAICompatibleProviderOptions {
  baseURL: string;
  apiKey: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  name?: string;
}

interface ChatCompletionChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number } | null;
    completion_tokens_details?: { reasoning_tokens?: number } | null;
  } | null;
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

const REQUEST_ID_HEADERS = [
  "x-request-id",
  "request-id",
  "x-ms-request-id",
  "openai-request-id",
] as const;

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

export class OpenAICompatibleProvider implements LLMProvider {
  readonly name: string;
  readonly capabilities: CapabilityDescriptor = OPENAI_COMPATIBLE_CAPABILITIES;
  private readonly endpoint: string;
  private readonly headers: Record<string, string>;
  private readonly knownSecrets: readonly string[];
  private readonly fetchImpl: typeof fetch;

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
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    preflightProviderRequest(request, {
      adapter: "openai-compatible",
      capabilities: this.capabilities,
      validateProviderOptions: (options) =>
        Object.keys(options).length === 0
          ? undefined
          : "The legacy openai-compatible adapter supports no providerOptions yet.",
    });

    let response: Response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: this.headers,
        body: JSON.stringify(buildRequestBody(request)),
        signal: request.signal,
      });
    } catch (error) {
      if (request.signal?.aborted || isAbortError(error)) {
        throw error;
      }
      throw new ProviderError(
        `Request to ${sanitizeProviderErrorUrl(this.endpoint)} failed: ${messageOf(error)}`,
        {
          category: isTimeoutError(error) ? "timeout" : "network",
          retryable: true,
          cause: error,
          provider: this.name,
          model: request.model,
          attempt: 1,
          knownSecrets: this.knownSecrets,
        },
      );
    }

    if (!response.ok) {
      let rawBody = "";
      try {
        rawBody = await response.text();
      } catch (error) {
        if (request.signal?.aborted || isAbortError(error)) {
          throw error;
        }
      }
      const category = providerErrorCategoryFromStatus(
        response.status,
        rawBody,
      );
      const requestId = extractRequestId(response.headers);
      const metadata = [
        `category: ${category}`,
        ...(requestId === undefined
          ? []
          : [
              `requestId: ${boundRequestIdForMessage(requestId, this.knownSecrets)}`,
            ]),
      ];
      const statusLabel = String(response.status);
      throw new ProviderError(
        `Provider returned HTTP ${statusLabel} (${metadata.join(", ")}).`,
        {
          category,
          status: response.status,
          retryable: response.status === 429 || response.status >= 500,
          retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
          provider: this.name,
          model: request.model,
          ...(requestId === undefined ? {} : { requestId }),
          attempt: 1,
          knownSecrets: this.knownSecrets,
        },
      );
    }

    if (!response.body) {
      throw new ProviderError("Provider returned an empty response body.", {
        category: "protocol",
        retryable: true,
        provider: this.name,
        model: request.model,
        attempt: 1,
        knownSecrets: this.knownSecrets,
      });
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const pending = new Map<
      number,
      { id?: string; name?: string; arguments: string }
    >();

    let buffer = "";
    let rawFinishReason: string | null = null;
    let finished = false;

    try {
      while (!finished) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }

        buffer += decoder.decode(value, { stream: true });
        let newlineIndex = buffer.indexOf("\n");

        while (newlineIndex !== -1) {
          const line = buffer.slice(0, newlineIndex).trimEnd();
          buffer = buffer.slice(newlineIndex + 1);
          newlineIndex = buffer.indexOf("\n");

          if (line === "" || line.startsWith(":")) {
            continue;
          }
          if (!line.startsWith("data:")) {
            continue;
          }

          const data = line.slice(5).trim();
          if (data === "[DONE]") {
            finished = true;
            break;
          }

          let chunk: ChatCompletionChunk;
          try {
            chunk = JSON.parse(data) as ChatCompletionChunk;
          } catch {
            continue;
          }

          const reason = chunk.choices?.find(
            (choice) =>
              typeof choice.finish_reason === "string" &&
              choice.finish_reason !== "",
          )?.finish_reason;
          if (typeof reason === "string") {
            rawFinishReason = reason;
          }

          for (const event of handleChunk(chunk, pending)) {
            yield event;
          }

          if (chunk.usage) {
            yield { type: "usage", usage: normalizeUsage(chunk.usage) };
          }
        }
      }
    } catch (error) {
      if (request.signal?.aborted || isAbortError(error)) {
        throw error;
      }
      const category: ProviderErrorCategory = isTimeoutError(error)
        ? "timeout"
        : "network";
      throw new ProviderError(`Provider stream failed: ${messageOf(error)}`, {
        category,
        retryable: false,
        cause: error,
        provider: this.name,
        model: request.model,
        attempt: 1,
        knownSecrets: this.knownSecrets,
      });
    } finally {
      await reader.cancel().catch(() => undefined);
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
    yield {
      type: "done",
      finishReason: normalizeFinishReason(rawFinishReason),
      ...(boundedRawFinishReason === undefined
        ? {}
        : { rawFinishReason: boundedRawFinishReason }),
    };
  }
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

function handleChunk(
  chunk: ChatCompletionChunk,
  pending: Map<number, { id?: string; name?: string; arguments: string }>,
): ProviderEvent[] {
  const events: ProviderEvent[] = [];

  for (const choice of chunk.choices ?? []) {
    const delta = choice.delta;
    if (!delta) {
      continue;
    }

    if (delta.content) {
      events.push({ type: "text_delta", text: delta.content });
    }

    for (const toolCall of delta.tool_calls ?? []) {
      const index = toolCall.index ?? 0;
      const entry = pending.get(index) ?? { arguments: "" };
      const argumentsDelta = toolCall.function?.arguments;

      if (toolCall.id) {
        entry.id = toolCall.id;
      }
      if (toolCall.function?.name) {
        entry.name = toolCall.function.name;
      }
      if (argumentsDelta) {
        entry.arguments += argumentsDelta;
      }
      pending.set(index, entry);

      events.push({
        type: "tool_call_delta",
        index,
        ...(toolCall.id ? { id: toolCall.id } : {}),
        ...(toolCall.function?.name ? { name: toolCall.function.name } : {}),
        ...(argumentsDelta ? { argumentsDelta } : {}),
      });
    }
  }

  return events;
}

function normalizeUsage(
  usage: NonNullable<ChatCompletionChunk["usage"]>,
): Usage {
  const inputTokens = usage.prompt_tokens ?? 0;
  const outputTokens = usage.completion_tokens ?? 0;
  const cacheReadInputTokens = usage.prompt_tokens_details?.cached_tokens;
  const reasoningTokens = usage.completion_tokens_details?.reasoning_tokens;
  return {
    inputTokens,
    outputTokens,
    totalTokens: usage.total_tokens ?? inputTokens + outputTokens,
    ...(isNonNegativeSafeInteger(cacheReadInputTokens)
      ? { cacheReadInputTokens }
      : {}),
    ...(isNonNegativeSafeInteger(reasoningTokens) ? { reasoningTokens } : {}),
    source: "provider",
  };
}

function isNonNegativeSafeInteger(value: number | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function extractRequestId(headers: Headers): string | undefined {
  for (const name of REQUEST_ID_HEADERS) {
    const value = headers.get(name)?.trim();
    if (value) {
      return value;
    }
  }
  return undefined;
}

function boundRequestIdForMessage(
  requestId: string,
  knownSecrets: readonly string[],
): string {
  const sanitized = sanitizeProviderErrorText(requestId, { knownSecrets });
  if (sanitized.length <= MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH) {
    return sanitized;
  }
  return `${sanitized.slice(0, MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH - 1)}…`;
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) {
    return undefined;
  }

  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1_000);
  }

  const date = Date.parse(value);
  if (!Number.isNaN(date)) {
    return Math.max(0, date - Date.now());
  }

  return undefined;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
