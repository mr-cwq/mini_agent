export {
  OPENAI_COMPATIBLE_CAPABILITIES,
  OPENAI_COMPATIBLE_DEEPSEEK_CAPABILITIES,
  OPENAI_COMPATIBLE_OPENROUTER_CAPABILITIES,
} from "./capabilities.js";
export { normalizeOpenAIAnnotations } from "./citations.js";
export {
  createOpenAICompatibleDialectRegistry,
  getDefaultOpenAICompatibleDialectRegistry,
  isOpenAICompatibleVariant,
  isValidOpenAICompatibleDialectId,
  OPENAI_COMPATIBLE_DEEPSEEK_DIALECT,
  OPENAI_COMPATIBLE_DEFAULT_DIALECT,
  OPENAI_COMPATIBLE_DEFAULT_VARIANT,
  OPENAI_COMPATIBLE_DIALECT_ID_PATTERN,
  OPENAI_COMPATIBLE_OPENROUTER_DIALECT,
  OPENAI_COMPATIBLE_VARIANTS,
  type OpenAICompatibleDialectDefinition,
  type OpenAICompatibleDialectRegistry,
  type OpenAICompatibleMaxTokensField,
  type OpenAICompatibleVariant,
} from "./dialects.js";
export {
  MAX_OPENAI_COMPATIBLE_API_VERSION_LENGTH,
  type OpenAICompatibleFields,
  type ResolvedOpenAICompatibleConfig,
  resolveOpenAICompatibleConfig,
  validateOpenAICompatibleFields,
} from "./fields.js";
export {
  OpenAICompatibleProvider,
  type OpenAICompatibleProviderOptions,
} from "./provider.js";
export {
  MAX_OPENAI_COMPATIBLE_VENDOR_FIELD_BYTES,
  MAX_OPENAI_COMPATIBLE_VENDOR_FIELD_DEPTH,
  type OpenAICompatibleReasoningEffort,
  PROTECTED_OPENAI_COMPATIBLE_FIELDS,
  type ResolvedOpenAICompatibleProviderOptions,
  resolveOpenAICompatibleProviderOptions,
  validateOpenAICompatibleProviderOptions,
} from "./provider-options.js";
export {
  MAX_OPENAI_COMPATIBLE_STOP_SEQUENCES,
  preflightOpenAICompatibleRequest,
} from "./request.js";
export {
  MAX_OPENAI_TOOL_CALL_ARGUMENT_BYTES,
  MAX_OPENAI_TOOL_CALL_INDEX,
} from "./stream.js";
export {
  countProviderInputTokens,
  estimateProviderInputTokens,
} from "./token-count.js";
