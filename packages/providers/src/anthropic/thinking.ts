import type {
  ProviderMetadata,
  ProviderOptionsValidationIssue,
  ProviderRequest,
  ProviderValidationIssue,
} from "@mini-agent/core";
import { isJsonRecord, type JsonRecord } from "./usage.js";

export const ANTHROPIC_THINKING_TYPES = [
  "adaptive",
  "enabled",
  "disabled",
  "between_tools",
] as const;
export type AnthropicThinkingType = (typeof ANTHROPIC_THINKING_TYPES)[number];

export const ANTHROPIC_THINKING_DISPLAY_VALUES = [
  "summarized",
  "omitted",
] as const;
export type AnthropicThinkingDisplay =
  (typeof ANTHROPIC_THINKING_DISPLAY_VALUES)[number];

/** Dialect marker stored inside reasoning metadata to avoid cross-adapter reuse. */
export const ANTHROPIC_THINKING_DIALECT_ID = "anthropic-thinking";
export const MIN_ANTHROPIC_THINKING_BUDGET_TOKENS = 1024;
export const MAX_ANTHROPIC_THINKING_SIGNATURE_BYTES = 16 * 1024;
export const MAX_ANTHROPIC_REDACTED_THINKING_BYTES = 48 * 1024;

export interface AnthropicThinkingBlock {
  readonly type: "thinking";
  readonly thinking: string;
  readonly signature: string;
}

export interface AnthropicRedactedThinkingBlock {
  readonly type: "redacted_thinking";
  readonly data: string;
}

export interface AnthropicThinkingMetadataTarget {
  readonly adapter: string;
  readonly model: string;
  readonly connection: string;
}

interface ParsedThinkingOption {
  readonly type: AnthropicThinkingType;
  readonly budgetTokens?: number;
  readonly display?: AnthropicThinkingDisplay;
}

const THINKING_OPTION_KEYS: ReadonlySet<string> = new Set([
  "type",
  "budgetTokens",
  "display",
]);

function isThinkingType(value: unknown): value is AnthropicThinkingType {
  return (
    typeof value === "string" &&
    (ANTHROPIC_THINKING_TYPES as readonly string[]).includes(value)
  );
}

function isThinkingDisplay(value: unknown): value is AnthropicThinkingDisplay {
  return (
    typeof value === "string" &&
    (ANTHROPIC_THINKING_DISPLAY_VALUES as readonly string[]).includes(value)
  );
}

function isValidBudgetTokens(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= MIN_ANTHROPIC_THINKING_BUDGET_TOKENS
  );
}

/**
 * Validates the shape of `providerOptions.anthropic.thinking`. Paths are
 * relative to the adapter's providerOptions entry (core prefixes
 * `providerOptions.<adapter>.`). Shape rules:
 *
 * - only `type` (required), `budgetTokens`, and `display` are allowed;
 * - `type` is one of adaptive/enabled/disabled/between_tools;
 * - `budgetTokens`, when present, is an integer >= 1024 and is only valid for
 *   `type: "enabled"`;
 * - `display`, when present, is summarized/omitted and is rejected for
 *   `type: "disabled"`.
 */
