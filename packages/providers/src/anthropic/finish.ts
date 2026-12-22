import { type FinishReason, normalizeFinishReason } from "@mini-agent/core";

/** Maps Anthropic `stop_reason` values onto the stable core finish union. */
export function mapAnthropicStopReason(raw: string): FinishReason {
  const normalized = raw.trim().toLowerCase();
  switch (normalized) {
    case "end_turn":
    case "stop_sequence": {
      return "stop";
    }
    case "tool_use": {
      return "tool_calls";
    }
    case "max_tokens":
    case "model_context_window_exceeded": {
      return "length";
    }
    case "refusal": {
      return "content_filter";
    }
    case "pause_turn": {
      return "incomplete";
    }
    case "schema_enforcement_failed": {
      return "error";
    }
    default: {
      return normalizeFinishReason(raw) ?? "incomplete";
    }
  }
}
