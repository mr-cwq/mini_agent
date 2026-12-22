import { ConfigError } from "@mini-agent/core";
import { ANTHROPIC_CAPABILITIES } from "../anthropic/capabilities.js";
import {
  ANTHROPIC_ADAPTER_ID,
  ANTHROPIC_DEFAULT_CREDENTIAL_ENV,
  ANTHROPIC_RESERVED_HEADERS,
} from "../anthropic/constants.js";
import {
  type AnthropicFields,
  resolveAnthropicConfig,
  validateAnthropicFields,
} from "../anthropic/fields.js";
import { AnthropicProvider } from "../anthropic/provider.js";
import {
  requireValidProviderBaseURL,
  requireValidProviderCredential,
  requireValidProviderHeaders,
} from "./resolution.js";
import { resolveSingleStrategyAuthConfig } from "./security.js";
import type {
  ProviderAdapterDefinition,
  ProviderAuthStrategyId,
} from "./types.js";
import { validationOk } from "./validation.js";

export {
  ANTHROPIC_DEFAULT_API_VERSION,
  MAX_ANTHROPIC_API_VERSION_LENGTH,
} from "../anthropic/constants.js";
export { ANTHROPIC_ADAPTER_ID, ANTHROPIC_DEFAULT_CREDENTIAL_ENV };

const ANTHROPIC_AUTH_STRATEGIES: readonly ProviderAuthStrategyId[] = [
  "x-api-key",
  "bearer",
];

/** Built-in adapter definition for the Anthropic Messages protocol. */
export const anthropicAdapterDefinition: ProviderAdapterDefinition<AnthropicFields> =
  {
    id: ANTHROPIC_ADAPTER_ID,
    defaultCredentialEnv: ANTHROPIC_DEFAULT_CREDENTIAL_ENV,
    defaultCapabilities: ANTHROPIC_CAPABILITIES,
    reservedHeaders: ANTHROPIC_RESERVED_HEADERS,
    validateFields: validateAnthropicFields,
    resolveAuth(auth, context) {
      return resolveSingleStrategyAuthConfig(auth, {
        path: `${context.path}.auth`,
        allowed: ANTHROPIC_AUTH_STRATEGIES,
        defaultStrategy: "x-api-key",
      });
    },
    validateEndpoint(baseURL) {
      return validationOk(baseURL.normalized);
    },
    createProvider(input) {
      const config = resolveAnthropicConfig(input.fields);
      if (!ANTHROPIC_AUTH_STRATEGIES.includes(input.auth.id)) {
        throw new ConfigError(
          `Adapter "${ANTHROPIC_ADAPTER_ID}" supports only ${ANTHROPIC_AUTH_STRATEGIES.join(" or ")} auth.`,
        );
      }
      return new AnthropicProvider({
        baseURL: requireValidProviderBaseURL(input.baseURL),
        apiKey: requireValidProviderCredential(input.credential),
        headers: requireValidProviderHeaders(input.headers, [
          ...ANTHROPIC_RESERVED_HEADERS,
          ...input.auth.reservedHeaders,
        ]),
        connection: input.connectionName,
        apiVersion: config.apiVersion,
        auth: input.auth,
        ...(input.fetchImpl !== undefined
          ? { fetchImpl: input.fetchImpl }
          : {}),
      });
    },
  };
