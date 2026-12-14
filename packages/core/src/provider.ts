import type { ProviderEvent } from "./events.js";
import type { Message, ToolDefinition } from "./types.js";

export interface ProviderRequest {
  model: string;
  system?: string;
  messages: Message[];
  tools: ToolDefinition[];
  temperature?: number;
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

export interface LLMProvider {
  readonly name: string;
  stream(request: ProviderRequest): AsyncIterable<ProviderEvent>;
}
