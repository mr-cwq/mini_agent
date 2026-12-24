import {
  OPENAI_RESPONSES_BATCH_ITEM_URL,
  OPENAI_RESPONSES_EMBEDDINGS_PATH,
  OPENAI_RESPONSES_INPUT_TOKENS_PATH,
  OPENAI_RESPONSES_PATH,
} from "./constants.js";

export interface OpenAIResponsesBatchListQuery {
  readonly limit?: number;
  readonly after?: string;
}

export interface OpenAIResponsesRoutes {
  responses(): string;
  inputTokens(): string;
  embeddings(): string;
  models(): string;
  files(): string;
  batches(query?: OpenAIResponsesBatchListQuery): string;
  batch(batchId: string): string;
  cancelBatch(batchId: string): string;
  fileContent(fileId: string): string;
  readonly batchItemUrl: string;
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

/**
 * `baseURL` is the API base (for example `https://api.openai.com/v1`); every
 * route appends its path beneath it. Dynamic path segments are encoded, and
 * callers validate ids before routing.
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
    files() {
      return `${root}/files`;
    },
    batches(query = {}) {
      const params: Array<readonly [string, string]> = [];
      if (query.limit !== undefined) {
        params.push(["limit", String(query.limit)]);
      }
      if (query.after !== undefined) {
        params.push(["after", query.after]);
      }
      return withQuery(`${root}/batches`, params);
    },
    batch(batchId) {
      return `${root}/batches/${encodeURIComponent(batchId)}`;
    },
    cancelBatch(batchId) {
      return `${root}/batches/${encodeURIComponent(batchId)}/cancel`;
    },
    fileContent(fileId) {
      return `${root}/files/${encodeURIComponent(fileId)}/content`;
    },
    batchItemUrl: OPENAI_RESPONSES_BATCH_ITEM_URL,
  };
}
