import {
  estimateProviderRequestInputTokens,
  type ProviderTokenCountRequest,
  type ProviderTokenCountResult,
} from "@mini-agent/core";

/**
 * Deterministic, content-free provider input token estimate. Counts system,
 * message text/reasoning/tool text, tool definitions, and fixed per-kind media
 * estimates at roughly four UTF-8 code units per token; base64 payloads, URLs,
 * file ids, citations, and provider metadata are never counted.
 */
export function estimateProviderInputTokens(
  request: ProviderTokenCountRequest,
): number {
  return estimateProviderRequestInputTokens(request);
}

/** Deterministic estimated input token count; never performs network I/O. */
export function countProviderInputTokens(
  request: ProviderTokenCountRequest,
): ProviderTokenCountResult {
  return {
    inputTokens: estimateProviderInputTokens(request),
    source: "estimated",
  };
}
