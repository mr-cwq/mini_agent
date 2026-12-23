import type {
  ProviderRequest,
  ProviderValidationIssue,
} from "@mini-agent/core";
import { ANTHROPIC_ADAPTER_ID } from "./constants.js";
import {
  type AnthropicContentBlock,
  type AnthropicMappedMessageLocation,
  type AnthropicMappedMessagesResult,
  type AnthropicMessage,
  mapAnthropicMessagesWithLocations,
} from "./messages.js";
import { isJsonRecord } from "./usage.js";

/** Anthropic permits at most four explicit prompt-cache breakpoints per request. */
export const MAX_ANTHROPIC_CACHE_BREAKPOINTS = 4;
/** Default explicit cache breakpoint TTL (5 minutes), also accepted explicitly. */
export const ANTHROPIC_CACHE_TTL_5M_MS = 5 * 60 * 1_000;
/** Optional extended explicit cache breakpoint TTL (1 hour). */
export const ANTHROPIC_CACHE_TTL_1H_MS = 60 * 60 * 1_000;

export interface AnthropicCacheControl {
  readonly type: "ephemeral";
  readonly ttl?: "5m" | "1h";
}

export interface AnthropicSystemTextBlock {
  readonly type: "text";
  readonly text: string;
  readonly cache_control?: AnthropicCacheControl;
}

const CACHE_TTL_LABELS: ReadonlyMap<number, "5m" | "1h"> = new Map([
  [ANTHROPIC_CACHE_TTL_5M_MS, "5m"],
  [ANTHROPIC_CACHE_TTL_1H_MS, "1h"],
]);

/**
 * Maps a core breakpoint TTL onto Anthropic `cache_control`. Omitted TTL uses
 * the default 5-minute cache and omits the wire `ttl` field; only the agreed
 * 5-minute and 1-hour values map.
 */
export function toAnthropicCacheControl(
  ttlMs: number | undefined,
): AnthropicCacheControl | undefined {
  if (ttlMs === undefined) {
    return { type: "ephemeral" };
  }
  const ttl = CACHE_TTL_LABELS.get(ttlMs);
  return ttl === undefined ? undefined : { type: "ephemeral", ttl };
}

function isCacheableMessageBlock(block: AnthropicContentBlock): boolean {
  return block.type !== "thinking" && block.type !== "redacted_thinking";
}

function isCacheableSystemBlock(
  value: unknown,
): value is AnthropicSystemTextBlock {
  return isJsonRecord(value) && value.type === "text";
}

function resolveSystemCacheBlockIndex(system: unknown): number | undefined {
  if (typeof system === "string") {
    return system.length > 0 ? 0 : undefined;
  }
  if (!Array.isArray(system)) {
    return undefined;
  }
  for (let index = system.length - 1; index >= 0; index -= 1) {
    if (isCacheableSystemBlock(system[index])) {
      return index;
    }
  }
  return undefined;
}

export interface AnthropicCacheValidationOptions {
  readonly adapterName?: string;
  readonly model?: string;
}

/**
 * Anthropic explicit prompt-caching preflight. Core already validates mode
 * shape and breakpoint indices; this adds Anthropic's explicit-only mode,
 * four-breakpoint cap, TTL allow-list, duplicate/wire-block collision checks,
 * and target cacheability (non-empty system, message cacheable blocks).
 *
 * `cache.mode: "off"` and an omitted cache send no cache hints on the wire.
 */
