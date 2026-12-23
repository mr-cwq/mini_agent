import {
  type CapabilityDescriptor,
  createEmptyCapabilityDescriptor,
} from "@mini-agent/core";

function createAnthropicCapabilities(): CapabilityDescriptor {
  const capabilities = createEmptyCapabilityDescriptor();
  capabilities.streaming = true;
  capabilities.tools = true;
  capabilities.toolChoice = true;
  capabilities.parallelToolCalls = true;
  capabilities.inputModalities.text = true;
  capabilities.inputModalities.image = true;
  capabilities.inputModalities.document = true;
  capabilities.citations = true;
  capabilities.structuredOutput = true;
  capabilities.promptCaching.auto = false;
  capabilities.promptCaching.explicitBreakpoints = true;
  capabilities.reasoning.blocks = true;
  capabilities.reasoning.signatures = true;
  capabilities.usageDetails.cacheRead = true;
  capabilities.usageDetails.cacheWrite = true;
  capabilities.usageDetails.reasoningTokens = true;
  capabilities.batch = true;
  capabilities.modelListing = true;
  capabilities.tokenCounting.provider = true;
  return capabilities;
}

/**
 * Foundation capability descriptor for the Anthropic Messages adapter. Only
 * implemented features are advertised; later Stage 5 tickets extend this.
 */
export const ANTHROPIC_CAPABILITIES: CapabilityDescriptor = Object.freeze(
  createAnthropicCapabilities(),
);