export function validateAnthropicThinkingOptions(
  raw: unknown,
): readonly ProviderOptionsValidationIssue[] {
  const issues: ProviderOptionsValidationIssue[] = [];
  if (!isJsonRecord(raw)) {
    issues.push({
      path: "thinking",
      message: "anthropic thinking must be a JSON object.",
    });
    return issues;
  }
  for (const key of Object.keys(raw)) {
    if (!THINKING_OPTION_KEYS.has(key)) {
      issues.push({
        path: `thinking.${key}`,
        message: `Unknown anthropic thinking option "${key}".`,
      });
    }
  }
  const type = raw.type;
  if (!isThinkingType(type)) {
    issues.push({
      path: "thinking.type",
      message: `thinking.type is required and must be one of: ${ANTHROPIC_THINKING_TYPES.join(", ")}.`,
    });
  }
  if (raw.budgetTokens !== undefined) {
    if (!isValidBudgetTokens(raw.budgetTokens)) {
      issues.push({
        path: "thinking.budgetTokens",
        message: `thinking.budgetTokens must be an integer of at least ${MIN_ANTHROPIC_THINKING_BUDGET_TOKENS}.`,
      });
    } else if (isThinkingType(type) && type !== "enabled") {
      issues.push({
        path: "thinking.budgetTokens",
        message:
          'thinking.budgetTokens is only valid when thinking.type is "enabled".',
      });
    }
  }
  if (raw.display !== undefined) {
    if (!isThinkingDisplay(raw.display)) {
      issues.push({
        path: "thinking.display",
        message: `thinking.display must be one of: ${ANTHROPIC_THINKING_DISPLAY_VALUES.join(", ")}.`,
      });
    } else if (type === "disabled") {
      issues.push({
        path: "thinking.display",
        message:
          'thinking.display is not valid when thinking.type is "disabled".',
      });
    }
  }
  return issues;
}

/**
 * Parses a thinking provider option only when its shape is fully valid, so
 * semantic/conflict checks never duplicate shape diagnostics.
 */
function parseValidThinkingOption(
  raw: unknown,
): ParsedThinkingOption | undefined {
  if (!isJsonRecord(raw)) {
    return undefined;
  }
  for (const key of Object.keys(raw)) {
    if (!THINKING_OPTION_KEYS.has(key)) {
      return undefined;
    }
  }
  const type = raw.type;
  if (!isThinkingType(type)) {
    return undefined;
  }
  let budgetTokens: number | undefined;
  if (raw.budgetTokens !== undefined) {
    if (!isValidBudgetTokens(raw.budgetTokens) || type !== "enabled") {
      return undefined;
    }
    budgetTokens = raw.budgetTokens;
  }
  let display: AnthropicThinkingDisplay | undefined;
  if (raw.display !== undefined) {
    if (!isThinkingDisplay(raw.display) || type === "disabled") {
      return undefined;
    }
    display = raw.display;
  }
  return {
    type,
    ...(budgetTokens !== undefined ? { budgetTokens } : {}),
    ...(display !== undefined ? { display } : {}),
  };
}

function readProviderThinking(
  request: ProviderRequest,
  adapterName: string,
): unknown {
  const providerEntry = request.providerOptions?.[adapterName];
  return isJsonRecord(providerEntry) ? providerEntry.thinking : undefined;
}

/**
 * Validates thinking budgets and core/provider option conflicts. Rules:
 *
 * - core `generation.reasoning.budgetTokens` maps to enabled thinking and must
 *   be an integer >= 1024 and strictly less than `maxOutputTokens`;
 * - `providerOptions.<adapter>.thinking.budgetTokens` must also be strictly
 *   less than `maxOutputTokens`;
 * - `type: "enabled"` requires a budget from either source; if both are
 *   present they must be equal (provider option otherwise conflicts with core);
 * - `budgetTokens` is rejected on non-enabled provider thinking types (shape
 *   validation); additionally core `budgetTokens` conflicts with provider
 *   `adaptive`/`disabled`/`between_tools`;
 * - core `effort` maps independently to `output_config.effort`, except that
 *   provider `type: "disabled"` conflicts with a core effort request.
 */
