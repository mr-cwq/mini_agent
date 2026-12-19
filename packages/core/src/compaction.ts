import { z } from "zod";
import { CompactionError, errorMessage } from "./errors.js";
import { describeMediaPart } from "./media-artifacts.js";
import { loadPrompt } from "./prompts.js";
import type { LLMProvider, ProviderRequest } from "./provider.js";
import {
  isMediaContentPart,
  type ProviderMetadataTarget,
  stripForeignProviderMetadata,
} from "./provider-schemas.js";
import type { ContentPart, Message, ReasoningPart, Usage } from "./types.js";

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_COMPACTION_THRESHOLD = 0.8;
export const DEFAULT_KEEP_MESSAGES = 6;
export const COMPACTION_PROMPT_VERSION = "1";

/**
 * Fixed token estimates for media parts and tool-result attachments. Estimates
 * depend only on the media kind and never on base64 payload size, URL length,
 * file ids, or declared byte counts.
 */
export const MEDIA_TOKEN_ESTIMATES = Object.freeze({
  image: 1600,
  document: 4000,
  audio: 1000,
} as const);

const COMPACTION_SUMMARY_HEADING = "## Compaction summary";

export const compactionSummarySchema = z.object({
  goal: z.string(),
  decisions: z.array(z.string()),
  files: z.array(z.string()),
  pending: z.array(z.string()),
  errors: z.array(z.string()),
});

export type CompactionSummary = z.infer<typeof compactionSummarySchema>;

export interface CompactionOptions {
  provider: LLMProvider;
  model: string;
  contextWindow?: number;
  threshold?: number;
  keepMessages?: number;
  temperature?: number;
  maxOutputTokens?: number;
}

export interface CompactionContext {
  messages: Message[];
  system?: string;
  lastInputTokens?: number;
}

export interface CompactionInput {
  messages: Message[];
  system?: string;
  signal?: AbortSignal;
}

export interface CompactionResult {
  summary: CompactionSummary;
  coveredCount: number;
  keptMessages: Message[];
  promptVersion: string;
  usage: Usage;
}

interface ContextTokenCounts {
  textChars: number;
  mediaTokens: number;
}

/**
 * Estimates context tokens from system text, conversation text, reasoning
 * text, and tool text, plus fixed per-kind media token estimates. Base64
 * payloads, URLs, file ids, provider metadata, citations, and declared media
 * byte counts are never counted. The result is deterministic and clamped to a
 * safe integer. The provider's reported input tokens are preferred whenever
 * they are available.
 */
export function estimateContextTokens(
  system: string | undefined,
  messages: readonly Message[],
): number {
  const counts: ContextTokenCounts = {
    textChars: safeCountAdd(0, system?.length ?? 0),
    mediaTokens: 0,
  };
  for (const message of messages) {
    for (const part of message.parts) {
      countPartTokens(part, counts);
    }
  }
  const textTokens = Math.ceil(counts.textChars / 4);
  const total = textTokens + counts.mediaTokens;
  return Number.isSafeInteger(total) ? total : Number.MAX_SAFE_INTEGER;
}

function countPartTokens(part: ContentPart, counts: ContextTokenCounts): void {
  if (isMediaContentPart(part)) {
    counts.mediaTokens = safeCountAdd(
      counts.mediaTokens,
      MEDIA_TOKEN_ESTIMATES[part.type],
    );
    return;
  }
  switch (part.type) {
    case "text": {
      counts.textChars = safeCountAdd(counts.textChars, part.text.length);
      break;
    }
    case "reasoning": {
      counts.textChars = safeCountAdd(counts.textChars, part.text?.length ?? 0);
      counts.textChars = safeCountAdd(
        counts.textChars,
        part.summary?.length ?? 0,
      );
      break;
    }
    case "tool_call": {
      counts.textChars = safeCountAdd(counts.textChars, part.name.length);
      counts.textChars = safeCountAdd(counts.textChars, part.arguments.length);
      break;
    }
    case "tool_result": {
      counts.textChars = safeCountAdd(counts.textChars, part.content.length);
      for (const attachment of part.attachments ?? []) {
        counts.mediaTokens = safeCountAdd(
          counts.mediaTokens,
          MEDIA_TOKEN_ESTIMATES[attachment.type],
        );
      }
      break;
    }
  }
}

function safeCountAdd(total: number, next: number): number {
  const sum = total + next;
  return Number.isSafeInteger(sum) ? sum : Number.MAX_SAFE_INTEGER;
}

/**
 * Returns the first message index that belongs to the kept context. The
 * boundary moves backwards while the first kept message is a tool result so a
 * tool call is never separated from its results.
 */
export function keepBoundary(
  messages: Message[],
  keepMessages: number,
): number {
  let boundary = Math.max(0, messages.length - Math.max(0, keepMessages));
  while (boundary > 0 && messages[boundary]?.role === "tool") {
    boundary -= 1;
  }
  return boundary;
}

