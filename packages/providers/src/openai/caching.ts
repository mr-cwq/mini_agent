import type {
  CacheBreakpoint,
  Message,
  ProviderRequest,
  ProviderValidationIssue,
} from "@mini-agent/core";
import type {
  OpenAICacheControl,
  OpenAIMessage,
  OpenAIPromptCacheBreakpoint,
  OpenAITextContentPart,
} from "./messages.js";
import { isJsonRecord } from "./usage.js";

export const MAX_OPENAI_COMPATIBLE_CACHE_BREAKPOINTS = 4;
export const OPENAI_COMPATIBLE_CACHE_TTL_30M_MS = 30 * 60 * 1_000;
export const OPENAI_COMPATIBLE_CACHE_TTL_12H_MS = 12 * 60 * 60 * 1_000;
export const OPENROUTER_CACHE_TTL_1H_MS = 60 * 60 * 1_000;

const SUPPORTED_TTLS: ReadonlySet<number> = new Set([
  OPENAI_COMPATIBLE_CACHE_TTL_30M_MS,
  OPENAI_COMPATIBLE_CACHE_TTL_12H_MS,
]);

const CACHE_TTL_LABELS: ReadonlyMap<number, "30m" | "12h"> = new Map([
  [OPENAI_COMPATIBLE_CACHE_TTL_30M_MS, "30m"],
  [OPENAI_COMPATIBLE_CACHE_TTL_12H_MS, "12h"],
]);

/**
 * Standard explicit prompt-caching preflight. Core has already checked mode
 * shape and in-range message indices; this adds standard target/TTL/count
 * rules and requires a source system prompt for system breakpoints.
 *
 * `cache.mode: "off"` sends no cache hint, but it cannot disable provider-side
 * implicit prompt caching.
 */
export function validateStandardCacheOptions(
  request: ProviderRequest,
): readonly ProviderValidationIssue[] {
  const cache = request.cache;
  if (
    cache === undefined ||
    cache === null ||
    typeof cache !== "object" ||
    cache.mode !== "explicit" ||
    !Array.isArray(cache.breakpoints)
  ) {
    return [];
  }
  const issues: ProviderValidationIssue[] = [];
  const breakpoints = cache.breakpoints;
  if (breakpoints.length > MAX_OPENAI_COMPATIBLE_CACHE_BREAKPOINTS) {
    issues.push({
      path: "cache.breakpoints",
      message: `Standard explicit caching allows at most ${MAX_OPENAI_COMPATIBLE_CACHE_BREAKPOINTS} breakpoints.`,
      code: "invalid_cache",
    });
  }
  for (const [index, breakpoint] of breakpoints.entries()) {
    if (!isJsonRecord(breakpoint)) {
      continue;
    }
    const path = `cache.breakpoints.${index}`;
    if (breakpoint.target === "tool") {
      issues.push({
        path: `${path}.target`,
        message:
          'The standard dialect does not support tool cache breakpoints; use "system" or "message".',
        code: "invalid_cache",
      });
    }
    if (
      breakpoint.ttlMs !== undefined &&
      !SUPPORTED_TTLS.has(breakpoint.ttlMs)
    ) {
      issues.push({
        path: `${path}.ttlMs`,
        message: `Standard explicit caching supports only TTL values ${OPENAI_COMPATIBLE_CACHE_TTL_30M_MS} (30m) and ${OPENAI_COMPATIBLE_CACHE_TTL_12H_MS} (12h).`,
        code: "invalid_cache",
      });
    }
    if (
      breakpoint.target === "system" &&
      (request.system === undefined || request.system === "")
    ) {
      issues.push({
        path: `${path}.target`,
        message:
          "A system cache breakpoint requires a non-empty request system prompt.",
        code: "invalid_cache",
      });
    }
    if (
      breakpoint.target === "message" &&
      typeof breakpoint.index === "number" &&
      Number.isSafeInteger(breakpoint.index)
    ) {
      const message = request.messages[breakpoint.index];
      if (message !== undefined && !messageSupportsTextBreakpoint(message)) {
        issues.push({
          path: `${path}.index`,
          message:
            "The targeted message has no text content for a cache breakpoint.",
          code: "invalid_cache",
        });
      }
    }
  }
  return issues;
}