export function validateAnthropicCacheOptions(
  request: ProviderRequest,
  options: AnthropicCacheValidationOptions = {},
): readonly ProviderValidationIssue[] {
  const cache: unknown = (request as { readonly cache?: unknown }).cache;
  if (!isJsonRecord(cache)) {
    return [];
  }
  if (cache.mode === "auto") {
    return [
      {
        path: "cache",
        message:
          'Request asks for automatic prompt caching, but capability "promptCaching.auto" is unsupported.',
        code: "unsupported_capability",
      },
    ];
  }
  if (cache.mode !== "explicit") {
    return [];
  }
  const rawBreakpoints = cache.breakpoints;
  if (!Array.isArray(rawBreakpoints)) {
    return [];
  }

  const issues: ProviderValidationIssue[] = [];
  if (rawBreakpoints.length > MAX_ANTHROPIC_CACHE_BREAKPOINTS) {
    issues.push({
      path: "cache.breakpoints",
      message: `Anthropic explicit caching allows at most ${MAX_ANTHROPIC_CACHE_BREAKPOINTS} breakpoints.`,
      code: "invalid_cache",
    });
  }

  const rawMessages: unknown = (request as { readonly messages?: unknown })
    .messages;
  const messages = Array.isArray(rawMessages) ? rawMessages : [];
  const rawTools: unknown = (request as { readonly tools?: unknown }).tools;
  const tools = Array.isArray(rawTools) ? rawTools : [];
  let mappedMessages: AnthropicMappedMessagesResult | undefined;
  let mappedAttempted = false;
  const getMappedMessages = (): AnthropicMappedMessagesResult | undefined => {
    if (mappedAttempted) {
      return mappedMessages;
    }
    mappedAttempted = true;
    try {
      mappedMessages = mapAnthropicMessagesWithLocations({
        messages: request.messages,
        adapterName: options.adapterName ?? ANTHROPIC_ADAPTER_ID,
        model: options.model ?? request.model,
      });
    } catch {
      // Malformed message shapes are reported by the message preflight; skip
      // mapping-dependent cache checks rather than throwing.
      mappedMessages = undefined;
    }
    return mappedMessages;
  };

  let seenSystem = false;
  const seenToolIndices = new Set<number>();
  const seenMessageIndices = new Set<number>();
  const wireTargets = new Map<string, number>();
  const registerWireTarget = (
    key: string,
    breakpointIndex: number,
    path: string,
  ): void => {
    const existing = wireTargets.get(key);
    if (existing !== undefined) {
      issues.push({
        path,
        message: `Cache breakpoints ${existing} and ${breakpointIndex} resolve to the same wire content block.`,
        code: "invalid_cache",
      });
      return;
    }
    wireTargets.set(key, breakpointIndex);
  };

  for (const [breakpointIndex, rawBreakpoint] of rawBreakpoints.entries()) {
    if (!isJsonRecord(rawBreakpoint)) {
      continue;
    }
    const path = `cache.breakpoints.${breakpointIndex}`;
    const ttlMs = rawBreakpoint.ttlMs;
    if (
      ttlMs !== undefined &&
      !(typeof ttlMs === "number" && CACHE_TTL_LABELS.has(ttlMs))
    ) {
      issues.push({
        path: `${path}.ttlMs`,
        message: `Anthropic explicit caching supports only TTL values ${ANTHROPIC_CACHE_TTL_5M_MS} (5m) and ${ANTHROPIC_CACHE_TTL_1H_MS} (1h); omit ttlMs for the default 5-minute cache.`,
        code: "invalid_cache",
      });
    }

    const target = rawBreakpoint.target;
    const rawIndex = rawBreakpoint.index;
    const index =
      typeof rawIndex === "number" &&
      Number.isSafeInteger(rawIndex) &&
      rawIndex >= 0
        ? rawIndex
        : undefined;

    if (target === "system") {
      if (seenSystem) {
        issues.push({
          path,
          message:
            "Duplicate system cache breakpoint; at most one system breakpoint is allowed.",
          code: "invalid_cache",
        });
        continue;
      }
      seenSystem = true;
      const systemBlockIndex = resolveSystemCacheBlockIndex(
        (request as { readonly system?: unknown }).system,
      );
      if (systemBlockIndex === undefined) {
        issues.push({
          path: `${path}.target`,
          message:
            "A system cache breakpoint requires a non-empty request system prompt.",
          code: "invalid_cache",
        });
        continue;
      }
      registerWireTarget(`system:${systemBlockIndex}`, breakpointIndex, path);
      continue;
    }

    if (target === "tool") {
      if (index === undefined) {
        continue;
      }
      if (seenToolIndices.has(index)) {
        issues.push({
          path,
          message: `Duplicate tool cache breakpoint for tools.${index}.`,
          code: "invalid_cache",
        });
        continue;
      }
      seenToolIndices.add(index);
      if (index < tools.length) {
        registerWireTarget(`tool:${index}`, breakpointIndex, path);
      }
      continue;
    }

    if (target === "message") {
      if (index === undefined) {
        continue;
      }
      if (seenMessageIndices.has(index)) {
        issues.push({
          path,
          message: `Duplicate message cache breakpoint for messages.${index}.`,
          code: "invalid_cache",
        });
        continue;
      }
      seenMessageIndices.add(index);
      if (index >= messages.length) {
        continue;
      }
      const mapped = getMappedMessages();
      if (mapped === undefined) {
        continue;
      }
      const location = mapped.sourceLocations[index];
      if (location?.cacheableBlockIndex === undefined) {
        issues.push({
          path: `${path}.index`,
          message:
            "The targeted message has no cacheable content for an Anthropic cache breakpoint.",
          code: "invalid_cache",
        });
        continue;
      }
      registerWireTarget(
        `message:${location.wireMessageIndex}:${location.cacheableBlockIndex}`,
        breakpointIndex,
        path,
      );
    }
  }
  return issues;
}