export interface CompactedSystemParts {
  base: string;
  summary?: string;
}

/**
 * Splits a system prompt into its base and any compaction summary section.
 */
export function splitCompactedSystem(
  system: string | undefined,
): CompactedSystemParts {
  const value = system ?? "";
  const index = value.indexOf(COMPACTION_SUMMARY_HEADING);
  if (index < 0) {
    return { base: value.trim() };
  }

  return {
    base: value.slice(0, index).trim(),
    summary: value.slice(index).trim(),
  };
}

/**
 * Replaces any previous compaction section with the latest summary while
 * preserving the base system prompt.
 */
export function composeCompactedSystem(
  baseSystem: string | undefined,
  summary: CompactionSummary,
): string {
  const lines = [
    COMPACTION_SUMMARY_HEADING,
    `Goal: ${summary.goal === "" ? "(none)" : summary.goal}`,
    ...listSection("Decisions", summary.decisions),
    ...listSection("Files", summary.files),
    ...listSection("Pending", summary.pending),
    ...listSection("Errors", summary.errors),
  ];

  const base = splitCompactedSystem(baseSystem).base;

  return [base, lines.join("\n")]
    .filter((section) => section !== "")
    .join("\n\n");
}

export class Compaction {
  readonly contextWindow: number;
  readonly threshold: number;
  readonly keepMessages: number;
  private readonly options: CompactionOptions;

  constructor(options: CompactionOptions) {
    this.options = options;
    this.contextWindow = options.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    this.threshold = options.threshold ?? DEFAULT_COMPACTION_THRESHOLD;
    this.keepMessages = options.keepMessages ?? DEFAULT_KEEP_MESSAGES;
  }

  /**
   * Returns an equivalent compaction configuration for a different context
   * window, leaving the summary model and other tuning unchanged.
   */
  withContextWindow(contextWindow: number): Compaction {
    return new Compaction({ ...this.options, contextWindow });
  }

  shouldCompact(context: CompactionContext): boolean {
    if (keepBoundary(context.messages, this.keepMessages) <= 0) {
      return false;
    }

    const tokens =
      context.lastInputTokens !== undefined && context.lastInputTokens > 0
        ? context.lastInputTokens
        : estimateContextTokens(context.system, context.messages);

    return tokens >= this.contextWindow * this.threshold;
  }

  async compact(input: CompactionInput): Promise<CompactionResult> {
    const boundary = keepBoundary(input.messages, this.keepMessages);
    if (boundary <= 0) {
      throw new CompactionError(
        "Nothing to compact: the conversation does not exceed the kept message window.",
      );
    }

    const covered = input.messages.slice(0, boundary);
    const keptMessages = projectKeptMessages(input.messages.slice(boundary), {
      adapter: this.options.provider.name,
      model: this.options.model,
    });
    const summarized = await this.summarize(
      covered,
      input.system,
      input.signal,
    );

    return {
      summary: summarized.summary,
      coveredCount: covered.length,
      keptMessages,
      promptVersion: COMPACTION_PROMPT_VERSION,
      usage: summarized.usage,
    };
  }

  private async summarize(
    covered: Message[],
    currentSystem: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ summary: CompactionSummary; usage: Usage }> {
    const template = await loadPrompt("compact");
    const system = template.replaceAll(
      "{{version}}",
      COMPACTION_PROMPT_VERSION,
    );
    const transcript = serializeTranscript(covered);
    const requestText = [
      "Existing system context:",
      currentSystem?.trim() ? currentSystem : "(none)",
      "",
      "Conversation to compact:",
      transcript,
    ].join("\n");

    const request: ProviderRequest = {
      model: this.options.model,
      system,
      messages: [
        { role: "user", parts: [{ type: "text", text: requestText }] },
      ],
      tools: [],
      ...(this.options.temperature !== undefined
        ? { temperature: this.options.temperature }
        : {}),
      ...(this.options.maxOutputTokens !== undefined
        ? { maxOutputTokens: this.options.maxOutputTokens }
        : {}),
      ...(signal ? { signal } : {}),
    };

    let text = "";
    let providerUsage: Usage | undefined;
    try {
      for await (const event of this.options.provider.stream(request)) {
        if (event.type === "text_delta") {
          text += event.text;
        } else if (event.type === "usage") {
          providerUsage = event.usage;
        }
      }
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }
      throw new CompactionError(
        `Compaction summary request failed: ${errorMessage(error)}`,
        { cause: error },
      );
    }

    if (text.trim() === "") {
      throw new CompactionError(
        "Compaction summary response contained no text.",
      );
    }

    const value = parseSummaryJson(text);
    const parsed = compactionSummarySchema.safeParse(value);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((issue) => {
          const issuePath = issue.path.join(".");
          return `${issuePath === "" ? "(root)" : issuePath}: ${issue.message}`;
        })
        .join("; ");
      throw new CompactionError(
        `Compaction summary failed validation: ${issues}`,
      );
    }

    return {
      summary: parsed.data,
      usage: normalizeSummaryUsage(providerUsage, request, text),
    };
  }
}

