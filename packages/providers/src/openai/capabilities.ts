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
  capabilities.inputModalities.text = true;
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
 * slice. Later slices enable structured output, citations, caching,
 * multimodal inputs, embeddings, batch, and dialect-specific features as they
 * are implemented.
 */
export const OPENAI_COMPATIBLE_CAPABILITIES: CapabilityDescriptor =
  Object.freeze(createStandardCapabilities());