export interface AnthropicCacheApplicationInput {
  readonly messages: readonly AnthropicMessage[];
  readonly sourceLocations: readonly (
    | AnthropicMappedMessageLocation
    | undefined
  )[];
  readonly system?: string | readonly AnthropicSystemTextBlock[];
  readonly tools?: readonly Record<string, unknown>[];
}

export interface AnthropicCacheApplicationResult {
  readonly messages: readonly AnthropicMessage[];
  readonly system?: string | readonly AnthropicSystemTextBlock[];
  readonly tools: readonly Record<string, unknown>[];
}

function applyCacheControlToSystem(
  system: string | readonly AnthropicSystemTextBlock[] | undefined,
  blockIndex: number,
  control: AnthropicCacheControl,
): string | readonly AnthropicSystemTextBlock[] | undefined {
  if (typeof system === "string") {
    if (system.length === 0 || blockIndex !== 0) {
      return undefined;
    }
    return [{ type: "text", text: system, cache_control: control }];
  }
  if (!Array.isArray(system)) {
    return undefined;
  }
  const target = system[blockIndex];
  if (!isCacheableSystemBlock(target) || target.cache_control !== undefined) {
    return undefined;
  }
  const blocks = system.map((block) => ({ ...block }));
  const clonedTarget = blocks[blockIndex];
  if (clonedTarget === undefined) {
    return undefined;
  }
  blocks[blockIndex] = { ...clonedTarget, cache_control: control };
  return blocks;
}

function applyCacheControlToMessage(
  message: AnthropicMessage,
  blockIndex: number,
  control: AnthropicCacheControl,
): AnthropicMessage | undefined {
  if (typeof message.content === "string") {
    if (message.content.length === 0 || blockIndex !== 0) {
      return undefined;
    }
    return {
      ...message,
      content: [
        { type: "text", text: message.content, cache_control: control },
      ],
    };
  }
  if (!Array.isArray(message.content)) {
    return undefined;
  }
  const target = message.content[blockIndex];
  if (
    target === undefined ||
    !isCacheableMessageBlock(target) ||
    ("cache_control" in target && target.cache_control !== undefined)
  ) {
    return undefined;
  }
  const blocks = message.content.map(
    (block) => ({ ...block }) as AnthropicContentBlock,
  );
  const clonedTarget = blocks[blockIndex];
  if (clonedTarget === undefined) {
    return undefined;
  }
  blocks[blockIndex] = {
    ...clonedTarget,
    cache_control: control,
  } as AnthropicContentBlock;
  return { ...message, content: blocks };
}

