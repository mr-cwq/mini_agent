import { isPlainRecord } from "./security.js";
import {
  MAX_PROVIDER_DISCOVERED_MODEL_DISPLAY_NAME_LENGTH,
  MAX_PROVIDER_DISCOVERED_MODEL_ID_LENGTH,
  MAX_PROVIDER_DISCOVERED_MODELS,
  type ProviderDiscoveredModelCandidate,
} from "./types.js";

const UNSAFE_IDENTIFIER_CHARACTERS = /[\p{C}\p{Zl}\p{Zp}]/u;

/** Invalid untrusted model discovery data. */
export class ProviderDiscoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderDiscoveryError";
  }
}

function hasUnsafeIdentifierCharacters(value: string): boolean {
  return UNSAFE_IDENTIFIER_CHARACTERS.test(value);
}

function compareModelIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeCandidate(value: unknown): ProviderDiscoveredModelCandidate {
  if (!isPlainRecord(value)) {
    throw new ProviderDiscoveryError(
      "Provider model discovery contained a malformed model entry.",
    );
  }
  const id = value.id;
  if (
    typeof id !== "string" ||
    id.trim() === "" ||
    id.length > MAX_PROVIDER_DISCOVERED_MODEL_ID_LENGTH ||
    hasUnsafeIdentifierCharacters(id)
  ) {
    throw new ProviderDiscoveryError(
      "Provider model discovery contained an invalid model id.",
    );
  }

  const displayName = value.displayName;
  if (
    displayName !== undefined &&
    (typeof displayName !== "string" ||
      displayName.length > MAX_PROVIDER_DISCOVERED_MODEL_DISPLAY_NAME_LENGTH ||
      hasUnsafeIdentifierCharacters(displayName))
  ) {
    throw new ProviderDiscoveryError(
      "Provider model discovery contained an invalid displayName.",
    );
  }

  const contextWindow = value.contextWindow;
  if (
    contextWindow !== undefined &&
    (typeof contextWindow !== "number" ||
      !Number.isSafeInteger(contextWindow) ||
      contextWindow < 1)
  ) {
    throw new ProviderDiscoveryError(
      "Provider model discovery contained an invalid contextWindow.",
    );
  }

  return {
    id,
    ...(displayName !== undefined ? { displayName } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
}

/**
 * Normalizes untrusted model discovery results from adapters: validates the
 * bounded identifier rules, rejects duplicate ids, ignores unknown fields, and
 * returns a deterministic id-sorted list.
 */
export function normalizeProviderDiscoveredModels(
  value: unknown,
): readonly ProviderDiscoveredModelCandidate[] {
  if (!Array.isArray(value)) {
    throw new ProviderDiscoveryError(
      "Provider model discovery result must be an array.",
    );
  }
  if (value.length > MAX_PROVIDER_DISCOVERED_MODELS) {
    throw new ProviderDiscoveryError(
      `Provider model discovery exceeded the maximum of ${MAX_PROVIDER_DISCOVERED_MODELS} entries.`,
    );
  }
  const seen = new Set<string>();
  const models: ProviderDiscoveredModelCandidate[] = [];
  for (const entry of value) {
    const candidate = normalizeCandidate(entry);
    if (seen.has(candidate.id)) {
      throw new ProviderDiscoveryError(
        "Provider model discovery contained duplicate model ids.",
      );
    }
    seen.add(candidate.id);
    models.push(candidate);
  }
  return models.sort((left, right) => compareModelIds(left.id, right.id));
}
