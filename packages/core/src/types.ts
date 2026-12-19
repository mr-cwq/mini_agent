export type {
  ArtifactMediaSource,
  AudioPart,
  ContentPart,
  DocumentPart,
  FileIdMediaSource,
  ImagePart,
  InlineMediaSource,
  MediaContentPart,
  MediaSource,
  Message,
  Role,
  TextPart,
  ToolCallPart,
  ToolResultPart,
  UrlMediaSource,
} from "./provider-schemas.js";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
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
