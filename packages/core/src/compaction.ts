import { z } from "zod";
import { CompactionError, errorMessage } from "./errors.js";
import { describeMediaPart } from "./media-artifacts.js";
import { loadPrompt } from "./prompts.js";
import type { LLMProvider, ProviderRequest } from "./provider.js";
import { isMediaContentPart } from "./provider-schemas.js";
import type { ContentPart, Message, Usage } from "./types.js";

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_COMPACTION_THRESHOLD = 0.8;
export const DEFAULT_KEEP_MESSAGES = 6;
export const COMPACTION_PROMPT_VERSION = "1";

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

/**
 * Estimates context tokens from characters. The provider's reported input
 * tokens are preferred whenever they are available.
 */
export function estimateContextTokens(
  system: string | undefined,
  messages: Message[],
): number {
  const chars =
    (system?.length ?? 0) +
    messages.reduce(
      (total, message) =>
        total +
        message.parts.reduce(
          (partTotal, part) => partTotal + serializePart(part).length,
          0,
        ),
      0,
    );
  return Math.ceil(chars / 4);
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
    const keptMessages = input.messages.slice(boundary);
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

function serializeTranscript(messages: Message[]): string {
  return messages
    .map((message) => {
      const content = message.parts.map(serializePart).join("\n");
      return `${message.role.toUpperCase()}:\n${content}`;
    })
    .join("\n\n");
}

function serializePart(part: ContentPart): string {
  if (isMediaContentPart(part)) {
    return describeMediaPart(part);
  }
  switch (part.type) {
    case "text":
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
