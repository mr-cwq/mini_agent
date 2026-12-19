import type { ApprovalRequest, ApprovalResolution } from "./approval.js";
import type { CheckpointOutcome } from "./checkpoint.js";
import type { CompactionSummary } from "./compaction.js";
import type {
  GraphLifecycleEvent,
  GraphResultEvent,
} from "./delegation/graph-events.js";
import type { SubagentType } from "./subagent.js";
import type { Citation, Message, TodoItem, Usage } from "./types.js";

export type DoneReason = "completed" | "max_steps" | "cancelled";

export type SubagentEventPhase =
  "started" | "tool_call" | "completed" | "error";

export interface CompactionEvent {
  type: "compaction";
  summary: CompactionSummary;
  coveredCount: number;
  keptMessages: Message[];
}

export type ProviderEvent =
  | { type: "text_delta"; text: string }
  | { type: "citations"; citations: Citation[] }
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
  | { type: "done"; finishReason: string | null };

export type AgentEvent =
  | { type: "text_delta"; text: string }
  | { type: "citations"; citations: Citation[] }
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
