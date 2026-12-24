import { ConfigError } from "@mini-agent/core";
import { GOOGLE_GEMINI_CAPABILITIES } from "../google-gemini/capabilities.js";
import {
  GOOGLE_GEMINI_ADAPTER_ID,
  GOOGLE_GEMINI_DEFAULT_CREDENTIAL_ENV,
  GOOGLE_GEMINI_RESERVED_HEADERS,
} from "../google-gemini/constants.js";
import {
  type GoogleGeminiFields,
  resolveGoogleGeminiConfig,
  validateGoogleGeminiFields,
} from "../google-gemini/fields.js";
import {
  assertGoogleGeminiAuthStrategy,
  GOOGLE_GEMINI_AUTH_STRATEGIES,
} from "../google-gemini/operation-client.js";
import { GoogleGeminiProvider } from "../google-gemini/provider.js";
import {
  requireValidProviderBaseURL,
  requireValidProviderCredential,
  requireValidProviderHeaders,
} from "./resolution.js";
import { resolveSingleStrategyAuthConfig } from "./security.js";
import type { ProviderAdapterDefinition } from "./types.js";
import { validationOk } from "./validation.js";

export { GOOGLE_GEMINI_ADAPTER_ID, GOOGLE_GEMINI_DEFAULT_CREDENTIAL_ENV };

/** Built-in adapter definition for the Google Gemini Developer API. */
export const googleGeminiAdapterDefinition: ProviderAdapterDefinition<GoogleGeminiFields> =
  {
    id: GOOGLE_GEMINI_ADAPTER_ID,
    defaultCredentialEnv: GOOGLE_GEMINI_DEFAULT_CREDENTIAL_ENV,
    defaultCapabilities: GOOGLE_GEMINI_CAPABILITIES,
    reservedHeaders: GOOGLE_GEMINI_RESERVED_HEADERS,
    validateFields: validateGoogleGeminiFields,
    resolveAuth(auth, context) {
      return resolveSingleStrategyAuthConfig(auth, {
        path: `${context.path}.auth`,
        allowed: GOOGLE_GEMINI_AUTH_STRATEGIES,
        defaultStrategy: "x-goog-api-key",
      });
    },
    validateEndpoint(baseURL) {
      return validationOk(baseURL.normalized);
    },
    createProvider(input) {
      const config = resolveGoogleGeminiConfig(input.fields);
      assertGoogleGeminiAuthStrategy(input.auth.id);
      if (!GOOGLE_GEMINI_AUTH_STRATEGIES.includes(input.auth.id)) {
        throw new ConfigError(
          `Adapter "${GOOGLE_GEMINI_ADAPTER_ID}" supports only ${GOOGLE_GEMINI_AUTH_STRATEGIES.join(" or ")} auth.`,
        );
      }
      return new GoogleGeminiProvider({
        baseURL: requireValidProviderBaseURL(input.baseURL),
        apiKey: requireValidProviderCredential(input.credential),
        apiVersion: config.apiVersion,
        headers: requireValidProviderHeaders(input.headers, [
          ...GOOGLE_GEMINI_RESERVED_HEADERS,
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
