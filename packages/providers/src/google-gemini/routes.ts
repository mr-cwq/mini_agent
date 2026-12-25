import { ConfigError } from "@mini-agent/core";
import {
  type GoogleGeminiApiVersion,
  resolveGoogleGeminiApiProfile,
  supportedGoogleGeminiApiVersions,
} from "./api-profiles.js";
import { GOOGLE_GEMINI_DEFAULT_API_VERSION } from "./constants.js";
import { normalizeGoogleGeminiModelId } from "./models.js";

export interface GoogleGeminiModelsQuery {
  readonly pageSize?: number;
  readonly pageToken?: string;
}

export interface GoogleGeminiBatchesQuery {
  readonly pageSize?: number;
  readonly pageToken?: string;
}

export interface GoogleGeminiRoutes {
  readonly apiVersion: GoogleGeminiApiVersion;
  models(query?: GoogleGeminiModelsQuery): string;
  generateContent(model: string): string;
  streamGenerateContent(model: string): string;
  embedContent(model: string): string;
  batchEmbedContents(model: string): string;
  countTokens(model: string): string;
  batchGenerateContent(model: string): string;
  batches(query?: GoogleGeminiBatchesQuery): string;
  batch(batchId: string): string;
  cancelBatch(batchId: string): string;
  fileDownload(fileId: string): string;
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
    models(query = {}) {
      const params = new URLSearchParams();
      if (query.pageSize !== undefined) {
        params.set("pageSize", String(query.pageSize));
      }
      if (query.pageToken !== undefined) {
        params.set("pageToken", query.pageToken);
      }
      const queryString = params.toString();
      return queryString === ""
        ? `${versionRoot}/models`
        : `${versionRoot}/models?${queryString}`;
    },
    generateContent(model) {
      return `${modelPath(model)}:generateContent`;
    },
    streamGenerateContent(model) {
      return `${modelPath(model)}:streamGenerateContent?alt=sse`;
    },
    embedContent(model) {
      return `${modelPath(model)}:embedContent`;
    },
    batchEmbedContents(model) {
      return `${modelPath(model)}:batchEmbedContents`;
    },
    countTokens(model) {
      return `${modelPath(model)}:countTokens`;
    },
    batchGenerateContent(model) {
      return `${modelPath(model)}:batchGenerateContent`;
    },
    batches(query = {}) {
      const params = new URLSearchParams();
      if (query.pageSize !== undefined) {
        params.set("pageSize", String(query.pageSize));
      }
      if (query.pageToken !== undefined) {
        params.set("pageToken", query.pageToken);
      }
      const queryString = params.toString();
      return queryString === ""
        ? `${versionRoot}/batches`
        : `${versionRoot}/batches?${queryString}`;
    },
    batch(batchId) {
      return `${versionRoot}/batches/${encodeURIComponent(batchId)}`;
    },
    cancelBatch(batchId) {
      return `${versionRoot}/batches/${encodeURIComponent(batchId)}:cancel`;
    },
    fileDownload(fileId) {
      return `${versionRoot}/files/${encodeURIComponent(fileId)}:download?alt=media`;
    },
  };
}
