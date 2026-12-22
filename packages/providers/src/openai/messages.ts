export interface OpenAIPromptCacheBreakpoint {
  readonly mode: "explicit";
  readonly ttl?: "30m" | "12h";
}

export interface OpenAICacheControl {
  readonly type: "ephemeral";
  readonly ttl?: "1h";
}

export interface OpenAITextContentPart {
  readonly type: "text";
  readonly text: string;
  readonly prompt_cache_breakpoint?: OpenAIPromptCacheBreakpoint;
  readonly cache_control?: OpenAICacheControl;
}

export interface OpenAIImageContentPart {
  readonly type: "image_url";
  readonly image_url: { readonly url: string };
}

export interface OpenAIInputAudioContentPart {
  readonly type: "input_audio";
  readonly input_audio: {
    readonly data: string;
    readonly format: "wav" | "mp3";
  };
}

export interface OpenAIFileContentPart {
  readonly type: "file";
  readonly file: {
    readonly file_data?: string;
    readonly file_id?: string;
  };
}

export type OpenAIContentPart =
  | OpenAITextContentPart
  | OpenAIImageContentPart
  | OpenAIInputAudioContentPart
  | OpenAIFileContentPart;

export type OpenAIContent = string | OpenAIContentPart[];

export interface OpenAIToolCall {
  readonly id: string;
  readonly type: "function";
  readonly function: { readonly name: string; readonly arguments: string };
}

export type OpenAIMessage =
  | { role: "system"; content: OpenAIContent }
  | { role: "user"; content: OpenAIContent }
  | {
      role: "assistant";
      content: OpenAIContent | null;
      tool_calls?: OpenAIToolCall[];
      reasoning_content?: string;
      reasoning_details?: readonly unknown[];
    }
  | { role: "tool"; tool_call_id: string; content: OpenAIContent };