export function validateAnthropicThinking(
  request: ProviderRequest,
  adapterName: string,
): readonly ProviderValidationIssue[] {
  const issues: ProviderValidationIssue[] = [];
  const coreBudget = request.generation?.reasoning?.budgetTokens;
  const coreEffort = request.generation?.reasoning?.effort;
  const maxOutputTokens = request.maxOutputTokens;

  if (coreBudget !== undefined) {
    if (!isValidBudgetTokens(coreBudget)) {
      issues.push({
        path: "generation.reasoning.budgetTokens",
        message: `generation.reasoning.budgetTokens must be an integer of at least ${MIN_ANTHROPIC_THINKING_BUDGET_TOKENS}.`,
        code: "invalid_request",
      });
    } else if (maxOutputTokens !== undefined && coreBudget >= maxOutputTokens) {
      issues.push({
        path: "generation.reasoning.budgetTokens",
        message: `generation.reasoning.budgetTokens (${coreBudget}) must be less than maxOutputTokens (${maxOutputTokens}).`,
        code: "invalid_request",
      });
    }
  }

  const rawThinking = readProviderThinking(request, adapterName);
  if (rawThinking === undefined) {
    return issues;
  }
  const providerThinking = parseValidThinkingOption(rawThinking);
  if (providerThinking === undefined) {
    // Shape diagnostics are reported by the providerOptions validator.
    return issues;
  }

  const providerBudget = providerThinking.budgetTokens;
  const budgetPath = `providerOptions.${adapterName}.thinking.budgetTokens`;
  if (
    providerBudget !== undefined &&
    maxOutputTokens !== undefined &&
    providerBudget >= maxOutputTokens
  ) {
    issues.push({
      path: budgetPath,
      message: `thinking.budgetTokens (${providerBudget}) must be less than maxOutputTokens (${maxOutputTokens}).`,
      code: "invalid_request",
    });
  }

  if (providerThinking.type === "enabled") {
    if (
      providerBudget !== undefined &&
      coreBudget !== undefined &&
      providerBudget !== coreBudget
    ) {
      issues.push({
        path: budgetPath,
        message: `thinking.budgetTokens (${providerBudget}) conflicts with generation.reasoning.budgetTokens (${coreBudget}).`,
        code: "invalid_request",
      });
    } else if (providerBudget === undefined && coreBudget === undefined) {
      issues.push({
        path: budgetPath,
        message: `thinking.type "enabled" requires budgetTokens in ${budgetPath} or generation.reasoning.budgetTokens.`,
        code: "invalid_request",
      });
    }
  } else {
    if (coreBudget !== undefined) {
      issues.push({
        path: "generation.reasoning.budgetTokens",
        message: `generation.reasoning.budgetTokens conflicts with providerOptions.${adapterName}.thinking.type "${providerThinking.type}".`,
        code: "invalid_request",
      });
    }
    if (providerThinking.type === "disabled" && coreEffort !== undefined) {
      issues.push({
        path: "generation.reasoning.effort",
        message: `generation.reasoning.effort conflicts with providerOptions.${adapterName}.thinking.type "disabled".`,
        code: "invalid_request",
      });
    }
  }
  return issues;
}

/**
 * Builds the deterministic `thinking` wire object. Invalid or conflicting
 * combinations fail closed (undefined) so direct body builders never emit an
 * invalid configuration; preflight reports the path-named diagnostics.
 */
export function toAnthropicThinking(
  request: ProviderRequest,
  adapterName: string,
): Record<string, unknown> | undefined {
  const coreBudget = request.generation?.reasoning?.budgetTokens;
  const coreEffort = request.generation?.reasoning?.effort;
  const maxOutputTokens = request.maxOutputTokens;
  const rawThinking = readProviderThinking(request, adapterName);
  if (rawThinking === undefined) {
    if (
      coreBudget !== undefined &&
      isValidBudgetTokens(coreBudget) &&
      maxOutputTokens !== undefined &&
      coreBudget < maxOutputTokens
    ) {
      return { type: "enabled", budget_tokens: coreBudget };
    }
    return undefined;
  }
  const providerThinking = parseValidThinkingOption(rawThinking);
  if (providerThinking === undefined) {
    return undefined;
  }

  if (providerThinking.type === "enabled") {
    const providerBudget = providerThinking.budgetTokens;
    if (
      providerBudget !== undefined &&
      coreBudget !== undefined &&
      providerBudget !== coreBudget
    ) {
      return undefined;
    }
    const budget = providerBudget ?? coreBudget;
    if (
      budget === undefined ||
      !isValidBudgetTokens(budget) ||
      maxOutputTokens === undefined ||
      budget >= maxOutputTokens
    ) {
      return undefined;
    }
    return {
      type: "enabled",
      budget_tokens: budget,
      ...(providerThinking.display !== undefined
        ? { display: providerThinking.display }
        : {}),
    };
  }
  if (coreBudget !== undefined) {
    return undefined;
  }
  if (providerThinking.type === "disabled" && coreEffort !== undefined) {
    return undefined;
  }
  return {
    type: providerThinking.type,
    ...(providerThinking.display !== undefined
      ? { display: providerThinking.display }
      : {}),
  };
}

