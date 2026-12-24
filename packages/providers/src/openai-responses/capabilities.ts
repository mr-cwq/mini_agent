import {
  type CapabilityDescriptor,
  createEmptyCapabilityDescriptor,
} from "@mini-agent/core";

function createOpenAIResponsesCapabilities(): CapabilityDescriptor {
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
  capabilities.promptCaching.auto = true;
  capabilities.citations = true;
  capabilities.batch = true;
  capabilities.usageDetails.cacheRead = true;
  capabilities.usageDetails.reasoningTokens = true;
  capabilities.embeddings = true;
  capabilities.modelListing = true;
  capabilities.tokenCounting.provider = true;
  capabilities.tokenCounting.estimated = false;
  return capabilities;
}

/**
 * Capability descriptor for the OpenAI Responses adapter. Only implemented
 * features are advertised.
 */
export const OPENAI_RESPONSES_CAPABILITIES: CapabilityDescriptor =
  Object.freeze(createOpenAIResponsesCapabilities());