/**
 * Applies explicit Anthropic cache breakpoints without mutating the source
 * request or mapped schema objects. Exactly one `cache_control` object is
 * attached per target content block, system block, or tool definition.
 */
export function applyAnthropicCacheBreakpoints(
  request: ProviderRequest,
  input: AnthropicCacheApplicationInput,
): AnthropicCacheApplicationResult {
  const cache: unknown = (request as { readonly cache?: unknown }).cache;
  const baseResult: AnthropicCacheApplicationResult = {
    messages: input.messages,
    ...(input.system !== undefined ? { system: input.system } : {}),
    tools: input.tools === undefined ? [] : [...input.tools],
  };
  if (
    !isJsonRecord(cache) ||
    cache.mode !== "explicit" ||
    !Array.isArray(cache.breakpoints)
  ) {
    return baseResult;
  }

  let nextMessages = [...input.messages];
  let nextSystem = input.system;
  let nextTools = input.tools === undefined ? undefined : [...input.tools];
  const usedWireTargets = new Set<string>();

  for (const rawBreakpoint of cache.breakpoints) {
    if (!isJsonRecord(rawBreakpoint)) {
      continue;
    }
    const ttlMs =
      typeof rawBreakpoint.ttlMs === "number"
        ? rawBreakpoint.ttlMs
        : rawBreakpoint.ttlMs === undefined
          ? undefined
          : Number.NaN;
    const control = toAnthropicCacheControl(ttlMs);
    if (control === undefined) {
      continue;
    }
    const target = rawBreakpoint.target;
    const rawIndex = rawBreakpoint.index;
    const index =
      typeof rawIndex === "number" &&
      Number.isSafeInteger(rawIndex) &&
      rawIndex >= 0
        ? rawIndex
        : undefined;

    if (target === "system") {
      const blockIndex = resolveSystemCacheBlockIndex(nextSystem);
      if (blockIndex === undefined) {
        continue;
      }
      const key = `system:${blockIndex}`;
      if (usedWireTargets.has(key)) {
        continue;
      }
      const updated = applyCacheControlToSystem(
        nextSystem,
        blockIndex,
        control,
      );
      if (updated === undefined) {
        continue;
      }
      nextSystem = updated;
      usedWireTargets.add(key);
      continue;
    }

    if (target === "tool") {
      if (index === undefined) {
        continue;
      }
      const tools = nextTools ?? [];
      if (index >= tools.length) {
        continue;
      }
      const key = `tool:${index}`;
      if (usedWireTargets.has(key)) {
        continue;
      }
      const tool = tools[index];
      if (tool === undefined || Object.hasOwn(tool, "cache_control")) {
        continue;
      }
      nextTools = [...tools];
      nextTools[index] = { ...tool, cache_control: control };
      usedWireTargets.add(key);
      continue;
    }

    if (target === "message") {
      if (index === undefined) {
        continue;
      }
      const location = input.sourceLocations[index];
      if (
        location === undefined ||
        location.cacheableBlockIndex === undefined
      ) {
        continue;
      }
      const wireIndex = location.wireMessageIndex;
      const blockIndex = location.cacheableBlockIndex;
      const key = `message:${wireIndex}:${blockIndex}`;
      if (usedWireTargets.has(key)) {
        continue;
      }
      const message = nextMessages[wireIndex];
      if (message === undefined) {
        continue;
      }
      const updated = applyCacheControlToMessage(message, blockIndex, control);
      if (updated === undefined) {
        continue;
      }
      nextMessages = [...nextMessages];
      nextMessages[wireIndex] = updated;
      usedWireTargets.add(key);
    }
  }

  return {
    messages: nextMessages,
    ...(nextSystem !== undefined ? { system: nextSystem } : {}),
    tools: nextTools ?? [],
  };
}