function messageSupportsTextBreakpoint(message: Message): boolean {
  if (!isJsonRecord(message) || !Array.isArray(message.parts)) {
    return true;
  }
  return message.parts.some(
    (part) =>
      isJsonRecord(part) &&
      ((part.type === "text" &&
        typeof part.text === "string" &&
        part.text.length > 0) ||
        (part.type === "tool_result" &&
          typeof part.content === "string" &&
          part.content.length > 0)),
  );
}

export interface StandardCacheApplicationResult {
  readonly messages: readonly OpenAIMessage[];
  readonly tools?: readonly Record<string, unknown>[];
  readonly requestCacheOptions?: { readonly mode: "explicit" };
}

/**
 * Applies standard explicit cache breakpoints to already-mapped wire messages.
 * String content becomes text content-part arrays when a breakpoint targets it.
 */
export function applyStandardCacheBreakpoints(
  request: ProviderRequest,
  messages: readonly OpenAIMessage[],
  sourceToWireIndex: readonly number[],
): StandardCacheApplicationResult {
  const cache = request.cache;
  if (cache === undefined || cache.mode !== "explicit") {
    return { messages };
  }
  const nextMessages = [...messages];
  for (const breakpoint of cache.breakpoints ?? []) {
    const wireIndex = wireIndexForBreakpoint(
      breakpoint,
      nextMessages,
      sourceToWireIndex,
    );
    if (wireIndex === undefined) {
      continue;
    }
    const message = nextMessages[wireIndex];
    if (message === undefined) {
      continue;
    }
    const content = applyBreakpointToContent(message.content, breakpoint);
    if (content !== undefined) {
      nextMessages[wireIndex] = { ...message, content } as OpenAIMessage;
    }
  }
  return {
    messages: nextMessages,
    requestCacheOptions: { mode: "explicit" },
  };
}

function wireIndexForBreakpoint(
  breakpoint: CacheBreakpoint,
  messages: readonly OpenAIMessage[],
  sourceToWireIndex: readonly number[],
): number | undefined {
  if (breakpoint.target === "system") {
    return messages.findIndex((message) => message.role === "system");
  }
  if (breakpoint.target === "message" && breakpoint.index !== undefined) {
    return sourceToWireIndex[breakpoint.index];
  }
  return undefined;
}

function applyBreakpointToContent(
  content: OpenAIMessage["content"],
  breakpoint: CacheBreakpoint,
): OpenAIMessage["content"] | undefined {
  const marker = cacheBreakpointMarker(breakpoint);
  if (marker === undefined) {
    return undefined;
  }
  if (typeof content === "string") {
    return [
      {
        type: "text",
        text: content,
        prompt_cache_breakpoint: marker,
      },
    ];
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  const parts = content.map((part) => ({ ...part }));
  let targetIndex = -1;
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    if (parts[index]?.type === "text") {
      targetIndex = index;
      break;
    }
  }
  if (targetIndex === -1) {
    return undefined;
  }
  const target = parts[targetIndex];
  if (target === undefined || target.type !== "text") {
    return undefined;
  }
  parts[targetIndex] = {
    ...target,
    prompt_cache_breakpoint: marker,
  } satisfies OpenAITextContentPart;
  return parts;
}

function cacheBreakpointMarker(
  breakpoint: CacheBreakpoint,
): OpenAIPromptCacheBreakpoint | undefined {
  if (breakpoint.ttlMs === undefined) {
    return { mode: "explicit" };
  }
  const ttl = CACHE_TTL_LABELS.get(breakpoint.ttlMs);
  if (ttl === undefined) {
    return undefined;
  }
  return { mode: "explicit", ttl };
}

/**
 * OpenRouter explicit caching preflight: system, message, and tool targets are
 * supported, at most four breakpoints are allowed, and the only supported TTL
 * override is one hour.
 */
