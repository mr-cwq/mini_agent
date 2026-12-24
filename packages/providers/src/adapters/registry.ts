import { ConfigError } from "@mini-agent/core";
import { anthropicAdapterDefinition } from "./anthropic.js";
import { googleGeminiAdapterDefinition } from "./google-gemini.js";
import { openAICompatibleAdapterDefinition } from "./openai-compatible.js";
import { openAIResponsesAdapterDefinition } from "./openai-responses.js";
import type { ProviderAdapterDefinition } from "./types.js";

/** Built-in adapter ids reserved against custom registration. */
export const BUILT_IN_PROVIDER_ADAPTER_IDS = [
  "openai-compatible",
  "anthropic",
  "openai-responses",
  "google-gemini",
] as const;

export type BuiltInProviderAdapterId =
  (typeof BUILT_IN_PROVIDER_ADAPTER_IDS)[number];

const ADAPTER_ID_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/;
const BUILT_IN_ID_SET = new Set<string>(BUILT_IN_PROVIDER_ADAPTER_IDS);

export type ProviderRegistryErrorCode =
  | "invalid_adapter_id"
  | "invalid_adapter_definition"
  | "duplicate_adapter"
  | "reserved_adapter_id"
  | "unknown_adapter";

/** Structured registry failure; always a configuration error. */
export class ProviderRegistryError extends ConfigError {
  readonly code: ProviderRegistryErrorCode;
  readonly adapterId: string;

  constructor(
    code: ProviderRegistryErrorCode,
    adapterId: string,
    message: string,
  ) {
    super(message);
    this.name = "ProviderRegistryError";
    this.code = code;
    this.adapterId = adapterId;
  }
}

type StoredAdapter = ProviderAdapterDefinition<object>;

export interface ProviderAdapterRegistry {
  /**
   * Registers a custom adapter definition. Duplicate ids, built-in ids, and
   * malformed adapter ids throw {@link ProviderRegistryError}.
   */
  register<TFields extends object>(
    adapter: ProviderAdapterDefinition<TFields>,
  ): void;
  /** Returns the registered adapter, when present. */
  get(id: string): StoredAdapter | undefined;
  /** Returns the registered adapter or throws a known-id listing error. */
  require(id: string, options?: { path?: string }): StoredAdapter;
  has(id: string): boolean;
  /** Registered adapter ids in deterministic ascending order. */
  ids(): readonly string[];
  /** Registered adapter definitions in deterministic ascending id order. */
  list(): readonly StoredAdapter[];
}

class ProviderAdapterRegistryImpl implements ProviderAdapterRegistry {
  private readonly adapters = new Map<string, StoredAdapter>();

  constructor(builtIns: readonly StoredAdapter[] = []) {
    for (const adapter of builtIns) {
      this.assertDefinition(adapter);
      if (this.adapters.has(adapter.id)) {
        throw new ProviderRegistryError(
          "duplicate_adapter",
          adapter.id,
          `Provider adapter "${adapter.id}" is registered more than once.`,
        );
      }
      this.adapters.set(adapter.id, adapter);
    }
  }

  register<TFields extends object>(
    adapter: ProviderAdapterDefinition<TFields>,
  ): void {
    const candidate = adapter as unknown as StoredAdapter;
    this.assertDefinition(candidate);
    const id = candidate.id;
    if (BUILT_IN_ID_SET.has(id)) {
      throw new ProviderRegistryError(
        "reserved_adapter_id",
        id,
        `Provider adapter id "${id}" is reserved for a built-in adapter.`,
      );
    }
    if (this.adapters.has(id)) {
      throw new ProviderRegistryError(
        "duplicate_adapter",
        id,
        `Provider adapter "${id}" is already registered.`,
      );
    }
    this.adapters.set(id, candidate);
  }

  get(id: string): StoredAdapter | undefined {
    return this.adapters.get(id);
  }

  require(id: string, options: { path?: string } = {}): StoredAdapter {
    const adapter = this.adapters.get(id);
    if (adapter !== undefined) {
      return adapter;
    }
    const location = options.path === undefined ? "" : ` at ${options.path}`;
    const known = this.ids();
    const listed = known.length > 0 ? known.join(", ") : "(none)";
    throw new ProviderRegistryError(
      "unknown_adapter",
      id,
      `Unknown provider adapter "${id}"${location}. Registered adapters: ${listed}.`,
    );
  }

  has(id: string): boolean {
    return this.adapters.has(id);
  }

  ids(): readonly string[] {
    return Object.freeze([...this.adapters.keys()].sort());
  }

  list(): readonly StoredAdapter[] {
    return Object.freeze(
      [...this.adapters.values()].sort((left, right) =>
        left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
      ),
    );
  }

  private assertDefinition(adapter: StoredAdapter): void {
    const id = adapter.id;
    if (typeof id !== "string" || !ADAPTER_ID_PATTERN.test(id)) {
      throw new ProviderRegistryError(
        "invalid_adapter_id",
        typeof id === "string" ? id : "",
        `Invalid provider adapter id "${String(id)}". Expected a lower-case identifier like "acme.custom-adapter".`,
      );
    }
    if (
      typeof adapter.validateFields !== "function" ||
      typeof adapter.resolveAuth !== "function" ||
      typeof adapter.createProvider !== "function" ||
      typeof adapter.defaultCapabilities !== "object" ||
      adapter.defaultCapabilities === null ||
      Array.isArray(adapter.defaultCapabilities)
    ) {
      throw new ProviderRegistryError(
        "invalid_adapter_definition",
        id,
        `Provider adapter "${id}" is missing required SPI members.`,
      );
    }
  }
}

/** Creates an empty explicit registry; built-in ids remain reserved. */
export function createProviderRegistry(): ProviderAdapterRegistry {
  return new ProviderAdapterRegistryImpl();
}

/** Creates an explicit registry with built-in adapters registered. */
export function createDefaultProviderRegistry(): ProviderAdapterRegistry {
  return new ProviderAdapterRegistryImpl([
    anthropicAdapterDefinition as unknown as StoredAdapter,
    googleGeminiAdapterDefinition as unknown as StoredAdapter,
    openAICompatibleAdapterDefinition as unknown as StoredAdapter,
    openAIResponsesAdapterDefinition as unknown as StoredAdapter,
  ]);
}
