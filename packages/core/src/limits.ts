/** Per-media-item binary cap (32 MiB). */
export const MAX_MEDIA_ITEM_BYTES = 32 * 1024 * 1024;

/** Per-message total media cap (64 MiB). */
export const MAX_MESSAGE_MEDIA_BYTES = 64 * 1024 * 1024;

/** Bounded printable media type, URL, and provider file id lengths. */
export const MAX_MEDIA_TYPE_LENGTH = 255;
export const MAX_MEDIA_URL_LENGTH = 16_384;
export const MAX_MEDIA_FILE_ID_LENGTH = 1024;

/** Provider error redaction bounds. */
export const MAX_PROVIDER_ERROR_TEXT_LENGTH = 2_000;
export const MAX_PROVIDER_ERROR_REQUEST_ID_LENGTH = 128;
export const MAX_PROVIDER_ERROR_METADATA_LENGTH = 256;

/** Opaque provider metadata caps (256 KiB/entry, 1 MiB/message). */
export const MAX_PROVIDER_METADATA_ENTRY_BYTES = 256 * 1024;
export const MAX_MESSAGE_PROVIDER_METADATA_BYTES = 1024 * 1024;
export const MAX_PROVIDER_METADATA_ADAPTER_LENGTH = 256;
export const MAX_PROVIDER_METADATA_MODEL_LENGTH = 1024;

/** Bounded provider identity fields persisted with sessions. */
export const MAX_PROVIDER_IDENTITY_CONNECTION_LENGTH = 256;
export const MAX_PROVIDER_IDENTITY_ADAPTER_LENGTH = 256;
export const MAX_PROVIDER_IDENTITY_MODEL_LENGTH = 1024;

/** Reasoning text/summary cap per message (1 MiB). */
export const MAX_REASONING_MESSAGE_BYTES = 1024 * 1024;

/** Accumulated assistant output text cap per provider response (4 MiB). */
export const MAX_PROVIDER_OUTPUT_TEXT_BYTES = 4 * 1024 * 1024;

/** Bounded JSON nesting accepted in opaque provider option values. */
export const MAX_PROVIDER_OPTIONS_JSON_DEPTH = 256;

/** Provider embedding operation bounds. */
export const MAX_PROVIDER_EMBEDDING_INPUTS = 2_048;
export const MAX_PROVIDER_EMBEDDING_TOTAL_INPUT_BYTES = 4 * 1024 * 1024;
export const MAX_PROVIDER_EMBEDDING_USER_LENGTH = 256;

/** Provider batch operation bounds. */
export const MAX_PROVIDER_BATCH_ITEMS = 50_000;
export const MAX_PROVIDER_BATCH_CUSTOM_ID_LENGTH = 64;
export const MAX_PROVIDER_BATCH_ID_LENGTH = 256;
export const MAX_PROVIDER_BATCH_LINE_BYTES = 1_048_576;
export const MAX_PROVIDER_BATCH_JSONL_BYTES = 16_777_216;
export const MAX_PROVIDER_BATCH_RESULT_BYTES = 16_777_216;
export const MAX_PROVIDER_BATCH_LIST_LIMIT = 100;
export const MAX_PROVIDER_BATCH_LIST_CURSOR_LENGTH = 1024;

/** Logical-call provider attempt trace bounds. */
export const MAX_PROVIDER_ATTEMPT_TRACE_ATTEMPTS = 32;
export const PROVIDER_ATTEMPT_TRACE_HEAD_ATTEMPTS = 16;
export const PROVIDER_ATTEMPT_TRACE_TAIL_ATTEMPTS = 16;
export const MAX_PROVIDER_ATTEMPT_TRACE_FILTERED_ENTRIES = 32;
export const MAX_PROVIDER_ATTEMPT_TRACE_MISSING_CAPABILITIES = 16;
export const MAX_PROVIDER_ATTEMPT_TRACE_COST_GROUPS = 16;
export const MAX_PROVIDER_ATTEMPT_TRACE_BYTES = 16 * 1024;
export const MAX_PROVIDER_ATTEMPT_TRACE_REQUEST_ID_LENGTH = 128;
export const MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH = 256;

