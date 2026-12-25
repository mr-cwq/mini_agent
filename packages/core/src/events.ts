import type { ApprovalRequest, ApprovalResolution } from "./approval.js";
import type { ProviderAttemptTrace } from "./attempt-trace.js";
import type { CheckpointOutcome } from "./checkpoint.js";
import type { CompactionSummary } from "./compaction.js";
import type {
  GraphLifecycleEvent,
  GraphResultEvent,
} from "./delegation/graph-events.js";
import { MAX_RAW_FINISH_REASON_LENGTH } from "./limits.js";
import type { SubagentType } from "./subagent.js";
import type {
  Citation,
  Message,
  ProviderMetadata,
  TodoItem,
  Usage,
} from "./types.js";

export type DoneReason = "completed" | "max_steps" | "cancelled";

export type SubagentEventPhase =
  "started" | "tool_call" | "completed" | "error";

export const FINISH_REASONS = [
  "stop",
  "tool_calls",
  "length",
  "content_filter",
  "cancelled",
  "incomplete",
  "error",
] as const;

export type FinishReason = (typeof FINISH_REASONS)[number];

/**
 * Normalizes a provider raw finish reason onto the stable union. Unknown
 * non-empty reasons are treated as `incomplete` rather than leaking provider
 * vocabulary.
 */
export function normalizeFinishReason(
  raw: string | null | undefined,
): FinishReason | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "") {
    return null;
  }
  switch (normalized) {
    case "stop": {
      return "stop";
    }
    case "tool_calls":
    case "tool_call":
    case "function_call": {
      return "tool_calls";
    }
    case "length":
    case "max_tokens":
    case "max_output_tokens": {
      return "length";
    }
    case "content_filter": {
      return "content_filter";
    }
    case "cancelled":
    case "canceled":
    case "cancel": {
      return "cancelled";
    }
    case "incomplete": {
      return "incomplete";
    }
    case "error":
    case "failed": {
      return "error";
    }
    default: {
      return "incomplete";
    }
  }
}

/** Bounds a raw provider finish reason for safe event/log transport. */
export function boundRawFinishReason(
  raw: string | null | undefined,
): string | undefined {
  if (raw === null || raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return undefined;
  }
  const characters = Array.from(trimmed);
  if (characters.length <= MAX_RAW_FINISH_REASON_LENGTH) {
    return trimmed;
  }
  return `${characters.slice(0, MAX_RAW_FINISH_REASON_LENGTH - 1).join("")}…`;
}

export interface CompactionEvent {
  type: "compaction";
  summary: CompactionSummary;
  coveredCount: number;
  keptMessages: Message[];
}

export type ProviderEvent =
  | { type: "text_delta"; text: string }
  | { type: "citations"; citations: Citation[] }
  | { type: "reasoning_delta"; text: string }
  | {
      type: "reasoning_end";
      summary?: string;
      providerMetadata?: ProviderMetadata;
    }
  | {
      type: "tool_call_delta";
      index: number;
      id?: string;
      name?: string;
      argumentsDelta?: string;
    }
  | {
      type: "tool_call_end";
      index: number;
      id: string;
      name: string;
      arguments: string;
    }
  | { type: "usage"; usage: Usage }
  | {
      type: "done";
      finishReason: FinishReason | null;
      rawFinishReason?: string;
      providerMetadata?: ProviderMetadata;
    };

export type AgentEvent =
  | { type: "text_delta"; text: string }
  | { type: "citations"; citations: Citation[] }
  | { type: "reasoning_delta"; text: string }
  | { type: "reasoning_end"; summary?: string }
  | { type: "tool_call_start"; id: string; name: string }
  | { type: "tool_call_end"; id: string; name: string; arguments: string }
  | {
      type: "tool_result";
      toolCallId: string;
      name: string;
      content: string;
      isError: boolean;
    }
  | { type: "usage"; usage: Usage }
  | { type: "provider_attempt_trace"; trace: ProviderAttemptTrace }
  | { type: "todo_updated"; todos: TodoItem[] }
  | { type: "checkpoint_created"; outcome: CheckpointOutcome }
  | { type: "approval_requested"; request: ApprovalRequest }
  | { type: "approval_resolved"; resolution: ApprovalResolution }
  | {
      type: "subagent_event";
      toolCallId: string;
      subagentType: SubagentType;
      phase: SubagentEventPhase;
      message: string;
    }
  | CompactionEvent
  | GraphLifecycleEvent
  | GraphResultEvent
  | { type: "error"; error: Error }
  | { type: "done"; reason: DoneReason };

export type { GraphLifecycleEvent, GraphResultEvent };
