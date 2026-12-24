import type {
  ProviderRequest,
  ProviderValidationIssue,
} from "@mini-agent/core";
import { OPENAI_RESPONSES_ADAPTER_ID } from "./constants.js";
import { isPlainObject } from "./json.js";
import {
  type OpenAIResponsesReasoningEffort,
  type OpenAIResponsesReasoningSummary,
  parseValidOpenAIResponsesReasoningOption,
} from "./provider-options.js";

function readOpenAIResponsesReasoningOption(
  request: ProviderRequest,
  adapterName: string,
): unknown {
  const rawEntry = request.providerOptions?.[adapterName];
  return isPlainObject(rawEntry) ? rawEntry.reasoning : undefined;
}

/**
 * Validates reasoning request controls. `generation.reasoning.budgetTokens` is
 * unsupported; core and adapter-owned effort values must agree when both set.
 */
export function validateOpenAIResponsesReasoning(
  request: ProviderRequest,
  adapterName = OPENAI_RESPONSES_ADAPTER_ID,
): readonly ProviderValidationIssue[] {
  const issues: ProviderValidationIssue[] = [];
  if (request.generation?.reasoning?.budgetTokens !== undefined) {
    issues.push({
      path: "generation.reasoning.budgetTokens",
      message:
        "Request sets generation.reasoning.budgetTokens, which OpenAI Responses does not support.",
      code: "unsupported_capability",
    });
  }

  const coreEffort = request.generation?.reasoning?.effort;
  const rawReasoning = readOpenAIResponsesReasoningOption(request, adapterName);
  if (rawReasoning === undefined) {
    return issues;
  }
  const providerReasoning =
    parseValidOpenAIResponsesReasoningOption(rawReasoning);
  if (providerReasoning === undefined) {
    // Shape diagnostics are reported by the providerOptions validator.
    return issues;
  }
  const providerEffort = providerReasoning.effort;
  if (
    providerEffort !== undefined &&
    coreEffort !== undefined &&
    providerEffort !== coreEffort
  ) {
    issues.push({
      path: `providerOptions.${adapterName}.reasoning.effort`,
      message: `reasoning.effort "${providerEffort}" conflicts with generation.reasoning.effort "${coreEffort}".`,
      code: "invalid_request",
    });
  }
  return issues;
}

export interface OpenAIResponsesReasoningBody {
  readonly effort?: OpenAIResponsesReasoningEffort;
  readonly summary?: OpenAIResponsesReasoningSummary;
}

/**
 * Builds the top-level Responses `reasoning` object from core effort and
 * adapter-owned reasoning options. Conflicting or malformed combinations fail
 * closed (undefined) so direct body builders never emit invalid configuration.
 */
export function toOpenAIResponsesReasoning(
  request: ProviderRequest,
  adapterName = OPENAI_RESPONSES_ADAPTER_ID,
): OpenAIResponsesReasoningBody | undefined {
  const coreEffort = request.generation?.reasoning?.effort;
  const rawReasoning = readOpenAIResponsesReasoningOption(request, adapterName);
  if (rawReasoning === undefined) {
    return coreEffort === undefined ? undefined : { effort: coreEffort };
  }
  const providerReasoning =
    parseValidOpenAIResponsesReasoningOption(rawReasoning);
  if (providerReasoning === undefined) {
    return undefined;
  }
  const providerEffort = providerReasoning.effort;
  if (
    providerEffort !== undefined &&
    coreEffort !== undefined &&
    providerEffort !== coreEffort
  ) {
    return undefined;
  }
  const effort = providerEffort ?? coreEffort;
  const summary = providerReasoning.summary;
  if (effort === undefined && summary === undefined) {
    return undefined;
  }
  return {
    ...(effort !== undefined ? { effort } : {}),
    ...(summary !== undefined ? { summary } : {}),
  };
}
