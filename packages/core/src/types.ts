export type {
  ArtifactMediaSource,
  AudioPart,
  Citation,
  ContentPart,
  DocumentPart,
  FileIdMediaSource,
  ImagePart,
  InlineMediaSource,
  MediaContentPart,
  MediaSource,
  Message,
  ProviderMetadata,
  ProviderMetadataEntry,
  ProviderMetadataTarget,
  ReasoningPart,
  Role,
  TextPart,
  ToolCallPart,
  ToolResultPart,
  UrlMediaSource,
} from "./provider-schemas.js";

export type UsageSource = "provider" | "estimated";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
  reasoningTokens?: number;
  /** Missing source is treated as legacy provider-reported usage. */
  source?: UsageSource;
}

export interface JsonSchema {
  type: "object";
  properties?: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
  [key: string]: unknown;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: JsonSchema;
  readOnly: boolean;
}

export type TodoStatus = "pending" | "in_progress" | "completed";

export interface TodoItem {
  content: string;
  status: TodoStatus;
}
