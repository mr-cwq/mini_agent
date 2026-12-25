import {
  addContextTextChars,
  countContextTokenComponents,
  tokensFromContextCounts,
} from "./compaction.js";
import {
  collectRequiredInputModalities,
  type ProviderRequest,
  REQUEST_INPUT_MODALITIES,
  type RequestInputModality,
} from "./provider.js";
import type { ToolDefinition } from "./types.js";

/** Deterministic capability and modality requirements derived from a request. */
export interface ProviderRequestRequirements {
  /**
   * Canonical capability requirement paths required by the request's tools and
   * options, in fixed order. Media modalities are reported separately.
   */
  readonly requiredCapabilities: readonly string[];
  /** Media input modalities required by messages and tool-result attachments. */
  readonly requiredModalities: readonly RequestInputModality[];
}

/** Request requirements plus the deterministic input-token estimate. */
export interface ProviderRequestAnalysis extends ProviderRequestRequirements {
  /**
   * Estimated input tokens for system text, messages, fixed media estimates,
   * and tool definitions, clamped to a safe integer.
   */
  readonly inputTokens: number;
}

/** Minimal request fields needed for deterministic input-token estimation. */
export type ProviderRequestTokenEstimateInput = Pick<
  ProviderRequest,
  "system" | "messages" | "tools"
>;

/**
 * Derives the capabilities and input modalities a request requires. Ordering is
 * deterministic and independent of message order.
 */
export function deriveProviderRequestRequirements(
  request: ProviderRequest,
): ProviderRequestRequirements {
  const requiredCapabilities: string[] = [];
  if (request.tools.length > 0) {
    requiredCapabilities.push("tools");
  }
  if (request.toolChoice !== undefined) {
    requiredCapabilities.push("toolChoice");
  }
  if (request.parallelToolCalls === true) {
    requiredCapabilities.push("parallelToolCalls");
  }
  if (
    request.responseFormat !== undefined &&
    request.responseFormat !== "text"
  ) {
    requiredCapabilities.push("structuredOutput");
  }
  if (request.generation?.reasoning !== undefined) {
    requiredCapabilities.push("reasoning");
  }
  if (request.cache?.mode === "auto") {
    requiredCapabilities.push("promptCaching.auto");
  } else if (request.cache?.mode === "explicit") {
    requiredCapabilities.push("promptCaching.explicitBreakpoints");
  }

  const found = new Set(collectRequiredInputModalities(request.messages));
  const requiredModalities = REQUEST_INPUT_MODALITIES.filter((modality) =>
    found.has(modality),
  );

  return { requiredCapabilities, requiredModalities };
}

/**
 * Estimates input tokens from system text, conversation text/reasoning/tool
 * text, fixed per-kind media estimates, and tool definitions. Base64 payloads,
 * URLs, file ids, provider metadata, citations, and declared media byte counts
 * are never counted. The result is deterministic and clamped to a safe integer.
 */
export function estimateProviderRequestInputTokens(
  request: ProviderRequestTokenEstimateInput,
): number {
  const counts = countContextTokenComponents(request.system, request.messages);
  for (const tool of request.tools) {
    addToolDefinitionTextChars(counts, tool);
  }
  return tokensFromContextCounts(counts);
}

/** Combines request requirements and input-token estimation. */
export function analyzeProviderRequest(
  request: ProviderRequest,
): ProviderRequestAnalysis {
  const requirements = deriveProviderRequestRequirements(request);
  return {
    ...requirements,
    inputTokens: estimateProviderRequestInputTokens(request),
  };
}

function addToolDefinitionTextChars(
  counts: ReturnType<typeof countContextTokenComponents>,
  tool: ToolDefinition,
): void {
  addContextTextChars(counts, tool.name.length);
  addContextTextChars(counts, tool.description.length);
  addContextTextChars(counts, serializeToolParameters(tool).length);
}

function serializeToolParameters(tool: ToolDefinition): string {
  try {
    return JSON.stringify(tool.parameters) ?? "";
  } catch {
    return "";
  }
}
