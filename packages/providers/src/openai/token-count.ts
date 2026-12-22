import {
  addContextTextChars,
  type ContextTokenCounts,
  countContextTokenComponents,
  type ProviderTokenCountRequest,
  type ProviderTokenCountResult,
  type ToolDefinition,
  tokensFromContextCounts,
} from "@mini-agent/core";

function countTool(counts: ContextTokenCounts, tool: ToolDefinition): void {
  addContextTextChars(counts, tool.name.length);
  addContextTextChars(counts, tool.description.length);
  try {
    const serialized = JSON.stringify(tool.parameters);
    if (serialized !== undefined) {
      addContextTextChars(counts, serialized.length);
    }
  } catch {
    // Non-serializable tool schemas are rejected by request preflight; the
    // estimator stays deterministic and content-independent here.
  }
}

/**
 * Deterministic, content-free provider input token estimate. Counts system,
 * message text/reasoning/tool text, tool definitions, and fixed per-kind media
 * estimates at roughly four UTF-8 code units per token; base64 payloads, URLs,
 * file ids, citations, and provider metadata are never counted.
 */
export function estimateProviderInputTokens(
  request: ProviderTokenCountRequest,
): number {
  const counts = countContextTokenComponents(request.system, request.messages);
  for (const tool of request.tools) {
    countTool(counts, tool);
  }
  return tokensFromContextCounts(counts);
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
