import {
  type CapabilityDescriptor,
  createEmptyCapabilityDescriptor,
} from "@mini-agent/core";

function createStandardCapabilities(): CapabilityDescriptor {
  const capabilities = createEmptyCapabilityDescriptor();
  capabilities.streaming = true;
  capabilities.tools = true;
  capabilities.toolChoice = true;
  capabilities.parallelToolCalls = true;
  capabilities.structuredOutput = true;
  capabilities.inputModalities.text = true;
  capabilities.inputModalities.image = true;
  capabilities.inputModalities.document = true;
  capabilities.inputModalities.audio = true;
  capabilities.citations = true;
  capabilities.promptCaching.auto = true;
  capabilities.promptCaching.explicitBreakpoints = true;
  capabilities.embeddings = true;
  capabilities.batch = true;
  capabilities.modelListing = true;
  capabilities.tokenCounting.estimated = true;
  capabilities.usageDetails.cacheRead = true;
  capabilities.usageDetails.cacheWrite = true;
  capabilities.usageDetails.reasoningTokens = true;
  return capabilities;
}

function createDeepSeekCapabilities(): CapabilityDescriptor {
  const capabilities = createEmptyCapabilityDescriptor();
  capabilities.streaming = true;
  capabilities.tools = true;
  capabilities.toolChoice = true;
  capabilities.parallelToolCalls = false;
  // The descriptor has one coarse structuredOutput flag; DeepSeek supports
  // json_object only and rejects json_schema at dialect preflight.
  capabilities.structuredOutput = true;
  capabilities.reasoning.blocks = true;
  capabilities.inputModalities.text = true;
  capabilities.inputModalities.image = true;
  capabilities.citations = false;
  capabilities.promptCaching.auto = true;
  capabilities.embeddings = false;
  capabilities.batch = false;
  capabilities.modelListing = true;
  capabilities.tokenCounting.estimated = true;
  capabilities.usageDetails.cacheRead = true;
  capabilities.usageDetails.cacheWrite = true;
  capabilities.usageDetails.reasoningTokens = true;
  return capabilities;
}

function createOpenRouterCapabilities(): CapabilityDescriptor {
  const capabilities = createEmptyCapabilityDescriptor();
  capabilities.streaming = true;
  capabilities.tools = true;
  capabilities.toolChoice = true;
  capabilities.parallelToolCalls = true;
  capabilities.structuredOutput = true;
  capabilities.reasoning.blocks = true;
  capabilities.reasoning.signatures = true;
  capabilities.reasoning.summaries = true;
  capabilities.inputModalities.text = true;
  capabilities.inputModalities.image = true;
  capabilities.inputModalities.document = true;
  capabilities.inputModalities.audio = true;
  capabilities.citations = true;
  capabilities.promptCaching.auto = true;
  capabilities.promptCaching.explicitBreakpoints = true;
  capabilities.embeddings = false;
  capabilities.batch = false;
  capabilities.modelListing = true;
  capabilities.tokenCounting.estimated = true;
  capabilities.usageDetails.cacheRead = true;
  capabilities.usageDetails.cacheWrite = true;
  capabilities.usageDetails.reasoningTokens = true;
  return capabilities;
}

/**
 * Standard dialect capabilities for the OpenAI variant at its current Stage 4
 * slice.
 */
export const OPENAI_COMPATIBLE_CAPABILITIES: CapabilityDescriptor =
  Object.freeze(createStandardCapabilities());

/** DeepSeek dialect capabilities; unsupported features fail preflight. */
export const OPENAI_COMPATIBLE_DEEPSEEK_CAPABILITIES: CapabilityDescriptor =
  Object.freeze(createDeepSeekCapabilities());

/** OpenRouter dialect capabilities; embeddings/batch remain unsupported. */
export const OPENAI_COMPATIBLE_OPENROUTER_CAPABILITIES: CapabilityDescriptor =
  Object.freeze(createOpenRouterCapabilities());
