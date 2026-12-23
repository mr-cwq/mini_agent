import { type FinishReason, normalizeFinishReason } from "@mini-agent/core";

/** Maps Responses `incomplete_details.reason` values onto core finish reasons. */
export function mapOpenAIResponsesIncompleteReason(
  raw: string | undefined,
): FinishReason {
  return normalizeFinishReason(raw) ?? "incomplete";
}
