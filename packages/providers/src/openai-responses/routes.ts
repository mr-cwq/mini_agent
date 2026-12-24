import {
  OPENAI_RESPONSES_EMBEDDINGS_PATH,
  OPENAI_RESPONSES_INPUT_TOKENS_PATH,
  OPENAI_RESPONSES_PATH,
} from "./constants.js";

export interface OpenAIResponsesRoutes {
  responses(): string;
  inputTokens(): string;
  embeddings(): string;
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
    inputTokens() {
      return `${root}${OPENAI_RESPONSES_INPUT_TOKENS_PATH}`;
    },
    embeddings() {
      return `${root}${OPENAI_RESPONSES_EMBEDDINGS_PATH}`;
    },
    models() {
      return `${root}/models`;
    },
  };
}
