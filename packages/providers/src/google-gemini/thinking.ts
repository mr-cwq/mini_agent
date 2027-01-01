import {
  MAX_MESSAGE_PROVIDER_METADATA_BYTES,
  MAX_PROVIDER_METADATA_ENTRY_BYTES,
  type ProviderMetadata,
  type ProviderMetadataEntry,
  type ProviderOptionsValidationIssue,
  type ProviderRequest,
  type ProviderValidationIssue,
  providerMetadataByteLength,
  providerMetadataEntryByteLength,
} from "@mini-agent/core";
import { hasControlCharacters } from "../adapters/security.js";
import { GOOGLE_GEMINI_ADAPTER_ID } from "./constants.js";
import { isJsonRecord, type JsonRecord } from "./json.js";

export const GOOGLE_GEMINI_THINKING_BUDGET_DYNAMIC = -1;
export const GOOGLE_GEMINI_THINKING_BUDGET_DISABLED = 0;
export const MAX_GOOGLE_GEMINI_THINKING_BUDGET = 32_768;

/** Dialect marker stored inside thought-signature metadata. */
export const GOOGLE_GEMINI_THOUGHT_DIALECT_ID = "google-gemini-thought";
export const GOOGLE_GEMINI_THOUGHT_SIGNATURE_DIALECT_ID =
  GOOGLE_GEMINI_THOUGHT_DIALECT_ID;
export const GOOGLE_GEMINI_THOUGHT_SIGNATURE_KIND = "thought_signature";

const THOUGHT_SIGNATURE_SKIP_SENTINEL = "skip_thought_signature_validator";

export type GoogleGeminiThoughtSignaturePartKind =
  "text" | "thought" | "functionCall";

export interface GoogleGeminiThinkingConfigOption {
  readonly includeThoughts?: boolean;
  readonly thinkingBudget?: number;
}

export interface GoogleGeminiThinkingConfig {
  readonly includeThoughts?: boolean;
  readonly thinkingBudget?: number;
}

const THINKING_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "includeThoughts",
  "thinkingBudget",
]);

export function isValidGoogleGeminiThinkingBudget(
  value: unknown,
): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    (value === GOOGLE_GEMINI_THINKING_BUDGET_DYNAMIC ||
      (value >= GOOGLE_GEMINI_THINKING_BUDGET_DISABLED &&
        value <= MAX_GOOGLE_GEMINI_THINKING_BUDGET))
  );
}

/**
 * Validates strict `providerOptions["google-gemini"].thinkingConfig` shape.
 * Paths are relative to the adapter entry; only includeThoughts and a bounded
 * thinkingBudget (including the -1 dynamic and 0 disabled sentinels) are
 * allowed.
 */
export function validateGoogleGeminiThinkingConfigOption(
  raw: unknown,
): readonly ProviderOptionsValidationIssue[] {
  const issues: ProviderOptionsValidationIssue[] = [];
  if (!isJsonRecord(raw)) {
    issues.push({
      path: "thinkingConfig",
      message: "thinkingConfig must be a JSON object.",
    });
    return issues;
  }
  for (const key of Object.keys(raw)) {
    if (!THINKING_CONFIG_KEYS.has(key)) {
      issues.push({
        path: `thinkingConfig.${key}`,
        message: `Unknown thinkingConfig option "${key}".`,
      });
    }
  }
  if (
    raw.includeThoughts !== undefined &&
    typeof raw.includeThoughts !== "boolean"
  ) {
    issues.push({
      path: "thinkingConfig.includeThoughts",
      message: "thinkingConfig.includeThoughts must be a boolean.",
    });
  }
  if (
    raw.thinkingBudget !== undefined &&
    !isValidGoogleGeminiThinkingBudget(raw.thinkingBudget)
  ) {
    issues.push({
      path: "thinkingConfig.thinkingBudget",
      message: `thinkingConfig.thinkingBudget must be -1 (dynamic), 0 (disabled), or an integer from 1 to ${MAX_GOOGLE_GEMINI_THINKING_BUDGET}.`,
    });
  }
  return issues;
}

