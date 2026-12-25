import {
  type CapabilityDescriptor,
  createEmptyCapabilityDescriptor,
} from "@mini-agent/core";

function createGoogleGeminiCapabilities(): CapabilityDescriptor {
  const capabilities = createEmptyCapabilityDescriptor();
  capabilities.streaming = true;
  capabilities.tools = true;
  capabilities.toolChoice = true;
  capabilities.parallelToolCalls = true;
  capabilities.structuredOutput = true;
  capabilities.modelListing = true;
  capabilities.reasoning.blocks = true;
  capabilities.reasoning.signatures = true;
  capabilities.reasoning.summaries = true;
  capabilities.inputModalities.text = true;
  capabilities.inputModalities.image = true;
  capabilities.inputModalities.document = true;
  capabilities.inputModalities.audio = true;
  capabilities.promptCaching.auto = true;
  capabilities.citations = true;
  capabilities.embeddings = true;
  capabilities.batch = true;
  capabilities.tokenCounting.provider = true;
  capabilities.usageDetails.cacheRead = true;
  capabilities.usageDetails.reasoningTokens = true;
  return capabilities;
}

/**
 * Foundation capability descriptor for the Google Gemini adapter. Only
 * implemented features are advertised; later Stage 7 tickets extend this.
 */
export const GOOGLE_GEMINI_CAPABILITIES: CapabilityDescriptor = Object.freeze(
  createGoogleGeminiCapabilities(),
);
