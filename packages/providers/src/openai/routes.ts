import {
  ConfigError,
  ProviderRequestError,
  type ProviderValidationIssue,
} from "@mini-agent/core";
import { hasControlCharacters } from "../adapters/security.js";
import type { ProviderAuthStrategyId } from "../adapters/types.js";
import type { OpenAICompatibleVariant } from "./dialects.js";

export const MAX_OPENAI_COMPATIBLE_DEPLOYMENT_NAME_LENGTH = 256;
export const AZURE_OPENAI_API_VERSION_QUERY = "api-version";
export const OPENAI_BATCH_CHAT_COMPLETIONS_URL = "/v1/chat/completions";

/** Variant-owned auth policy: allowed strategies and default selection. */
export interface OpenAICompatibleVariantAuthPolicy {
  readonly allowed: readonly ProviderAuthStrategyId[];
  readonly defaultStrategy: ProviderAuthStrategyId;
}

const OPENAI_VARIANT_AUTH_POLICY: OpenAICompatibleVariantAuthPolicy =
  Object.freeze({
    allowed: Object.freeze(["bearer"] as const),
    defaultStrategy: "bearer",
  });

const AZURE_VARIANT_AUTH_POLICY: OpenAICompatibleVariantAuthPolicy =
  Object.freeze({
    allowed: Object.freeze(["api-key", "bearer"] as const),
    defaultStrategy: "api-key",
  });

export function variantAuthPolicy(
  variant: OpenAICompatibleVariant,
): OpenAICompatibleVariantAuthPolicy {
  return variant === "azure"
    ? AZURE_VARIANT_AUTH_POLICY
    : OPENAI_VARIANT_AUTH_POLICY;
}

export interface OpenAICompatibleRouteConfig {
  readonly variant: OpenAICompatibleVariant;
  readonly apiVersion?: string;
}

export interface OpenAICompatibleBatchListQuery {
  readonly limit?: number;
  readonly after?: string;
}

export interface OpenAICompatibleRoutes {
  chat(model: string): string;
  embeddings(model: string): string;
  models(): string;
  files(): string;
  batches(query?: OpenAICompatibleBatchListQuery): string;
  batch(batchId: string): string;
  cancelBatch(batchId: string): string;
  fileContent(fileId: string): string;
  readonly batchItemUrl: string;
}

/** Validation issues for an Azure deployment name derived from the profile model. */
export function validateAzureDeploymentName(
  model: unknown,
): readonly ProviderValidationIssue[] {
  if (
    typeof model !== "string" ||
    model.trim() === "" ||
    model === "." ||
    model === ".." ||
    model.length > MAX_OPENAI_COMPATIBLE_DEPLOYMENT_NAME_LENGTH ||
    hasControlCharacters(model)
  ) {
    return [
      {
        path: "model",
        message: `Azure deployment name must be a non-empty printable string of at most ${MAX_OPENAI_COMPATIBLE_DEPLOYMENT_NAME_LENGTH} characters and must not be "." or "..".`,
        code: "invalid_request",
      },
    ];
  }
  return [];
}

/** Validates an Azure deployment name and throws a path-named request error. */
export function preflightAzureDeploymentName(model: unknown): string {
  const issues = validateAzureDeploymentName(model);
  if (issues.length === 0) {
    return model as string;
  }
  throw new ProviderRequestError(issues);
}

function encodeDeploymentName(model: string): string {
  preflightAzureDeploymentName(model);
  return encodeURIComponent(model);
}

/**
 * Classic Azure OpenAI connections use a resource-root base URL with no path;
 * the API version and fixed routes supply the versioning and deployment scope.
 */
export function validateAzureResourceRoot(baseURL: string): string | undefined {
  let url: URL;
  try {
    url = new URL(baseURL);
  } catch {
    return "Azure OpenAI base URL must be a valid URL.";
  }
  if (
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return "Azure OpenAI base URL must not include userinfo, query, or fragment.";
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    return "Azure OpenAI base URL must be the resource root with no path.";
  }
  return undefined;
}

function azureOrigin(baseURL: string): string {
  const error = validateAzureResourceRoot(baseURL);
  if (error !== undefined) {
    throw new ConfigError(error);
  }
  return new URL(baseURL).origin;
}

function azureApiVersion(config: OpenAICompatibleRouteConfig): string {
  if (config.apiVersion === undefined || config.apiVersion === "") {
    throw new ConfigError(
      'OpenAI-compatible variant "azure" requires apiVersion.',
    );
  }
  return config.apiVersion;
}

function withQuery(
  base: string,
  params: readonly (readonly [string, string])[],
): string {
  if (params.length === 0) {
    return base;
  }
  const query = params
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join("&");
  return `${base}?${query}`;
}

function azureApiVersionParam(
  config: OpenAICompatibleRouteConfig,
): readonly [string, string] {
  return [AZURE_OPENAI_API_VERSION_QUERY, azureApiVersion(config)];
}

/**
 * Creates fixed, validated route builders for one variant. Variants own
 * endpoints, api-version placement, and deployment-name encoding; dialects
 * remain independent wire-mapping presets.
 */
export function createOpenAICompatibleRoutes(
  config: OpenAICompatibleRouteConfig,
  baseURL: string,
): OpenAICompatibleRoutes {
  if (config.variant === "azure") {
    const origin = azureOrigin(baseURL);
    const versionParam = azureApiVersionParam(config);
    const azureUrl = (path: string): string =>
      withQuery(`${origin}${path}`, [versionParam]);
    return {
      chat(model) {
        return azureUrl(
          `/openai/deployments/${encodeDeploymentName(model)}/chat/completions`,
        );
      },
      embeddings(model) {
        return azureUrl(
          `/openai/deployments/${encodeDeploymentName(model)}/embeddings`,
        );
      },
      models() {
        return azureUrl("/openai/models");
      },
      files() {
        return azureUrl("/openai/files");
      },
      batches(query = {}) {
        const params: Array<readonly [string, string]> = [versionParam];
        if (query.limit !== undefined) {
          params.push(["limit", String(query.limit)]);
        }
        if (query.after !== undefined) {
          params.push(["after", query.after]);
        }
        return withQuery(`${origin}/openai/batches`, params);
      },
      batch(batchId) {
        return azureUrl(`/openai/batches/${encodeURIComponent(batchId)}`);
      },
      cancelBatch(batchId) {
        return azureUrl(
          `/openai/batches/${encodeURIComponent(batchId)}/cancel`,
        );
      },
      fileContent(fileId) {
        return azureUrl(`/openai/files/${encodeURIComponent(fileId)}/content`);
      },
      batchItemUrl: OPENAI_BATCH_CHAT_COMPLETIONS_URL,
    };
  }

  const base = baseURL.replace(/\/+$/, "");
  return {
    chat() {
      return `${base}/chat/completions`;
    },
    embeddings() {
      return `${base}/embeddings`;
    },
    models() {
      return `${base}/models`;
    },
    files() {
      return `${base}/files`;
    },
    batches(query = {}) {
      const params: Array<readonly [string, string]> = [];
      if (query.limit !== undefined) {
        params.push(["limit", String(query.limit)]);
      }
      if (query.after !== undefined) {
        params.push(["after", query.after]);
      }
      return withQuery(`${base}/batches`, params);
    },
    batch(batchId) {
      return `${base}/batches/${batchId}`;
    },
    cancelBatch(batchId) {
      return `${base}/batches/${batchId}/cancel`;
    },
    fileContent(fileId) {
      return `${base}/files/${fileId}/content`;
    },
    batchItemUrl: OPENAI_BATCH_CHAT_COMPLETIONS_URL,
  };
}
