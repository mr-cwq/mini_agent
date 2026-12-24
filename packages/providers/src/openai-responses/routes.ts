import { OPENAI_RESPONSES_PATH } from "./constants.js";

export interface OpenAIResponsesRoutes {
  responses(): string;
  models(): string;
}

/**
 * `baseURL` is the API base (for example `https://api.openai.com/v1`); every
 * route appends its path beneath it.
 */
export function createOpenAIResponsesRoutes(
  baseURL: string,
): OpenAIResponsesRoutes {
  const root = baseURL.replace(/\/+$/, "");
  return {
    responses() {
      return `${root}${OPENAI_RESPONSES_PATH}`;
    },
    models() {
      return `${root}/models`;
    },
  };
}
