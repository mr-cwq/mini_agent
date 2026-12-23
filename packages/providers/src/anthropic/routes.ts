import {
  ANTHROPIC_BATCHES_PATH,
  ANTHROPIC_MESSAGES_COUNT_TOKENS_PATH,
  ANTHROPIC_MESSAGES_PATH,
  ANTHROPIC_MODELS_PATH,
} from "./constants.js";

export interface AnthropicModelsQuery {
  readonly limit?: number;
  readonly afterId?: string;
}

export interface AnthropicBatchListQuery {
  readonly limit?: number;
  readonly afterId?: string;
}

export interface AnthropicRoutes {
  messages(): string;
  countTokens(): string;
  models(query?: AnthropicModelsQuery): string;
  batches(query?: AnthropicBatchListQuery): string;
  batch(batchId: string): string;
  cancelBatch(batchId: string): string;
  batchResults(batchId: string): string;
}

function withQuery(path: string, params: URLSearchParams): string {
  const queryString = params.toString();
  return queryString === "" ? path : `${path}?${queryString}`;
}

/**
 * Anthropic `baseURL` is the API root (with an optional proxy path prefix);
 * every route appends its own `/v1/...` path.
 */
export function createAnthropicRoutes(baseURL: string): AnthropicRoutes {
  const root = baseURL.replace(/\/+$/, "");
  const batchPath = (batchId: string) =>
    `${root}${ANTHROPIC_BATCHES_PATH}/${encodeURIComponent(batchId)}`;
  return {
    messages() {
      return `${root}${ANTHROPIC_MESSAGES_PATH}`;
    },
    countTokens() {
      return `${root}${ANTHROPIC_MESSAGES_COUNT_TOKENS_PATH}`;
    },
    models(query = {}) {
      const params = new URLSearchParams();
      if (query.limit !== undefined) {
        params.set("limit", String(query.limit));
      }
      if (query.afterId !== undefined) {
        params.set("after_id", query.afterId);
      }
      return withQuery(`${root}${ANTHROPIC_MODELS_PATH}`, params);
    },
    batches(query = {}) {
      const params = new URLSearchParams();
      if (query.limit !== undefined) {
        params.set("limit", String(query.limit));
      }
      if (query.afterId !== undefined) {
        params.set("after_id", query.afterId);
      }
      return withQuery(`${root}${ANTHROPIC_BATCHES_PATH}`, params);
    },
    batch(batchId) {
      return batchPath(batchId);
    },
    cancelBatch(batchId) {
      return `${batchPath(batchId)}/cancel`;
    },
    batchResults(batchId) {
      return `${batchPath(batchId)}/results`;
    },
  };
}
