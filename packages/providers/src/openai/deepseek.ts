import type {
  JsonObject,
  Message,
  ProviderError,
  ProviderOptionsValidationIssue,
  ProviderRequest,
  ProviderValidationIssue,
} from "@mini-agent/core";
import type { OpenAICompatibleStreamReasoningHandler } from "./dialects.js";
import type { OpenAIMultimodalValidationOptions } from "./multimodal.js";
import type { ResolvedOpenAICompatibleProviderOptions } from "./provider-options.js";
import {
  createDialectReasoningMetadata,
  type DialectMetadataTarget,
  selectDeepSeekReasoningContent,
} from "./reasoning.js";
import { isJsonRecord } from "./usage.js";

export const DEEPSEEK_MULTIMODAL_OPTIONS: OpenAIMultimodalValidationOptions = {
  allowToolResultAttachments: true,
  allowedToolResultAttachmentTypes: ["image"],
  dialectLabel: "deepseek",
};

/** DeepSeek providerOptions restrictions layered on top of generic validation. */
export function validateDeepSeekProviderOptions(
  options: JsonObject,
): readonly ProviderOptionsValidationIssue[] {
  const issues: ProviderOptionsValidationIssue[] = [];
  if (options.reasoningEffort === "medium") {
    issues.push({
      path: "reasoningEffort",
      message: "reasoningEffort must be one of: low, high.",
    });
  }
  if (options.maxTokensField === "max_completion_tokens") {
    issues.push({
      path: "maxTokensField",
      message:
        'The deepseek dialect supports only "max_tokens" for maxOutputTokens.',
    });
  }
  return issues;
}

/** DeepSeek-specific request preflight (json_object-only structured output, generation limits). */
export function validateDeepSeekRequest(
  request: ProviderRequest,
): readonly ProviderValidationIssue[] {
  const issues: ProviderValidationIssue[] = [];
  const responseFormat = request.responseFormat;
  if (isJsonRecord(responseFormat) && responseFormat.type === "json_schema") {
    issues.push({
      path: "responseFormat",
      message:
        'The deepseek dialect supports only "text" and "json_object" response formats; json_schema is unsupported.',
      code: "unsupported_capability",
    });
  }
  if (request.generation?.seed !== undefined) {
    issues.push({
      path: "generation.seed",
      message: "The deepseek dialect does not support generation.seed.",
      code: "unsupported_capability",
    });
  }
  if (request.n !== undefined) {
    issues.push({
      path: "n",
      message: "The deepseek dialect does not support n.",
      code: "unsupported_capability",
    });
  }
  if (request.generation?.reasoning?.budgetTokens !== undefined) {
    issues.push({
      path: "generation.reasoning.budgetTokens",
      message:
        "The deepseek dialect does not support generation.reasoning.budgetTokens.",
      code: "unsupported_capability",
    });
  }
  if (request.generation?.reasoning?.effort === "medium") {
    issues.push({
      path: "generation.reasoning.effort",
      message:
        'The deepseek dialect supports only "low" and "high" reasoning effort.',
      code: "unsupported_capability",
    });
  }
  return issues;
}

export function applyDeepSeekReasoningOptions(
  request: ProviderRequest,
  options: ResolvedOpenAICompatibleProviderOptions,
  body: Record<string, unknown>,
): void {
  const effort =
    options.reasoningEffort ?? request.generation?.reasoning?.effort;
  if (effort !== undefined) {
    body.reasoning_effort = effort;
  }
}

export function mapDeepSeekAssistantReasoning(
  message: Message,
  target: DialectMetadataTarget,
  request: ProviderRequest,
): { readonly reasoning_content?: string } {
  if (request.tools.length === 0) {
    return {};
  }
  const reasoningContent = selectDeepSeekReasoningContent(message, target);
  return reasoningContent === undefined
    ? {}
    : { reasoning_content: reasoningContent };
}

export function createDeepSeekStreamReasoningHandler(input: {
  readonly target: DialectMetadataTarget;
  readonly fail: (message: string) => ProviderError;
}): OpenAICompatibleStreamReasoningHandler {
  let active = false;
  let sawReasoning = false;
  return {
    processDelta(delta) {
      const rawReasoning = delta.reasoning_content;
      if (rawReasoning === undefined || rawReasoning === null) {
        return [];
      }
      if (typeof rawReasoning !== "string") {
        throw input.fail(
          "Provider stream contained an invalid reasoning_content delta.",
        );
      }
      if (rawReasoning === "") {
        return [];
      }
      active = true;
      sawReasoning = true;
      return [{ type: "reasoning_delta", text: rawReasoning }];
    },
    isActive() {
      return active;
    },
    flush() {
      if (!active) {
        return undefined;
      }
      active = false;
      if (!sawReasoning) {
        return undefined;
      }
      return {
        providerMetadata: createDialectReasoningMetadata(input.target),
      };
    },
  };
}