export function validateOpenRouterCacheOptions(
  request: ProviderRequest,
): readonly ProviderValidationIssue[] {
  const cache = request.cache;
  if (
    cache === undefined ||
    cache === null ||
    typeof cache !== "object" ||
    cache.mode !== "explicit" ||
    !Array.isArray(cache.breakpoints)
  ) {
    return [];
  }
  const issues: ProviderValidationIssue[] = [];
  const breakpoints = cache.breakpoints;
  if (breakpoints.length > MAX_OPENAI_COMPATIBLE_CACHE_BREAKPOINTS) {
    issues.push({
      path: "cache.breakpoints",
      message: `The openrouter dialect allows at most ${MAX_OPENAI_COMPATIBLE_CACHE_BREAKPOINTS} cache breakpoints.`,
      code: "invalid_cache",
    });
  }
  for (const [index, breakpoint] of breakpoints.entries()) {
    if (!isJsonRecord(breakpoint)) {
      continue;
    }
    const path = `cache.breakpoints.${index}`;
    if (breakpoint.ttlMs !== OPENROUTER_CACHE_TTL_1H_MS) {
      issues.push({
        path: `${path}.ttlMs`,
        message: `The openrouter dialect requires the ${OPENROUTER_CACHE_TTL_1H_MS} ms (1h) cache TTL on explicit breakpoints.`,
        code: "invalid_cache",
      });
    }
    if (
      breakpoint.target === "system" &&
      (request.system === undefined || request.system === "")
    ) {
      issues.push({
        path: `${path}.target`,
        message:
          "A system cache breakpoint requires a non-empty request system prompt.",
        code: "invalid_cache",
      });
    }
    if (
      breakpoint.target === "message" &&
      typeof breakpoint.index === "number" &&
      Number.isSafeInteger(breakpoint.index)
    ) {
      const message = request.messages[breakpoint.index];
      if (message !== undefined && !messageSupportsTextBreakpoint(message)) {
        issues.push({
          path: `${path}.index`,
          message:
            "The targeted message has no text content for a cache breakpoint.",
          code: "invalid_cache",
        });
      }
    }
  }
  return issues;
}

export interface OpenRouterCacheApplicationResult {
  readonly messages: readonly OpenAIMessage[];
  readonly tools: readonly Record<string, unknown>[];
}

/**
 * Applies OpenRouter explicit cache breakpoints as Anthropic-style
 * `cache_control` blocks on system/message content and tool definitions.
 */
export function applyOpenRouterCacheBreakpoints(
  request: ProviderRequest,
  messages: readonly OpenAIMessage[],
  sourceToWireIndex: readonly number[],
  tools: readonly Record<string, unknown>[],
): OpenRouterCacheApplicationResult {
  const cache = request.cache;
  if (cache === undefined || cache.mode !== "explicit") {
    return { messages, tools };
  }
  const nextMessages = [...messages];
  const nextTools = [...tools];
  for (const breakpoint of cache.breakpoints ?? []) {
    const control = openRouterCacheControl(breakpoint);
    if (control === undefined) {
      continue;
    }
    if (breakpoint.target === "tool") {
      const toolIndex = breakpoint.index;
      if (toolIndex === undefined) {
        continue;
      }
      const tool = nextTools[toolIndex];
      if (tool !== undefined) {
        nextTools[toolIndex] = { ...tool, cache_control: control };
      }
      continue;
    }
    const wireIndex = wireIndexForBreakpoint(
      breakpoint,
      nextMessages,
      sourceToWireIndex,
    );
    if (wireIndex === undefined) {
      continue;
    }
    const message = nextMessages[wireIndex];
    if (message === undefined) {
      continue;
    }
    const content = applyCacheControlToContent(message.content, control);
    if (content !== undefined) {
      nextMessages[wireIndex] = { ...message, content } as OpenAIMessage;
    }
  }
  return { messages: nextMessages, tools: nextTools };
}

function openRouterCacheControl(
  breakpoint: CacheBreakpoint,
): OpenAICacheControl | undefined {
  if (breakpoint.ttlMs === OPENROUTER_CACHE_TTL_1H_MS) {
    return { type: "ephemeral", ttl: "1h" };
  }
  return undefined;
}

function applyCacheControlToContent(
  content: OpenAIMessage["content"],
  control: OpenAICacheControl,
): OpenAIMessage["content"] | undefined {
  if (typeof content === "string") {
    return [{ type: "text", text: content, cache_control: control }];
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  const parts = content.map((part) => ({ ...part }));
  let targetIndex = -1;
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    if (parts[index]?.type === "text") {
      targetIndex = index;
      break;
    }
  }
  if (targetIndex === -1) {
    return undefined;
  }
  const target = parts[targetIndex];
  if (target === undefined || target.type !== "text") {
    return undefined;
  }
  parts[targetIndex] = {
    ...target,
    cache_control: control,
  } satisfies OpenAITextContentPart;
  return parts;
}
