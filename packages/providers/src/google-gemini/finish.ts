import type { FinishReason } from "@mini-agent/core";

export interface MapGoogleGeminiFinishReasonOptions {
  /** True when the response contained at least one complete function call. */
  readonly hasToolCalls?: boolean;
}

const CONTENT_FILTER_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "IMAGE_SAFETY",
  "IMAGE_PROHIBITED_CONTENT",
  "IMAGE_RECITATION",
]);

const INCOMPLETE_REASONS = new Set([
  "LANGUAGE",
  "OTHER",
  "IMAGE_OTHER",
  "NO_IMAGE",
]);

const ERROR_REASONS = new Set([
  "MALFORMED_FUNCTION_CALL",
  "UNEXPECTED_TOOL_CALL",
  "TOO_MANY_TOOL_CALLS",
  "MALFORMED_RESPONSE",
  "MISSING_THOUGHT_SIGNATURE",
]);

/**
 * Maps Gemini `finishReason` values onto the stable core finish union.
 * Unknown reasons return undefined so the stream can fail closed as protocol.
 */
export function mapGoogleGeminiFinishReason(
  raw: string,
  options: MapGoogleGeminiFinishReasonOptions = {},
): FinishReason | undefined {
  const normalized = raw.trim().toUpperCase();
  switch (normalized) {
    case "STOP": {
      return options.hasToolCalls === true ? "tool_calls" : "stop";
    }
    case "MAX_TOKENS": {
      return "length";
    }
    default: {
      if (CONTENT_FILTER_REASONS.has(normalized)) {
        return "content_filter";
      }
      if (INCOMPLETE_REASONS.has(normalized)) {
        return "incomplete";
      }
      if (ERROR_REASONS.has(normalized)) {
        return "error";
      }
      return undefined;
    }
  }
}
