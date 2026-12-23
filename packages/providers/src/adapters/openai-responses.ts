import { ConfigError } from "@mini-agent/core";
import { OPENAI_RESPONSES_CAPABILITIES } from "../openai-responses/capabilities.js";
import {
  OPENAI_RESPONSES_ADAPTER_ID,
  OPENAI_RESPONSES_DEFAULT_CREDENTIAL_ENV,
  OPENAI_RESPONSES_RESERVED_HEADERS,
} from "../openai-responses/constants.js";
import {
  type OpenAIResponsesFields,
  validateOpenAIResponsesFields,
} from "../openai-responses/fields.js";
import { OpenAIResponsesProvider } from "../openai-responses/provider.js";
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

export { OPENAI_RESPONSES_ADAPTER_ID, OPENAI_RESPONSES_DEFAULT_CREDENTIAL_ENV };

const OPENAI_RESPONSES_AUTH_STRATEGIES: readonly ProviderAuthStrategyId[] = [
  "bearer",
];

/** Built-in adapter definition for the OpenAI Responses protocol. */
export const openAIResponsesAdapterDefinition: ProviderAdapterDefinition<OpenAIResponsesFields> =
  {
    id: OPENAI_RESPONSES_ADAPTER_ID,
    defaultCredentialEnv: OPENAI_RESPONSES_DEFAULT_CREDENTIAL_ENV,
    defaultCapabilities: OPENAI_RESPONSES_CAPABILITIES,
    reservedHeaders: OPENAI_RESPONSES_RESERVED_HEADERS,
    validateFields: validateOpenAIResponsesFields,
    resolveAuth(auth, context) {
      return resolveSingleStrategyAuthConfig(auth, {
        path: `${context.path}.auth`,
        allowed: OPENAI_RESPONSES_AUTH_STRATEGIES,
        defaultStrategy: "bearer",
      });
    },
    validateEndpoint(baseURL) {
      return validationOk(baseURL.normalized);
    },
    createProvider(input) {
      if (!OPENAI_RESPONSES_AUTH_STRATEGIES.includes(input.auth.id)) {
        throw new ConfigError(
          `Adapter "${OPENAI_RESPONSES_ADAPTER_ID}" supports only ${OPENAI_RESPONSES_AUTH_STRATEGIES.join(" or ")} auth.`,
        );
      }
      return new OpenAIResponsesProvider({
        baseURL: requireValidProviderBaseURL(input.baseURL),
        apiKey: requireValidProviderCredential(input.credential),
        headers: requireValidProviderHeaders(input.headers, [
          ...OPENAI_RESPONSES_RESERVED_HEADERS,
          ...input.auth.reservedHeaders,
        ]),
        connection: input.connectionName,
        auth: input.auth,
        ...(input.capabilities !== undefined
          ? { capabilities: input.capabilities }
          : {}),
        ...(input.fetchImpl !== undefined
          ? { fetchImpl: input.fetchImpl }
          : {}),
      });
    },
  };
