import { ANTHROPIC_MESSAGES_PATH } from "./constants.js";

export interface AnthropicRoutes {
  messages(): string;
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
  };
}