/**
 * Parses only a fully valid thinkingConfig option so semantic checks never
 * duplicate shape diagnostics and mappers fail closed.
 */
export function parseGoogleGeminiThinkingConfigOption(
  raw: unknown,
): GoogleGeminiThinkingConfigOption | undefined {
  if (!isJsonRecord(raw)) {
    return undefined;
  }
  for (const key of Object.keys(raw)) {
    if (!THINKING_CONFIG_KEYS.has(key)) {
      return undefined;
    }
  }
  if (
    raw.includeThoughts !== undefined &&
    typeof raw.includeThoughts !== "boolean"
  ) {
    return undefined;
  }
  if (
    raw.thinkingBudget !== undefined &&
    !isValidGoogleGeminiThinkingBudget(raw.thinkingBudget)
  ) {
    return undefined;
  }
  return {
    ...(raw.includeThoughts !== undefined
      ? { includeThoughts: raw.includeThoughts }
      : {}),
    ...(raw.thinkingBudget !== undefined
      ? { thinkingBudget: raw.thinkingBudget }
      : {}),
  };
}

function readProviderThinkingConfig(
  request: ProviderRequest,
  adapterName: string,
): unknown {
  const rawEntry = request.providerOptions?.[adapterName];
  return isJsonRecord(rawEntry) ? rawEntry.thinkingConfig : undefined;
}

/**
 * Validates Gemini thinking request controls. Core budgetTokens maps to
 * thinkingBudget; provider thinkingConfig must agree with a core budget when
 * both set it. Core effort has no Gemini mapping and requires an explicit
 * provider thinkingConfig.
 */
export function validateGoogleGeminiThinking(
  request: ProviderRequest,
  adapterName = GOOGLE_GEMINI_ADAPTER_ID,
): readonly ProviderValidationIssue[] {
  const issues: ProviderValidationIssue[] = [];
  const coreBudget = request.generation?.reasoning?.budgetTokens;
  const coreEffort = request.generation?.reasoning?.effort;
  const rawThinkingConfig = readProviderThinkingConfig(request, adapterName);
  const providerConfig =
    parseGoogleGeminiThinkingConfigOption(rawThinkingConfig);

  let coreBudgetValid = false;
  if (coreBudget !== undefined) {
    if (
      typeof coreBudget !== "number" ||
      !Number.isSafeInteger(coreBudget) ||
      coreBudget <= 0 ||
      coreBudget > MAX_GOOGLE_GEMINI_THINKING_BUDGET
    ) {
      issues.push({
        path: "generation.reasoning.budgetTokens",
        message: `generation.reasoning.budgetTokens must be an integer from 1 to ${MAX_GOOGLE_GEMINI_THINKING_BUDGET}.`,
        code: "invalid_request",
      });
    } else {
      coreBudgetValid = true;
    }
  }

  const hasExplicitThinkingConfig =
    providerConfig !== undefined &&
    (providerConfig.includeThoughts !== undefined ||
      providerConfig.thinkingBudget !== undefined);
  if (!hasExplicitThinkingConfig && coreEffort !== undefined) {
    issues.push({
      path: "generation.reasoning.effort",
      message: `Google Gemini has no effort mapping; set providerOptions.${adapterName}.thinkingConfig explicitly to control thinking.`,
      code: "unsupported_capability",
    });
  }

  if (providerConfig === undefined) {
    return issues;
  }
  const providerBudget = providerConfig.thinkingBudget;
  if (
    providerBudget !== undefined &&
    coreBudgetValid &&
    coreBudget !== undefined &&
    providerBudget !== coreBudget
  ) {
    issues.push({
      path: `providerOptions.${adapterName}.thinkingConfig.thinkingBudget`,
      message: `thinkingConfig.thinkingBudget (${providerBudget}) conflicts with generation.reasoning.budgetTokens (${coreBudget}).`,
      code: "invalid_request",
    });
  }
  return issues;
}

