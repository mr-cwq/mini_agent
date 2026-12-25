import {
  type CapabilityDescriptor,
  ConfigError,
  createEmptyCapabilityDescriptor,
  deriveProviderRequestRequirements,
  estimateProviderRequestInputTokens,
  type LLMProvider,
  missingCapabilities,
  type ProviderEvent,
  type ProviderRequest,
  preflightProviderRequest,
} from "@mini-agent/core";
import type { ProviderAdapterRegistry } from "../adapters/index.js";
import type { ResolvedProviderProfile } from "../config/resolve.js";
import {
  type ModelRole,
  type ProviderConfig,
  type RoleFallbackPolicy,
  resolveRoleFallbackPolicy,
} from "../config/schema.js";
import type { ProviderCredentialResolver } from "../credentials/types.js";
import type { ProviderExecutionRuntime } from "../execution/runtime.js";
import { ProviderFactory } from "../provider-factory.js";
import {
  evaluateGatewayCandidate,
  evaluateGatewayCandidates,
  type GatewayFilteredCandidate,
  orderEligibleCandidates,
} from "./candidates.js";
import {
  classifyGatewayCandidateError,
  createExhaustedCandidatesError,
  createNoEligibleCandidatesError,
  type GatewayAttemptFailure,
} from "./errors.js";
import { buildGatewayCandidateRequest } from "./request.js";

declare const gatewayRunOptionsBrand: unique symbol;

/**
 * Options for one gateway run. The object is additive: later Stage 8 layers
 * attach a trace sink and a budget ledger through the run state without
 * changing the role/profile provider surface.
 */
export interface GatewayRunOptions {
  readonly [gatewayRunOptionsBrand]?: never;
}

/** Public role-scoped provider returned by a {@link GatewayRun}. */
export interface GatewayRoleProvider extends LLMProvider {
  readonly roleName: string;
  /** Candidate profile names in configured order. */
  readonly candidates: readonly string[];
}

/** Public explicit-profile provider returned by a {@link GatewayRun}. */
export interface GatewayProfileProvider extends LLMProvider {
  readonly profileName: string;
}

export interface ModelGatewayOptions {
  /**
   * Existing factory whose config, registry, credentials, execution runtime,
   * and resolved profiles are reused. Takes precedence over other fields.
   */
  readonly factory?: ProviderFactory;
  /** Provider configuration used when `factory` is omitted. */
  readonly config?: ProviderConfig;
  readonly registry?: ProviderAdapterRegistry;
  readonly executionRuntime?: ProviderExecutionRuntime;
  readonly credentialResolver?: ProviderCredentialResolver;
  readonly env?: Record<string, string | undefined>;
  readonly fetchImpl?: typeof fetch;
}

interface RolePinState {
  pinnedProfile?: string;
  version: number;
}

interface PinSnapshot {
  readonly profile: string | undefined;
  readonly version: number;
}

/**
 * Run-scoped gateway state. Pins are per role and die with the run. Later
 * Stage 8 layers attach run-scoped trace and budget ledger state here.
 */
class GatewayRunState {
  private readonly pins = new Map<string, RolePinState>();

  rolePin(roleName: string): RolePinState {
    let pin = this.pins.get(roleName);
    if (pin === undefined) {
      pin = { version: 0 };
      this.pins.set(roleName, pin);
    }
    return pin;
  }
}

/**
 * One logical gateway call plan. `filtered`, `policy`, and `roleName` are
 * retained here so later run-scoped trace and budget layers can record them
 * without re-running candidate selection.
 */
interface PreparedGatewayCall {
  readonly sourceRequest: ProviderRequest;
  readonly roleName: string | undefined;
  readonly targetLabel: string;
  readonly candidates: readonly ResolvedProviderProfile[];
  readonly firstRequest: ProviderRequest;
  readonly filtered: readonly GatewayFilteredCandidate[];
  readonly allowFallback: boolean;
  readonly policy: RoleFallbackPolicy;
  readonly pinState: RolePinState | undefined;
  readonly pinSnapshot: PinSnapshot | undefined;
}

/**
 * Public entry point for run-scoped model routing. Reuses one
 * {@link ProviderFactory} (config resolution, credentials, registry, and the
 * shared resilient execution pipeline); adapters stay single-attempt.
 */
