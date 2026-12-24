export const GOOGLE_GEMINI_ADAPTER_ID = "google-gemini";
export const GOOGLE_GEMINI_DEFAULT_CREDENTIAL_ENV = "GEMINI_API_KEY";
export const GOOGLE_GEMINI_DEFAULT_API_VERSION = "v1beta";
export const GOOGLE_GEMINI_DEFAULT_BASE_URL =
  "https://generativelanguage.googleapis.com";
export const MAX_GOOGLE_GEMINI_API_VERSION_LENGTH = 32;

/** Protocol-owned headers that connection-level headers may never set. */
export const GOOGLE_GEMINI_RESERVED_HEADERS: readonly string[] = Object.freeze([
  "x-goog-api-key",
]);

export const MAX_GOOGLE_GEMINI_MODEL_ID_LENGTH = 256;

/** Gemini GenerateContent accepts at most five stop sequences. */
export const MAX_GOOGLE_GEMINI_STOP_SEQUENCES = 5;

/** Bounded Gemini model listing pagination limits. */
export const GOOGLE_GEMINI_MODELS_PAGE_SIZE = 100;
export const GOOGLE_GEMINI_MODELS_MAX_ENTRIES = 1_000;
export const MAX_GOOGLE_GEMINI_PAGE_TOKEN_LENGTH = 1_024;

/** Bound on output parts counted across one streaming response. */
export const MAX_GOOGLE_GEMINI_PARTS_PER_CHUNK = 1_024;
export const MAX_GOOGLE_GEMINI_STREAM_PARTS = 16_384;

/** Bound on accumulated plain text emitted by one streaming response (4 MiB). */
export const MAX_GOOGLE_GEMINI_OUTPUT_TEXT_BYTES = 4 * 1024 * 1024;
/** Bound on accumulated thought summary text emitted by one response (1 MiB). */
export const MAX_GOOGLE_GEMINI_REASONING_BYTES = 1024 * 1024;
