export const ANTHROPIC_ADAPTER_ID = "anthropic";
export const ANTHROPIC_DEFAULT_CREDENTIAL_ENV = "ANTHROPIC_API_KEY";
export const ANTHROPIC_DEFAULT_API_VERSION = "2026-10-21";
export const MAX_ANTHROPIC_API_VERSION_LENGTH = 128;
export const ANTHROPIC_MESSAGES_PATH = "/v1/messages";
export const ANTHROPIC_BATCHES_PATH = "/v1/messages/batches";
export const ANTHROPIC_MESSAGES_COUNT_TOKENS_PATH = "/v1/messages/count_tokens";
export const ANTHROPIC_MODELS_PATH = "/v1/models";
export const ANTHROPIC_MODELS_PAGE_LIMIT = 100;
export const ANTHROPIC_MODELS_MAX_ENTRIES = 1_000;

/** Protocol-owned headers that connection-level headers may never set. */
export const ANTHROPIC_RESERVED_HEADERS: readonly string[] = Object.freeze([
  "anthropic-version",
  "anthropic-beta",
]);
