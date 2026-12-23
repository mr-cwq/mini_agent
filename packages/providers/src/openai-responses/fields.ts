import type {
  ProviderAdapterIssue,
  ProviderAdapterValidationContext,
  ProviderAdapterValidationResult,
} from "../adapters/types.js";
import { validationIssues, validationOk } from "../adapters/validation.js";
import { OPENAI_RESPONSES_ADAPTER_ID } from "./constants.js";

/** The Responses foundation adapter has no adapter-specific connection fields. */
export type OpenAIResponsesFields = Readonly<Record<string, never>>;

export function validateOpenAIResponsesFields(
  raw: Readonly<Record<string, unknown>>,
  context: ProviderAdapterValidationContext,
): ProviderAdapterValidationResult<OpenAIResponsesFields> {
  const issues: ProviderAdapterIssue[] = [];
  for (const key of Object.keys(raw)) {
    issues.push({
      path: `${context.path}.${key}`,
      message: `Unknown field for adapter "${OPENAI_RESPONSES_ADAPTER_ID}".`,
    });
  }
  if (issues.length > 0) {
    return validationIssues(issues);
  }
  return validationOk(Object.freeze({}) as OpenAIResponsesFields);
}