export class ModelGateway {
  readonly factory: ProviderFactory;

  constructor(input: ProviderFactory | ModelGatewayOptions) {
    if (input instanceof ProviderFactory) {
      this.factory = input;
      return;
    }
    if (input.factory !== undefined) {
      this.factory = input.factory;
      return;
    }
    if (input.config === undefined) {
      throw new ConfigError(
        "ModelGateway requires a ProviderFactory or a provider config.",
      );
    }
    this.factory = new ProviderFactory({
      config: input.config,
      ...(input.registry !== undefined ? { registry: input.registry } : {}),
      ...(input.executionRuntime !== undefined
        ? { executionRuntime: input.executionRuntime }
        : {}),
      ...(input.credentialResolver !== undefined
        ? { credentialResolver: input.credentialResolver }
        : {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
      ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    });
  }

  /** Creates a fresh run scope with independent per-role pins. */
  createRun(options: GatewayRunOptions = {}): GatewayRun {
    return new GatewayRun(this, options);
  }
}

/**
 * One run's gateway scope. Role providers share per-role pin state across
 * sequential and concurrent calls; explicit-profile providers never fall back
 * and never read or write pins.
 */
export class GatewayRun {
  readonly gateway: ModelGateway;
  readonly options: GatewayRunOptions;
  private readonly state = new GatewayRunState();
  private readonly roleProviders = new Map<string, RoleGatewayProvider>();
  private readonly profileProviders = new Map<string, GatewayProfileProvider>();

  constructor(gateway: ModelGateway, options: GatewayRunOptions = {}) {
    this.gateway = gateway;
    this.options = options;
  }

  /** Returns the run-scoped role-bound provider (alias of providerForRole). */
  role(roleName: string): GatewayRoleProvider {
    return this.providerForRole(roleName);
  }

  /** Returns the run-scoped explicit-profile provider (alias of providerForProfile). */
  profile(profileName: string): GatewayProfileProvider {
    return this.providerForProfile(profileName);
  }

  /** Returns the cached run-scoped provider for one configured role. */
  providerForRole(roleName: string): GatewayRoleProvider {
    const existing = this.roleProviders.get(roleName);
    if (existing !== undefined) {
      return existing;
    }
    const config = this.gateway.factory.config;
    const role = config.roles[roleName];
    if (role === undefined) {
      const configured = Object.keys(config.roles).sort();
      throw new ConfigError(
        `Unknown model role "${roleName}". Configured roles: ${
          configured.length > 0 ? configured.join(", ") : "(none)"
        }.`,
      );
    }
    const profiles = role.candidates.map((candidate) =>
      this.gateway.factory.resolveProfile(candidate),
    );
    const provider = new RoleGatewayProvider(
      this,
      roleName,
      role,
      profiles,
      this.state.rolePin(roleName),
    );
    this.roleProviders.set(roleName, provider);
    return provider;
  }

  /** Returns the cached run-scoped provider for one explicit profile. */
  providerForProfile(profileName: string): GatewayProfileProvider {
    const existing = this.profileProviders.get(profileName);
    if (existing !== undefined) {
      return existing;
    }
    const resolved = this.gateway.factory.resolveProfile(profileName);
    const provider = new ProfileGatewayProvider(this, resolved);
    this.profileProviders.set(profileName, provider);
    return provider;
  }
}

abstract class GatewayProviderBase implements LLMProvider {
  readonly name: string;
  readonly capabilities?: CapabilityDescriptor;
  protected readonly run: GatewayRun;
  private readonly prepared = new WeakMap<
    ProviderRequest,
    PreparedGatewayCall
  >();

  protected constructor(
    run: GatewayRun,
    name: string,
    capabilities: CapabilityDescriptor,
  ) {
    this.run = run;
    this.name = name;
    this.capabilities = capabilities;
  }

  /**
   * Core request-preparation hook: routes and shapes the request for the
   * first planned candidate, then lets `stream` reuse the same plan.
   */
  prepareRequest(request: ProviderRequest): ProviderRequest {
    const plan = this.prepareCall(request);
    this.prepared.set(plan.firstRequest, plan);
    return plan.firstRequest;
  }

  async *stream(request: ProviderRequest): AsyncGenerator<ProviderEvent> {
    const plan = this.prepared.get(request) ?? this.prepareCall(request);
    yield* executeGatewayCall(this.run, plan);
  }

  protected abstract prepareCall(request: ProviderRequest): PreparedGatewayCall;
}

class RoleGatewayProvider
  extends GatewayProviderBase
  implements GatewayRoleProvider
{
  readonly roleName: string;
  readonly candidates: readonly string[];
  private readonly role: ModelRole;
  private readonly profiles: readonly ResolvedProviderProfile[];
  private readonly pinState: RolePinState;

  constructor(
    run: GatewayRun,
    roleName: string,
    role: ModelRole,
    profiles: readonly ResolvedProviderProfile[],
    pinState: RolePinState,
  ) {
    const baseline = roleBaselineProfile(profiles, role.require ?? []);
    super(
      run,
      baseline?.adapter.id ?? "model-gateway",
      baseline?.capabilities ?? createEmptyCapabilityDescriptor(),
    );
    this.roleName = roleName;
    this.candidates = Object.freeze(
      profiles.map((profile) => profile.profileName),
    );
    this.role = role;
    this.profiles = profiles;
    this.pinState = pinState;
  }

  protected prepareCall(request: ProviderRequest): PreparedGatewayCall {
    preflightProviderRequest(request);
    throwIfAborted(request.signal);
    const requirements = deriveProviderRequestRequirements(request);
    const evaluation = evaluateGatewayCandidates(this.profiles, {
      roleRequiredCapabilities: this.role.require ?? [],
      requestRequiredCapabilities: requirements.requiredCapabilities,
      requestRequiredModalities: requirements.requiredModalities,
      inputTokens: estimateInputTokens(request),
      ...(request.maxOutputTokens !== undefined
        ? { requestMaxOutputTokens: request.maxOutputTokens }
        : {}),
      runtime: this.run.gateway.factory.executionRuntime,
    });
    if (evaluation.eligible.length === 0) {
      throw createNoEligibleCandidatesError(
        `role "${this.roleName}"`,
        evaluation.filtered,
      );
    }

    const snapshot: PinSnapshot = {
      profile: this.pinState.pinnedProfile,
      version: this.pinState.version,
    };
    const ordered = orderEligibleCandidates(
      evaluation.eligible,
      snapshot.profile,
    );
    const pinnedEligible =
      snapshot.profile !== undefined &&
      evaluation.eligible.some(
        (candidate) => candidate.profileName === snapshot.profile,
      );
    const policy = resolveRoleFallbackPolicy(this.role);
    const allowFallback =
      policy === "always" || (policy === "before-pin" && !pinnedEligible);
    const first = ordered[0];
    if (first === undefined) {
      throw createNoEligibleCandidatesError(
        `role "${this.roleName}"`,
        evaluation.filtered,
      );
    }
    return {
      sourceRequest: request,
      roleName: this.roleName,
      targetLabel: `role "${this.roleName}"`,
      candidates: ordered,
      firstRequest: buildGatewayCandidateRequest(request, first),
      filtered: evaluation.filtered,
      allowFallback,
      policy,
      pinState: this.pinState,
      pinSnapshot: snapshot,
    };
  }
}

class ProfileGatewayProvider
  extends GatewayProviderBase
  implements GatewayProfileProvider
{
  readonly profileName: string;
  private readonly profile: ResolvedProviderProfile;

  constructor(run: GatewayRun, profile: ResolvedProviderProfile) {
    super(run, profile.adapter.id, profile.capabilities);
    this.profileName = profile.profileName;
    this.profile = profile;
  }

  protected prepareCall(request: ProviderRequest): PreparedGatewayCall {
    preflightProviderRequest(request);
    throwIfAborted(request.signal);
    const requirements = deriveProviderRequestRequirements(request);
    const evaluation = evaluateGatewayCandidate(this.profile, {
      roleRequiredCapabilities: [],
      requestRequiredCapabilities: requirements.requiredCapabilities,
      requestRequiredModalities: requirements.requiredModalities,
      inputTokens: estimateInputTokens(request),
      ...(request.maxOutputTokens !== undefined
        ? { requestMaxOutputTokens: request.maxOutputTokens }
        : {}),
      runtime: this.run.gateway.factory.executionRuntime,
    });
    if (!evaluation.eligible) {
      throw createNoEligibleCandidatesError(`profile "${this.profileName}"`, [
        evaluation.filtered,
      ]);
    }
    return {
      sourceRequest: request,
      roleName: undefined,
      targetLabel: `profile "${this.profileName}"`,
      candidates: [this.profile],
      firstRequest: buildGatewayCandidateRequest(request, this.profile),
      filtered: [],
      allowFallback: false,
      policy: "off",
      pinState: undefined,
      pinSnapshot: undefined,
    };
  }
}

async function* executeGatewayCall(
  run: GatewayRun,
  plan: PreparedGatewayCall,
): AsyncGenerator<ProviderEvent> {
  const signal = plan.sourceRequest.signal;
  throwIfAborted(signal);
  const failures: GatewayAttemptFailure[] = [];

  for (let index = 0; index < plan.candidates.length; index += 1) {
    const candidate = plan.candidates[index];
    if (candidate === undefined) {
      continue;
    }
    throwIfAborted(signal);
    const request =
      index === 0
        ? plan.firstRequest
        : buildGatewayCandidateRequest(plan.sourceRequest, candidate);
    const pending: ProviderEvent[] = [];
    let semanticSeen = false;

    try {
      const provider = await run.gateway.factory.createProvider(
        candidate.profileName,
      );
      for await (const event of provider.stream(request)) {
        if (isSemanticProviderEvent(event)) {
          if (!semanticSeen) {
            semanticSeen = true;
            applyPin(plan, candidate);
          }
          for (const buffered of pending.splice(0)) {
            yield buffered;
          }
          yield event;
        } else if (semanticSeen) {
          yield event;
        } else {
          pending.push(event);
        }
      }
      applyPin(plan, candidate);
      for (const buffered of pending.splice(0)) {
        yield buffered;
      }
      return;
    } catch (error) {
      if (signal?.aborted) {
        throw localAbortError(signal);
      }
      if (isAbortError(error)) {
        throw error;
      }
      if (semanticSeen) {
        throw error;
      }
      const classification = classifyGatewayCandidateError(error);
      failures.push({ candidate, classification });
      if (
        !classification.fallbackEligible ||
        !plan.allowFallback ||
        index === plan.candidates.length - 1
      ) {
        throw createExhaustedCandidatesError(plan.targetLabel, failures);
      }
    }
  }

  throw createExhaustedCandidatesError(plan.targetLabel, failures);
}

function applyPin(
  plan: PreparedGatewayCall,
  candidate: ResolvedProviderProfile,
): void {
  const pinState = plan.pinState;
  const snapshot = plan.pinSnapshot;
  if (pinState === undefined || snapshot === undefined) {
    return;
  }
  if (pinState.version !== snapshot.version) {
    return;
  }
  if (pinState.pinnedProfile === candidate.profileName) {
    return;
  }
  pinState.pinnedProfile = candidate.profileName;
  pinState.version += 1;
}

function roleBaselineProfile(
  profiles: readonly ResolvedProviderProfile[],
  requiredCapabilities: readonly string[],
): ResolvedProviderProfile | undefined {
  for (const profile of profiles) {
    if (
      missingCapabilities(profile.capabilities, requiredCapabilities).length ===
      0
    ) {
      return profile;
    }
  }
  return profiles[0];
}

function estimateInputTokens(request: ProviderRequest): number | undefined {
  try {
    return estimateProviderRequestInputTokens(request);
  } catch {
    return undefined;
  }
}

function isSemanticProviderEvent(event: ProviderEvent): boolean {
  switch (event.type) {
    case "text_delta":
    case "reasoning_delta":
    case "reasoning_end":
    case "citations":
    case "tool_call_delta":
    case "tool_call_end": {
      return true;
    }
    default: {
      return false;
    }
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw localAbortError(signal);
  }
}

function localAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  return new DOMException("The operation was aborted.", "AbortError");
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { readonly name?: unknown }).name === "AbortError"
  );
}