/** Creates metadata bound to one adapter/model/connection for a thinking block. */
export function createAnthropicThinkingMetadata(
  target: AnthropicThinkingMetadataTarget,
  signature?: string,
): ProviderMetadata {
  return [
    {
      adapter: target.adapter,
      model: target.model,
      connection: target.connection,
      data: {
        kind: "thinking",
        ...(signature !== undefined && signature.trim() !== ""
          ? { signature }
          : {}),
        dialect: ANTHROPIC_THINKING_DIALECT_ID,
      },
    },
  ];
}

/** Creates metadata bound to one adapter/model/connection for a redacted block. */
export function createAnthropicRedactedThinkingMetadata(
  target: AnthropicThinkingMetadataTarget,
  data: string,
): ProviderMetadata {
  return [
    {
      adapter: target.adapter,
      model: target.model,
      connection: target.connection,
      data: {
        kind: "redacted_thinking",
        data,
        dialect: ANTHROPIC_THINKING_DIALECT_ID,
      },
    },
  ];
}

/**
 * Returns matching data records for the exact adapter/model/connection and
 * anthropic thinking dialect. Foreign, legacy, or malformed entries are
 * ignored.
 */
export function selectAnthropicThinkingMetadata(
  metadata: ProviderMetadata | undefined,
  target: AnthropicThinkingMetadataTarget,
): JsonRecord[] {
  if (
    !Array.isArray(metadata) ||
    target.adapter === "" ||
    target.model === "" ||
    target.connection === ""
  ) {
    return [];
  }
  const matching: JsonRecord[] = [];
  for (const entry of metadata) {
    if (!isJsonRecord(entry)) {
      continue;
    }
    if (
      entry.adapter !== target.adapter ||
      entry.model !== target.model ||
      entry.connection !== target.connection
    ) {
      continue;
    }
    const data = entry.data;
    if (!isJsonRecord(data) || data.dialect !== ANTHROPIC_THINKING_DIALECT_ID) {
      continue;
    }
    matching.push(data);
  }
  return matching;
}

/**
 * Selects a replayable Anthropic reasoning block for the exact adapter/model
 * target. Thinking blocks require both non-empty reasoning text and an
 * in-bounds non-empty signature; redacted blocks require in-bounds encrypted
 * data. Malformed or unbound metadata is dropped rather than replayed.
 */
export function selectAnthropicReasoningBlock(
  metadata: ProviderMetadata | undefined,
  target: AnthropicThinkingMetadataTarget,
  text: string | undefined,
): AnthropicThinkingBlock | AnthropicRedactedThinkingBlock | undefined {
  for (const record of selectAnthropicThinkingMetadata(metadata, target)) {
    if (record.kind === "thinking") {
      const signature = record.signature;
      if (
        typeof signature !== "string" ||
        signature.trim() === "" ||
        Buffer.byteLength(signature, "utf8") >
          MAX_ANTHROPIC_THINKING_SIGNATURE_BYTES
      ) {
        continue;
      }
      if (typeof text !== "string" || text === "") {
        continue;
      }
      return { type: "thinking", thinking: text, signature };
    }
    if (record.kind === "redacted_thinking") {
      const data = record.data;
      if (
        typeof data !== "string" ||
        data.trim() === "" ||
        Buffer.byteLength(data, "utf8") > MAX_ANTHROPIC_REDACTED_THINKING_BYTES
      ) {
        continue;
      }
      return { type: "redacted_thinking", data };
    }
  }
  return undefined;
}