/**
 * Builds `generationConfig.thinkingConfig` from core and adapter-owned thinking
 * controls. Conflicting or malformed inputs fail closed (undefined).
 */
export function mapGoogleGeminiThinkingConfig(
  request: ProviderRequest,
  adapterName = GOOGLE_GEMINI_ADAPTER_ID,
): GoogleGeminiThinkingConfig | undefined {
  const coreBudget = request.generation?.reasoning?.budgetTokens;
  const rawThinkingConfig = readProviderThinkingConfig(request, adapterName);
  const providerConfig =
    parseGoogleGeminiThinkingConfigOption(rawThinkingConfig);
  if (rawThinkingConfig !== undefined && providerConfig === undefined) {
    return undefined;
  }

  let coreBudgetValid = false;
  if (
    coreBudget !== undefined &&
    Number.isSafeInteger(coreBudget) &&
    coreBudget > 0 &&
    coreBudget <= MAX_GOOGLE_GEMINI_THINKING_BUDGET
  ) {
    coreBudgetValid = true;
  }
  if (coreBudget !== undefined && !coreBudgetValid) {
    return undefined;
  }
  const providerBudget = providerConfig?.thinkingBudget;
  if (
    providerBudget !== undefined &&
    coreBudgetValid &&
    coreBudget !== undefined &&
    providerBudget !== coreBudget
  ) {
    return undefined;
  }
  const thinkingBudget =
    providerBudget ?? (coreBudgetValid ? coreBudget : undefined);
  const includeThoughts = providerConfig?.includeThoughts;
  if (thinkingBudget === undefined && includeThoughts === undefined) {
    return undefined;
  }
  return {
    ...(includeThoughts !== undefined ? { includeThoughts } : {}),
    ...(thinkingBudget !== undefined ? { thinkingBudget } : {}),
  };
}

export interface GoogleGeminiThoughtSignatureMetadataTarget {
  readonly adapter: string;
  readonly model: string;
  readonly connection: string;
  readonly apiVersion: string;
}

export interface GoogleGeminiThoughtSignatureMetadataRecord {
  readonly partIndex: number;
  readonly partKind: GoogleGeminiThoughtSignaturePartKind;
  readonly signature: string;
}

export function isValidGoogleGeminiThoughtSignature(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.trim() !== "" &&
    !hasControlCharacters(value) &&
    value !== THOUGHT_SIGNATURE_SKIP_SENTINEL
  );
}

function isThoughtSignaturePartKind(
  value: unknown,
): value is GoogleGeminiThoughtSignaturePartKind {
  return value === "text" || value === "thought" || value === "functionCall";
}

/**
 * Synthesizes a message-level provider metadata entry carrying an opaque
 * thoughtSignature bound to one exact adapter/model/apiVersion target and one
 * normalized assistant part index.
 */
export function createGoogleGeminiThoughtSignatureMetadataEntry(
  target: GoogleGeminiThoughtSignatureMetadataTarget,
  record: GoogleGeminiThoughtSignatureMetadataRecord,
): ProviderMetadataEntry {
  return {
    adapter: target.adapter,
    model: target.model,
    connection: target.connection,
    data: {
      kind: GOOGLE_GEMINI_THOUGHT_SIGNATURE_KIND,
      dialect: GOOGLE_GEMINI_THOUGHT_DIALECT_ID,
      apiVersion: target.apiVersion,
      partIndex: record.partIndex,
      partKind: record.partKind,
      signature: record.signature,
    },
  };
}

export interface SelectedGoogleGeminiThoughtSignature {
  readonly partKind: GoogleGeminiThoughtSignaturePartKind;
  readonly signature: string;
}

