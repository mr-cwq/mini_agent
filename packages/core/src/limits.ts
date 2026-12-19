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

export const CITATION_LIMITS = Object.freeze({
  maxCitationsPerMessage: MAX_CITATIONS_PER_MESSAGE,
  maxCitationUrlLength: MAX_CITATION_URL_LENGTH,
  maxCitationTitleLength: MAX_CITATION_TITLE_LENGTH,
  maxCitationQuoteLength: MAX_CITATION_QUOTE_LENGTH,
  maxCitationDisplayLength: MAX_CITATION_DISPLAY_LENGTH,
} as const);
