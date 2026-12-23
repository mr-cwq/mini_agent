import {
  ANTHROPIC_MESSAGES_COUNT_TOKENS_PATH,
  ANTHROPIC_MESSAGES_PATH,
  ANTHROPIC_MODELS_PATH,
} from "./constants.js";

export interface AnthropicModelsQuery {
  readonly limit?: number;
  readonly afterId?: string;
}

export interface AnthropicRoutes {
  messages(): string;
  countTokens(): string;
  models(query?: AnthropicModelsQuery): string;
}

/**
 * Anthropic `baseURL` is the API root (with an optional proxy path prefix);
 * every route appends its own `/v1/...` path.
 */
export function createAnthropicRoutes(baseURL: string): AnthropicRoutes {
  const root = baseURL.replace(/\/+$/, "");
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
      const queryString = params.toString();
      return `${root}${ANTHROPIC_MODELS_PATH}${queryString === "" ? "" : `?${queryString}`}`;
    },
  };
}