function validThoughtSignatureTarget(
  target: GoogleGeminiThoughtSignatureMetadataTarget | undefined,
): target is GoogleGeminiThoughtSignatureMetadataTarget {
  return (
    target !== undefined &&
    typeof target.adapter === "string" &&
    target.adapter !== "" &&
    typeof target.model === "string" &&
    target.model !== "" &&
    typeof target.connection === "string" &&
    target.connection !== "" &&
    typeof target.apiVersion === "string" &&
    target.apiVersion !== ""
  );
}

/**
 * Selects replayable thought signatures keyed by normalized assistant part
 * index for the exact adapter/model/apiVersion target. Foreign, mismatched,
 * malformed, oversized, or duplicate/conflicting entries are dropped so text
 * and tool content remain.
 */
export function selectGoogleGeminiThoughtSignatures(
  metadata: ProviderMetadata | undefined,
  target: GoogleGeminiThoughtSignatureMetadataTarget | undefined,
): ReadonlyMap<number, SelectedGoogleGeminiThoughtSignature> {
  const selected = new Map<number, SelectedGoogleGeminiThoughtSignature>();
  if (!Array.isArray(metadata) || !validThoughtSignatureTarget(target)) {
    return selected;
  }
  if (
    providerMetadataByteLength(metadata as readonly ProviderMetadataEntry[]) >
    MAX_MESSAGE_PROVIDER_METADATA_BYTES
  ) {
    return selected;
  }
  const conflicted = new Set<number>();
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
    if (
      providerMetadataEntryByteLength(entry as ProviderMetadataEntry) >
      MAX_PROVIDER_METADATA_ENTRY_BYTES
    ) {
      continue;
    }
    const data = entry.data;
    if (!isJsonRecord(data)) {
      continue;
    }
    if (
      data.kind !== GOOGLE_GEMINI_THOUGHT_SIGNATURE_KIND ||
      data.dialect !== GOOGLE_GEMINI_THOUGHT_DIALECT_ID ||
      data.apiVersion !== target.apiVersion
    ) {
      continue;
    }
    const partIndex = data.partIndex;
    if (
      typeof partIndex !== "number" ||
      !Number.isSafeInteger(partIndex) ||
      partIndex < 0
    ) {
      continue;
    }
    if (!isThoughtSignaturePartKind(data.partKind)) {
      continue;
    }
    if (!isValidGoogleGeminiThoughtSignature(data.signature)) {
      continue;
    }
    if (conflicted.has(partIndex) || selected.has(partIndex)) {
      conflicted.add(partIndex);
      selected.delete(partIndex);
      continue;
    }
    selected.set(partIndex, {
      partKind: data.partKind,
      signature: data.signature,
    });
  }
  return selected;
}

/** Convenience selector for one normalized assistant part. */
export function selectGoogleGeminiThoughtSignature(
  metadata: ProviderMetadata | undefined,
  target: GoogleGeminiThoughtSignatureMetadataTarget | undefined,
  partIndex: number,
  partKind: GoogleGeminiThoughtSignaturePartKind,
): string | undefined {
  const selected = selectGoogleGeminiThoughtSignatures(metadata, target);
  const entry = selected.get(partIndex);
  return entry !== undefined && entry.partKind === partKind
    ? entry.signature
    : undefined;
}

/** Reads one part's raw thoughtSignature field with protocol validation. */
export function parseGoogleGeminiThoughtSignature(
  rawPart: JsonRecord,
  fail: (message: string) => Error,
): string | undefined {
  if (
    !Object.hasOwn(rawPart, "thoughtSignature") ||
    rawPart.thoughtSignature === undefined
  ) {
    return undefined;
  }
  const signature = rawPart.thoughtSignature;
  if (!isValidGoogleGeminiThoughtSignature(signature)) {
    throw fail(
      "Google Gemini stream contained a malformed thoughtSignature field.",
    );
  }
  return signature;
}
