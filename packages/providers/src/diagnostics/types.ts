import type { CapabilityDescriptor } from "@mini-agent/core";
import type { ProviderAdapterRegistry } from "../adapters/registry.js";
import type {
  ProviderCapabilityRequirementPath,
  ProviderConfig,
} from "../config/schema.js";
import type {
  ProviderCredentialService,
  ProviderCredentialStatus,
} from "../credentials/types.js";

/** Minimal credential reader used by offline diagnostics. */
export type ProviderCredentialStatusReader = Pick<
  ProviderCredentialService,
  "status"
>;

/** Values resolved or stored during one CLI invocation for output redaction. */
export type ProviderKnownSecrets = () => readonly string[];

export interface ProviderConnectionSummary {
  readonly name: string;
  readonly adapter: string;
  readonly baseURL: string;
  readonly apiKeyEnv: string;
}

export interface ProviderProfileSummary {
  readonly name: string;
  readonly connection: string;
  readonly model: string;
  readonly capabilities: CapabilityDescriptor;
}

export interface ProviderRoleSummary {
  readonly name: string;
  readonly candidates: readonly string[];
  readonly require: readonly ProviderCapabilityRequirementPath[];
}

export interface ProviderListReport {
  readonly connections: readonly ProviderConnectionSummary[];
  readonly profiles: readonly ProviderProfileSummary[];
  readonly roles: readonly ProviderRoleSummary[];
}

export interface ProviderModelEntry {
  readonly name: string;
  readonly connection: string;
  readonly model: string;
}

export type ProviderCheckStatus = "pass" | "fail" | "skip";

export interface ProviderCheckEntry {
  readonly id: string;
  readonly status: ProviderCheckStatus;
  readonly detail: string;
  /** Present on per-capability checks. */
  readonly capability?: ProviderCapabilityRequirementPath;
  /** Source-only credential diagnostic attached to credential checks. */
  readonly credential?: ProviderCredentialStatus;
}

export interface ProviderCheckTargetResult {
  readonly kind: "connection" | "profile";
  readonly name: string;
  readonly status: "pass" | "fail";
  readonly checks: readonly ProviderCheckEntry[];
}

export interface ProviderRoleCheckResult {
  readonly name: string;
  readonly status: "pass" | "fail";
  readonly detail: string;
  /** Profile selected by the shared runtime role resolution, when passing. */
  readonly selected?: string;
}

export interface ProviderCheckReport {
  readonly status: "pass" | "fail";
  readonly targets: readonly ProviderCheckTargetResult[];
  readonly roles: readonly ProviderRoleCheckResult[];
}

export interface ProviderCheckOptions {
  readonly config: ProviderConfig;
  readonly credentials: ProviderCredentialStatusReader;
  readonly registry?: ProviderAdapterRegistry;
  /** Bare name, `profile:<name>`, `connection:<name>`, or omitted for all. */
  readonly target?: string;
  readonly capabilities?: readonly ProviderCapabilityRequirementPath[];
  readonly knownSecrets?: ProviderKnownSecrets;
}
