import { sanitizeProviderErrorText } from "@mini-agent/core";

export const MAX_OBSERVATION_FIELD_LENGTH = 256;

/** Bounds and sanitizes one in-memory observation text field. */
export function sanitizeObservationField(value: string): string {
  const sanitized = sanitizeProviderErrorText(value).trim();
  const characters = Array.from(sanitized);
  if (characters.length <= MAX_OBSERVATION_FIELD_LENGTH) {
    return sanitized;
  }
  return `${characters.slice(0, MAX_OBSERVATION_FIELD_LENGTH - 1).join("")}…`;
}
