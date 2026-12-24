/**
 * Internal registry of supported Gemini Developer API wire profiles. A profile
 * captures version-specific behavior so the adapter can fail closed on
 * versions it has not explicitly verified.
 */
export const GOOGLE_GEMINI_API_PROFILES = Object.freeze({
  v1beta: Object.freeze({ apiVersion: "v1beta" }),
} as const);

export type GoogleGeminiApiVersion = keyof typeof GOOGLE_GEMINI_API_PROFILES;

export interface GoogleGeminiApiProfile {
  readonly apiVersion: GoogleGeminiApiVersion;
}

const PROFILES: Readonly<Record<string, GoogleGeminiApiProfile>> =
  GOOGLE_GEMINI_API_PROFILES;

export function resolveGoogleGeminiApiProfile(
  apiVersion: unknown,
): GoogleGeminiApiProfile | undefined {
  if (typeof apiVersion !== "string") {
    return undefined;
  }
  return Object.hasOwn(PROFILES, apiVersion) ? PROFILES[apiVersion] : undefined;
}

export function supportedGoogleGeminiApiVersions(): readonly string[] {
  return Object.keys(GOOGLE_GEMINI_API_PROFILES);
}
