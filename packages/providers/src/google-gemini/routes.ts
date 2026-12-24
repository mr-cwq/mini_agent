import { ConfigError } from "@mini-agent/core";
import {
  type GoogleGeminiApiVersion,
  resolveGoogleGeminiApiProfile,
  supportedGoogleGeminiApiVersions,
} from "./api-profiles.js";
import { GOOGLE_GEMINI_DEFAULT_API_VERSION } from "./constants.js";
import { normalizeGoogleGeminiModelId } from "./models.js";

export interface GoogleGeminiRoutes {
  readonly apiVersion: GoogleGeminiApiVersion;
  models(): string;
  generateContent(model: string): string;
  streamGenerateContent(model: string): string;
}

/**
 * Google Gemini `baseURL` is the service root (with an optional proxy path
 * prefix); every route appends `/{apiVersion}/...`.
 */
export function createGoogleGeminiRoutes(
  baseURL: string,
  apiVersion: string = GOOGLE_GEMINI_DEFAULT_API_VERSION,
): GoogleGeminiRoutes {
  const profile = resolveGoogleGeminiApiProfile(apiVersion);
  if (profile === undefined) {
    throw new ConfigError(
      `Unsupported Google Gemini apiVersion. Supported versions: ${supportedGoogleGeminiApiVersions().join(", ")}.`,
    );
  }
  const root = baseURL.replace(/\/+$/, "");
  const versionRoot = `${root}/${profile.apiVersion}`;
  const modelPath = (model: string): string => {
    const normalized = normalizeGoogleGeminiModelId(model);
    if (normalized === undefined) {
      throw new ConfigError("Google Gemini route requires a valid model id.");
    }
    return `${versionRoot}/models/${encodeURIComponent(normalized)}`;
  };
  return {
    apiVersion: profile.apiVersion,
    models() {
      return `${versionRoot}/models`;
    },
    generateContent(model) {
      return `${modelPath(model)}:generateContent`;
    },
    streamGenerateContent(model) {
      return `${modelPath(model)}:streamGenerateContent?alt=sse`;
    },
  };
}
