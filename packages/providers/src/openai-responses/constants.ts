export const OPENAI_RESPONSES_ADAPTER_ID = "openai-responses";
export const OPENAI_RESPONSES_DEFAULT_CREDENTIAL_ENV = "OPENAI_API_KEY";
export const OPENAI_RESPONSES_PATH = "/responses";
export const OPENAI_RESPONSES_INPUT_TOKENS_PATH = "/responses/input_tokens";
export const OPENAI_RESPONSES_EMBEDDINGS_PATH = "/embeddings";
/** Fixed endpoint and per-item URL used by the Responses Batch API. */
export const OPENAI_RESPONSES_BATCH_ITEM_URL = "/v1/responses";
export const OPENAI_RESPONSES_ENCRYPTED_REASONING_INCLUDE =
  "reasoning.encrypted_content";

/** Protocol-owned headers that connection-level headers may never set. */
export const OPENAI_RESPONSES_RESERVED_HEADERS: readonly string[] =
  Object.freeze(["openai-beta"]);