function normalizeSummaryUsage(
  usage: Usage | undefined,
  request: ProviderRequest,
  output: string,
): Usage {
  if (
    usage !== undefined &&
    (usage.totalTokens > 0 || usage.inputTokens > 0 || usage.outputTokens > 0)
  ) {
    return usage.totalTokens > 0
      ? usage
      : {
          ...usage,
          totalTokens: usage.inputTokens + usage.outputTokens,
        };
  }

  const inputTokens = estimateContextTokens(request.system, request.messages);
  const outputTokens = Math.ceil(output.length / 4);
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    source: "estimated",
  };
}

function parseSummaryJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenced?.[1] ?? trimmed;

  try {
    return JSON.parse(candidate);
  } catch (error) {
    throw new CompactionError(
      `Compaction summary is not valid JSON: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

/**
 * Projects kept messages onto the compact provider adapter and model.
 *
 * Foreign provider metadata is removed from messages, parts, and tool-result
 * attachments. Reasoning blocks are retained when they are unbound (neither
 * the reasoning part nor its message carries provider metadata) or when their
 * effective metadata (part-level, falling back to message-level) includes an
 * entry matching the target; reasoning bound only to another adapter/model is
 * dropped. Messages left without parts are omitted. Input messages are never
 * mutated.
 */
function projectKeptMessages(
  messages: readonly Message[],
  target: ProviderMetadataTarget,
): Message[] {
  const projected: Message[] = [];
  for (const message of messages) {
    const stripped = stripForeignProviderMetadata(message, target);
    const parts: ContentPart[] = [];
    for (const [index, part] of stripped.parts.entries()) {
      if (part.type === "reasoning") {
        const original = message.parts[index];
        if (
          original?.type === "reasoning" &&
          !isReasoningPortable(original, message, target)
        ) {
          continue;
        }
      }
      parts.push(part);
    }
    if (parts.length === 0 && message.parts.length > 0) {
      continue;
    }
    projected.push(
      parts.length === stripped.parts.length
        ? stripped
        : { ...stripped, parts },
    );
  }
  return projected;
}

/**
 * A reasoning block is unbound (portable) when neither the part nor its
 * message carries provider metadata. Part-level metadata takes precedence over
 * message-level metadata; when any metadata exists, the block is portable only
 * if at least one entry is bound to the target adapter and model.
 */
function isReasoningPortable(
  part: ReasoningPart,
  message: Message,
  target: ProviderMetadataTarget,
): boolean {
  const partMetadata = part.providerMetadata;
  const entries =
    partMetadata !== undefined && partMetadata.length > 0
      ? partMetadata
      : (message.providerMetadata ?? []);
  if (entries.length === 0) {
    return true;
  }
  return entries.some(
    (entry) => entry.adapter === target.adapter && entry.model === target.model,
  );
}

/**
 * Serializes covered messages for the compact model. Only portable text and
 * tool content are included: reasoning text/summary, provider metadata,
 * base64 bytes, media URLs/file ids, and citation fields are excluded. Media
 * parts and tool-result attachments become placeholders via
 * `describeMediaPart`; remote sources without local bytes have no byte count
 * and serialize as `[image image/png]` (or `[image]` when no media type is
 * declared), never exposing the URL or file id. Empty serialized parts are
 * omitted so reasoning-only parts and empty messages add no stray content.
 */
function serializeTranscript(messages: Message[]): string {
  return messages
    .map((message) => {
      const content = message.parts
        .map(serializePart)
        .filter((serialized) => serialized !== "")
        .join("\n");
      return content === ""
        ? undefined
        : `${message.role.toUpperCase()}:\n${content}`;
    })
    .filter((entry): entry is string => entry !== undefined)
    .join("\n\n");
}

function serializePart(part: ContentPart): string {
  if (isMediaContentPart(part)) {
    return describeMediaPart(part);
  }
  switch (part.type) {
    case "text":
      // Only the answer text is summary input; citations and metadata are not.
      return part.text;
    case "tool_call":
      return `[tool_call ${part.name} ${part.arguments}]`;
    case "tool_result": {
      const attachments = (part.attachments ?? [])
        .map(describeMediaPart)
        .join(" ");
      return `[tool_result ${part.toolCallId}${part.isError ? " error" : ""}] ${part.content}${attachments === "" ? "" : ` ${attachments}`}`;
    }
    case "reasoning":
      // Reasoning text/summary and opaque metadata are never summary input.
      return "";
  }
}

function listSection(title: string, values: string[]): string[] {
  if (values.length === 0) {
    return [`${title}: (none)`];
  }
  return [`${title}:`, ...values.map((value) => `- ${value}`)];
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
