import {
  type CapabilityDescriptor,
  ConfigError,
  createEmptyCapabilityDescriptor,
} from "@mini-agent/core";
import { OPENAI_COMPATIBLE_CAPABILITIES } from "./capabilities.js";

export const OPENAI_COMPATIBLE_VARIANTS = ["openai", "azure"] as const;
export type OpenAICompatibleVariant =
  (typeof OPENAI_COMPATIBLE_VARIANTS)[number];

export const OPENAI_COMPATIBLE_DEFAULT_VARIANT: OpenAICompatibleVariant =
  "openai";

export const OPENAI_COMPATIBLE_DIALECT_ID_PATTERN = /^[a-z][a-z0-9-]*$/;
export const OPENAI_COMPATIBLE_DEFAULT_DIALECT = "standard";

export type OpenAICompatibleMaxTokensField =
  "max_completion_tokens" | "max_tokens";

export function isOpenAICompatibleVariant(
  value: unknown,
): value is OpenAICompatibleVariant {
  return (
    typeof value === "string" &&
    (OPENAI_COMPATIBLE_VARIANTS as readonly string[]).includes(value)
  );
}

export function isValidOpenAICompatibleDialectId(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    value.length <= 64 &&
    OPENAI_COMPATIBLE_DIALECT_ID_PATTERN.test(value)
  );
}

/** Code-level dialect preset hook; later dialects extend this registry. */
export interface OpenAICompatibleDialectDefinition {
  readonly id: string;
  /** Effective capabilities for one variant+dialect combination. */
  createCapabilities(variant: OpenAICompatibleVariant): CapabilityDescriptor;
  /** Default Chat Completions `stream_options.include_usage` request value. */
  readonly defaultStreamUsage: boolean;
  /** Default request field used for `ProviderRequest.maxOutputTokens`. */
  readonly defaultMaxTokensField: OpenAICompatibleMaxTokensField;
}

export class OpenAICompatibleDialectRegistry {
  private readonly dialects = new Map<
    string,
    OpenAICompatibleDialectDefinition
  >();

  constructor(builtIns: readonly OpenAICompatibleDialectDefinition[] = []) {
    for (const dialect of builtIns) {
      this.register(dialect);
    }
  }

  register(definition: OpenAICompatibleDialectDefinition): void {
    const id = definition.id;
    if (!isValidOpenAICompatibleDialectId(id)) {
      throw new ConfigError(
        `Invalid OpenAI-compatible dialect id "${String(id)}". Expected a lower-case identifier like "standard".`,
      );
    }
    if (
      typeof definition.createCapabilities !== "function" ||
      typeof definition.defaultStreamUsage !== "boolean" ||
      (definition.defaultMaxTokensField !== "max_completion_tokens" &&
        definition.defaultMaxTokensField !== "max_tokens")
    ) {
      throw new ConfigError(
        `OpenAI-compatible dialect "${id}" is missing required definition members.`,
      );
    }
    if (this.dialects.has(id)) {
      throw new ConfigError(
        `OpenAI-compatible dialect "${id}" is already registered.`,
      );
    }
    this.dialects.set(id, definition);
  }

  get(id: string): OpenAICompatibleDialectDefinition | undefined {
    return this.dialects.get(id);
  }

  require(
    id: string,
    options: { path?: string } = {},
  ): OpenAICompatibleDialectDefinition {
    const dialect = this.dialects.get(id);
    if (dialect !== undefined) {
      return dialect;
    }
    const location = options.path === undefined ? "" : ` at ${options.path}`;
    const known = this.ids();
    throw new ConfigError(
      `Unknown OpenAI-compatible dialect "${id}"${location}. Available dialects: ${
        known.length > 0 ? known.join(", ") : "(none)"
      }.`,
    );
  }

  ids(): readonly string[] {
    return Object.freeze([...this.dialects.keys()].sort());
  }
}

let defaultRegistry: OpenAICompatibleDialectRegistry | undefined;

/** Shared built-in dialect registry, initialized lazily with the standard dialect. */
export function getDefaultOpenAICompatibleDialectRegistry(): OpenAICompatibleDialectRegistry {
  if (defaultRegistry === undefined) {
    defaultRegistry = new OpenAICompatibleDialectRegistry([
      createStandardDialectDefinition(),
    ]);
  }
  return defaultRegistry;
}

export function createOpenAICompatibleDialectRegistry(
  builtIns?: readonly OpenAICompatibleDialectDefinition[],
): OpenAICompatibleDialectRegistry {
  return new OpenAICompatibleDialectRegistry(builtIns);
}

const AZURE_UNIMPLEMENTED_CAPABILITIES: CapabilityDescriptor = Object.freeze(
  createEmptyCapabilityDescriptor(),
);

function createStandardDialectDefinition(): OpenAICompatibleDialectDefinition {
  return {
    id: OPENAI_COMPATIBLE_DEFAULT_DIALECT,
    createCapabilities(variant: OpenAICompatibleVariant): CapabilityDescriptor {
      return variant === "azure"
        ? AZURE_UNIMPLEMENTED_CAPABILITIES
        : OPENAI_COMPATIBLE_CAPABILITIES;
    },
    defaultStreamUsage: true,
    defaultMaxTokensField: "max_completion_tokens",
  };
}
