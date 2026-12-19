import type {
  Citation,
  FinishReason,
  LLMProvider,
  ProviderEvent,
  ProviderMetadata,
  ProviderRequest,
  Usage,
} from "@mini-agent/core";

export type ProviderEventType = ProviderEvent["type"];

export type ProviderDoneEvent = Extract<ProviderEvent, { type: "done" }>;

export interface CollectedToolCall {
  index: number;
  id: string;
  name: string;
  /** Final raw argument text (assembled from deltas unless an end event replaced it). */
  arguments: string;
}

/** Normalized view of one `LLMProvider.stream` call, including thrown errors. */
export interface CollectedProviderResult {
  events: ProviderEvent[];
  eventTypes: ProviderEventType[];
  text: string;
  reasoning: string;
  reasoningSummaries: string[];
  /** Last `reasoning_end.summary`, when any reasoning block supplied one. */
  reasoningSummary?: string;
  /** All `reasoning_end.providerMetadata` arrays in emission order. */
  reasoningMetadata: ProviderMetadata[];
  /** Flattened citations from all `citations` events in emission order. */
  citations: Citation[];
  /** Citations grouped by each emitted `citations` event. */
  citationEvents: Citation[][];
  /** Tool calls assembled from delta/end events, ordered by index. */
  toolCalls: CollectedToolCall[];
  /** Last emitted `usage` event, when present. */
  usage?: Usage;
  usageEvents: Usage[];
  done?: ProviderDoneEvent;
  finishReason?: FinishReason | null;
  rawFinishReason?: string;
  providerMetadata?: ProviderMetadata;
  /** True when iterating the stream threw (even for non-Error values). */
  failed: boolean;
  /** The thrown value when `failed` is true. */
  error?: unknown;
}

interface PendingToolCall {
  index: number;
  id?: string;
  name?: string;
  arguments: string;
}

/**
 * Consumes `provider.stream(request)` and assembles a normalized result.
 * Errors thrown by the provider are captured in `failed`/`error` instead of
 * rejecting so contract assertions can inspect partial output and diagnostics.
 */
export async function collectProviderStream(
  provider: LLMProvider,
  request: ProviderRequest,
): Promise<CollectedProviderResult> {
  const events: ProviderEvent[] = [];
  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const reasoningSummaries: string[] = [];
  const reasoningMetadata: ProviderMetadata[] = [];
  const citationEvents: Citation[][] = [];
  const usageEvents: Usage[] = [];
  const pendingToolCalls = new Map<number, PendingToolCall>();
  let done: ProviderDoneEvent | undefined;
  let failed = false;
  let caughtError: unknown;

  try {
    for await (const event of provider.stream(request)) {
      events.push(event);
      switch (event.type) {
        case "text_delta": {
          textParts.push(event.text);
          break;
        }
        case "reasoning_delta": {
          reasoningParts.push(event.text);
          break;
        }
        case "reasoning_end": {
          if (event.summary !== undefined) {
            reasoningSummaries.push(event.summary);
          }
          if (event.providerMetadata !== undefined) {
            reasoningMetadata.push(event.providerMetadata);
          }
          break;
        }
        case "citations": {
          citationEvents.push([...event.citations]);
          break;
        }
        case "tool_call_delta": {
          const current = pendingToolCalls.get(event.index) ?? {
            index: event.index,
            arguments: "",
          };
          if (event.id !== undefined) {
            current.id = event.id;
          }
          if (event.name !== undefined) {
            current.name = event.name;
          }
          if (event.argumentsDelta !== undefined) {
            current.arguments += event.argumentsDelta;
          }
          pendingToolCalls.set(event.index, current);
          break;
        }
        case "tool_call_end": {
          pendingToolCalls.set(event.index, {
            index: event.index,
            id: event.id,
            name: event.name,
            arguments: event.arguments,
          });
          break;
        }
        case "usage": {
          usageEvents.push(event.usage);
          break;
        }
        case "done": {
          done = event;
          break;
        }
      }
    }
  } catch (error) {
    failed = true;
    caughtError = error;
  }

  const toolCalls: CollectedToolCall[] = [...pendingToolCalls.values()]
    .sort((left, right) => left.index - right.index)
    .map((entry) => ({
      index: entry.index,
      id: entry.id ?? "",
      name: entry.name ?? "",
      arguments: entry.arguments,
    }));
  const lastSummary = reasoningSummaries.at(-1);
  const lastUsage = usageEvents.at(-1);

  return {
    events,
    eventTypes: events.map((event) => event.type),
    text: textParts.join(""),
    reasoning: reasoningParts.join(""),
    reasoningSummaries,
    ...(lastSummary !== undefined ? { reasoningSummary: lastSummary } : {}),
    reasoningMetadata,
    citations: citationEvents.flat(),
    citationEvents,
    toolCalls,
    ...(lastUsage !== undefined ? { usage: lastUsage } : {}),
    usageEvents,
    ...(done !== undefined ? { done, finishReason: done.finishReason } : {}),
    ...(done?.rawFinishReason !== undefined
      ? { rawFinishReason: done.rawFinishReason }
      : {}),
    ...(done?.providerMetadata !== undefined
      ? { providerMetadata: done.providerMetadata }
      : {}),
    failed,
    ...(failed ? { error: caughtError } : {}),
  };
}
