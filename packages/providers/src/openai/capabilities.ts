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
  capabilities.modelListing = true;
  capabilities.tokenCounting.estimated = true;
  capabilities.usageDetails.cacheRead = true;
  capabilities.usageDetails.cacheWrite = true;
  capabilities.usageDetails.reasoningTokens = true;
  return capabilities;
}

/**
 * Standard dialect capabilities for the OpenAI variant at its current Stage 4
 * slice. Batch and dialect-specific features are enabled as later slices
 * implement them.
 */
export const OPENAI_COMPATIBLE_CAPABILITIES: CapabilityDescriptor =
  Object.freeze(createStandardCapabilities());
