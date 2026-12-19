/** Per-media-item binary cap (32 MiB). */
export const MAX_MEDIA_ITEM_BYTES = 32 * 1024 * 1024;

/** Per-message total media cap (64 MiB). */
export const MAX_MESSAGE_MEDIA_BYTES = 64 * 1024 * 1024;

/** Alias used by callers that spell out the media noun. */
export const MEDIA_ITEM_MAX_BYTES = MAX_MEDIA_ITEM_BYTES;
/** Alias used by callers that spell out the media noun. */
export const MEDIA_MESSAGE_MAX_BYTES = MAX_MESSAGE_MEDIA_BYTES;

/** Bounded printable media type, URL, and provider file id lengths. */
export const MAX_MEDIA_TYPE_LENGTH = 255;
export const MAX_MEDIA_URL_LENGTH = 16_384;
export const MAX_MEDIA_FILE_ID_LENGTH = 1024;

/** The one limits module for persisted/external content caps. */
export const MEDIA_LIMITS = Object.freeze({
  maxMediaItemBytes: MAX_MEDIA_ITEM_BYTES,
  maxMessageMediaBytes: MAX_MESSAGE_MEDIA_BYTES,
  maxMediaTypeLength: MAX_MEDIA_TYPE_LENGTH,
  maxMediaUrlLength: MAX_MEDIA_URL_LENGTH,
  maxMediaFileIdLength: MAX_MEDIA_FILE_ID_LENGTH,
} as const);