/** Bounded raw finish reason carried by provider `done` events. */
export const MAX_RAW_FINISH_REASON_LENGTH = 256;

/** Citation field and per-message bounds. */
export const MAX_CITATIONS_PER_MESSAGE = 256;
export const MAX_CITATION_URL_LENGTH = 4_096;
export const MAX_CITATION_TITLE_LENGTH = 1_024;
export const MAX_CITATION_QUOTE_LENGTH = 4_096;
/** Bound for one plain-text citation summary rendered in the terminal UI. */
export const MAX_CITATION_DISPLAY_LENGTH = 500;

/** The one limits module for persisted/external content caps. */
export const MEDIA_LIMITS = Object.freeze({
  maxMediaItemBytes: MAX_MEDIA_ITEM_BYTES,
  maxMessageMediaBytes: MAX_MESSAGE_MEDIA_BYTES,
  maxMediaTypeLength: MAX_MEDIA_TYPE_LENGTH,
  maxMediaUrlLength: MAX_MEDIA_URL_LENGTH,
  maxMediaFileIdLength: MAX_MEDIA_FILE_ID_LENGTH,
} as const);

export const PROVIDER_METADATA_LIMITS = Object.freeze({
  maxEntryBytes: MAX_PROVIDER_METADATA_ENTRY_BYTES,
  maxMessageBytes: MAX_MESSAGE_PROVIDER_METADATA_BYTES,
  maxAdapterLength: MAX_PROVIDER_METADATA_ADAPTER_LENGTH,
  maxModelLength: MAX_PROVIDER_METADATA_MODEL_LENGTH,
} as const);

export const PROVIDER_IDENTITY_LIMITS = Object.freeze({
  maxConnectionLength: MAX_PROVIDER_IDENTITY_CONNECTION_LENGTH,
  maxAdapterLength: MAX_PROVIDER_IDENTITY_ADAPTER_LENGTH,
  maxModelLength: MAX_PROVIDER_IDENTITY_MODEL_LENGTH,
} as const);

export const REASONING_LIMITS = Object.freeze({
  maxMessageBytes: MAX_REASONING_MESSAGE_BYTES,
} as const);

export const CITATION_LIMITS = Object.freeze({
  maxCitationsPerMessage: MAX_CITATIONS_PER_MESSAGE,
  maxCitationUrlLength: MAX_CITATION_URL_LENGTH,
  maxCitationTitleLength: MAX_CITATION_TITLE_LENGTH,
  maxCitationQuoteLength: MAX_CITATION_QUOTE_LENGTH,
  maxCitationDisplayLength: MAX_CITATION_DISPLAY_LENGTH,
} as const);

export const PROVIDER_ATTEMPT_TRACE_LIMITS = Object.freeze({
  maxAttempts: MAX_PROVIDER_ATTEMPT_TRACE_ATTEMPTS,
  headAttempts: PROVIDER_ATTEMPT_TRACE_HEAD_ATTEMPTS,
  tailAttempts: PROVIDER_ATTEMPT_TRACE_TAIL_ATTEMPTS,
  maxFilteredEntries: MAX_PROVIDER_ATTEMPT_TRACE_FILTERED_ENTRIES,
  maxMissingCapabilities: MAX_PROVIDER_ATTEMPT_TRACE_MISSING_CAPABILITIES,
  maxCostGroups: MAX_PROVIDER_ATTEMPT_TRACE_COST_GROUPS,
  maxSerializedBytes: MAX_PROVIDER_ATTEMPT_TRACE_BYTES,
  maxRequestIdLength: MAX_PROVIDER_ATTEMPT_TRACE_REQUEST_ID_LENGTH,
  maxStringLength: MAX_PROVIDER_ATTEMPT_TRACE_STRING_LENGTH,
} as const);
