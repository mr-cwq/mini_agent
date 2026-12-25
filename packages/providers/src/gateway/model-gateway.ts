import { randomUUID } from "node:crypto";
import {
  type BudgetConfig,
  type CapabilityDescriptor,
  ConfigError,
  createEmptyCapabilityDescriptor,
  deriveProviderRequestRequirements,
  emptyUsage,
  estimateProviderRequestInputTokens,
  type LLMProvider,
  missingCapabilities,
  normalizeProviderAttemptTrace,
  type ProviderAttemptTrace,
  type ProviderAttemptTraceAttempt,
  type ProviderAttemptTraceFilteredEntry,
  type ProviderAttemptTraceOutcome,
  type ProviderEvent,
  type ProviderRequest,
  preflightProviderRequest,
  type UsageCost,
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
import { callerAbortError } from "../execution/errors.js";
import type { ProviderExecutionRuntime } from "../execution/runtime.js";
import { ProviderFactory } from "../provider-factory.js";
import {
  type GatewayAttemptAccounting,
  GatewayCallAccounting,
  type GatewayCandidateOutcome,
  projectGatewayCandidateBudget,
  RunBudgetLedger,
  sumAttemptUsage,
} from "./budget.js";
import {
  evaluateGatewayCandidate,
  evaluateGatewayCandidates,
  type GatewayFilteredCandidate,
  gatewayOutputReserve,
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
 * attach trace state without changing the role/profile provider surface.
 */
export interface GatewayRunOptions {
  /**
   * Receives one normalized trace per logical model call: success, filtered-
   * only failure, exhausted failure, and local abort. Sink exceptions are
   * isolated and never affect the call outcome.
   */
  readonly onTrace?: (trace: ProviderAttemptTrace) => void;
  readonly [gatewayRunOptionsBrand]?: never;
  /**
   * Optional run-scoped provider budget shared by every role and explicit
   * profile provider in this run. Standalone embed/batch operations bypass it.
   */
  readonly budget?: BudgetConfig;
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
 * Run-scoped gateway state. Pins are per role and die with the run; the run
 * budget ledger lives alongside it on {@link GatewayRun}.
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
 * retained here so run-scoped trace layers can record them without re-running
 * candidate selection.
 */
interface PreparedGatewayCall {
  readonly sourceRequest: ProviderRequest;
  readonly roleName: string | undefined;
  readonly targetLabel: string;
  readonly callId: string;
  readonly startedAt: number;
  readonly candidates: readonly ResolvedProviderProfile[];
  readonly firstRequest: ProviderRequest;
  /**
   * Estimated input tokens used for budget projection. Zero only when the
   * estimator could not analyze the preflighted request.
   */
  readonly inputTokens: number;
  /**
   * Live filter list: prepare-time exclusions plus runtime budget exclusions
   * discovered while reserving candidates. Trace assembly can read this.
   */
  readonly filtered: readonly GatewayFilteredCandidate[];
  /** Per-call attempt, candidate, and cost accounting for trace assembly. */
  readonly accounting: GatewayCallAccounting;
  readonly allowFallback: boolean;
  readonly policy: RoleFallbackPolicy;
  readonly pinState: RolePinState | undefined;
  readonly pinSnapshot: PinSnapshot | undefined;
}

interface GatewayTraceCallIdentity {
  readonly callId: string;
  readonly roleName: string | undefined;
  readonly startedAt: number;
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
  /** Run-scoped provider budget and cost ledger shared by all calls in this run. */
  readonly budgetLedger: RunBudgetLedger;
  private readonly state = new GatewayRunState();
  private readonly roleProviders = new Map<string, RoleGatewayProvider>();
  private readonly profileProviders = new Map<string, GatewayProfileProvider>();

  constructor(gateway: ModelGateway, options: GatewayRunOptions = {}) {
    this.gateway = gateway;
    this.options = options;
    this.budgetLedger = new RunBudgetLedger(options.budget);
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
    const identity = gatewayCallIdentity(this.run, this.roleName);
    preflightProviderRequest(request);
    if (request.signal?.aborted) {
      emitGatewayTrace(this.run, identity, "aborted");
      throw callerAbortError(request.signal);
    }
    const requirements = deriveProviderRequestRequirements(request);
    const estimatedInputTokens = estimateInputTokens(request);
    const budgetInputTokens = estimatedInputTokens ?? 0;
    const checkBudget = createBudgetCheck(
      this.run.budgetLedger,
      budgetInputTokens,
    );
    const evaluation = evaluateGatewayCandidates(this.profiles, {
      roleRequiredCapabilities: this.role.require ?? [],
      requestRequiredCapabilities: requirements.requiredCapabilities,
      requestRequiredModalities: requirements.requiredModalities,
      inputTokens: estimatedInputTokens,
      ...(request.maxOutputTokens !== undefined
        ? { requestMaxOutputTokens: request.maxOutputTokens }
        : {}),
      runtime: this.run.gateway.factory.executionRuntime,
      ...(checkBudget !== undefined ? { checkBudget } : {}),
    });
    if (evaluation.eligible.length === 0) {
      throwNoEligibleCandidates(
        this.run,
        identity,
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
      throwNoEligibleCandidates(
        this.run,
        identity,
        `role "${this.roleName}"`,
        evaluation.filtered,
      );
    }
    const accounting = new GatewayCallAccounting(evaluation.filtered);
    return {
      sourceRequest: request,
      roleName: this.roleName,
      targetLabel: `role "${this.roleName}"`,
      callId: identity.callId,
      startedAt: identity.startedAt,
      candidates: ordered,
      firstRequest: buildGatewayCandidateRequest(request, first),
      inputTokens: budgetInputTokens,
      filtered: accounting.filtered,
      accounting,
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
    const identity = gatewayCallIdentity(this.run, undefined);
    preflightProviderRequest(request);
    if (request.signal?.aborted) {
      emitGatewayTrace(this.run, identity, "aborted");
      throw callerAbortError(request.signal);
    }
    const requirements = deriveProviderRequestRequirements(request);
    const estimatedInputTokens = estimateInputTokens(request);
    const budgetInputTokens = estimatedInputTokens ?? 0;
    const checkBudget = createBudgetCheck(
      this.run.budgetLedger,
      budgetInputTokens,
    );
    const evaluation = evaluateGatewayCandidate(this.profile, {
      roleRequiredCapabilities: [],
      requestRequiredCapabilities: requirements.requiredCapabilities,
      requestRequiredModalities: requirements.requiredModalities,
      inputTokens: estimatedInputTokens,
      ...(request.maxOutputTokens !== undefined
        ? { requestMaxOutputTokens: request.maxOutputTokens }
        : {}),
      runtime: this.run.gateway.factory.executionRuntime,
      ...(checkBudget !== undefined ? { checkBudget } : {}),
    });
    if (!evaluation.eligible) {
      throwNoEligibleCandidates(
        this.run,
        identity,
        `profile "${this.profileName}"`,
        [evaluation.filtered],
      );
    }
    const accounting = new GatewayCallAccounting();
    return {
      sourceRequest: request,
      roleName: undefined,
      targetLabel: `profile "${this.profileName}"`,
      callId: identity.callId,
      startedAt: identity.startedAt,
      candidates: [this.profile],
      firstRequest: buildGatewayCandidateRequest(request, this.profile),
      inputTokens: budgetInputTokens,
      filtered: accounting.filtered,
      accounting,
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
  const identity: GatewayTraceCallIdentity = {
    callId: plan.callId,
    roleName: plan.roleName,
    startedAt: plan.startedAt,
  };
  const failures: GatewayAttemptFailure[] = [];
  const ledger = run.budgetLedger;
  const accounting = plan.accounting;
  const fallbackAttemptIndexes = new Set<number>();
  let allowFallback = plan.allowFallback;

  if (signal?.aborted) {
    emitGatewayCallTrace(
      run,
      identity,
      "aborted",
      accounting,
      fallbackAttemptIndexes,
    );
    throw callerAbortError(signal);
  }

  for (let index = 0; index < plan.candidates.length; index += 1) {
    const candidate = plan.candidates[index];
    if (candidate === undefined) {
      continue;
    }
    if (signal?.aborted) {
      emitGatewayCallTrace(
        run,
        identity,
        "aborted",
        accounting,
        fallbackAttemptIndexes,
      );
      throw callerAbortError(signal);
    }

    // Reserve atomically before any credential resolution or provider I/O. A
    // concurrent call that loses the race treats the candidate as filtered.
    const projection = projectGatewayCandidateBudget(
      candidate,
      plan.inputTokens,
      gatewayOutputReserve(plan.sourceRequest, candidate),
    );
    const reserveResult = ledger.reserve(candidate.profileName, projection);
    if (!reserveResult.ok) {
      accounting.recordFiltered({
        profile: candidate.profileName,
        reason: "budget",
      });
      if (
        plan.policy === "before-pin" &&
        plan.pinSnapshot?.profile === candidate.profileName
      ) {
        // The pinned candidate is pre-call filtered, so before-pin fallback
        // applies to the remaining candidates just as it would have at prepare.
        allowFallback = true;
      }
      continue;
    }
    const reservation = reserveResult.reservation;

    const request =
      index === 0
        ? plan.firstRequest
        : buildGatewayCandidateRequest(plan.sourceRequest, candidate);
    const pending: ProviderEvent[] = [];
    const candidateAttempts: GatewayAttemptAccounting[] = [];
    let semanticSeen = false;
    let settled = false;
    const settle = (outcome: GatewayCandidateOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      const usage = sumAttemptUsage(candidateAttempts);
      const costs = candidateAttempts.flatMap((attempt) =>
        attempt.cost === undefined ? [] : [attempt.cost],
      );
      ledger.settle(reservation, {
        ...(usage !== undefined ? { usage } : {}),
        ...(costs.length > 0 ? { costs } : {}),
      });
      accounting.recordCandidate({
        profile: candidate.profileName,
        outcome,
        attempts: candidateAttempts,
      });
    };

    try {
      const provider = await run.gateway.factory.createProvider(
        candidate.profileName,
      );
      const events = provider.streamObserved(request, {
        onAttempt(observation) {
          candidateAttempts.push(
            accounting.recordAttempt(candidate, observation),
          );
        },
      });
      for await (const event of events) {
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
      // Settle before publishing completion or advancing to another candidate.
      settle("success");
      applyPin(plan, candidate);
      for (const buffered of pending.splice(0)) {
        yield buffered;
      }
      emitGatewayCallTrace(
        run,
        identity,
        "success",
        accounting,
        fallbackAttemptIndexes,
      );
      return;
    } catch (error) {
      const aborted = signal?.aborted === true || isAbortError(error);
      settle(aborted ? "aborted" : "error");
      if (signal?.aborted) {
        emitGatewayCallTrace(
          run,
          identity,
          "aborted",
          accounting,
          fallbackAttemptIndexes,
        );
        throw callerAbortError(signal);
      }
      if (isAbortError(error)) {
        emitGatewayCallTrace(
          run,
          identity,
          "aborted",
          accounting,
          fallbackAttemptIndexes,
        );
        throw error;
      }
      if (semanticSeen) {
        emitGatewayCallTrace(
          run,
          identity,
          "error",
          accounting,
          fallbackAttemptIndexes,
        );
        throw error;
      }
      const classification = classifyGatewayCandidateError(error);
      failures.push({ candidate, classification });
      if (
        !classification.fallbackEligible ||
        !allowFallback ||
        index === plan.candidates.length - 1
      ) {
        const exhausted = createExhaustedCandidatesError(
          plan.targetLabel,
          failures,
        );
        emitGatewayCallTrace(
          run,
          identity,
          "error",
          accounting,
          fallbackAttemptIndexes,
        );
        throw exhausted;
      }
      const lastAttemptIndex = accounting.attempts.length - 1;
      if (lastAttemptIndex >= 0) {
        fallbackAttemptIndexes.add(lastAttemptIndex);
      }
    } finally {
      settle("aborted");
    }
  }

  const error =
    failures.length > 0
      ? createExhaustedCandidatesError(plan.targetLabel, failures)
      : createNoEligibleCandidatesError(plan.targetLabel, accounting.filtered);
  emitGatewayCallTrace(
    run,
    identity,
    "error",
    accounting,
    fallbackAttemptIndexes,
  );
  throw error;
}

function gatewayCallIdentity(
  run: GatewayRun,
  roleName: string | undefined,
): GatewayTraceCallIdentity {
  return {
    callId: `call_${randomUUID()}`,
    roleName,
    startedAt: run.gateway.factory.executionRuntime.ports.now(),
  };
}

function throwNoEligibleCandidates(
  run: GatewayRun,
  identity: GatewayTraceCallIdentity,
  targetLabel: string,
  filtered: readonly GatewayFilteredCandidate[],
): never {
  const error = createNoEligibleCandidatesError(targetLabel, filtered);
  emitGatewayTrace(run, identity, "error", {
    attempts: [],
    filtered: filtered.map(traceFilteredEntry),
    costs: [],
  });
  throw error;
}

interface GatewayTraceSnapshot {
  readonly attempts: readonly ProviderAttemptTraceAttempt[];
  readonly filtered: readonly ProviderAttemptTraceFilteredEntry[];
  readonly costs: readonly UsageCost[];
}

const EMPTY_GATEWAY_TRACE_SNAPSHOT: GatewayTraceSnapshot = {
  attempts: [],
  filtered: [],
  costs: [],
};

function emitGatewayCallTrace(
  run: GatewayRun,
  identity: GatewayTraceCallIdentity,
  outcome: ProviderAttemptTraceOutcome,
  accounting: GatewayCallAccounting,
  fallbackAttemptIndexes: ReadonlySet<number>,
): void {
  emitGatewayTrace(run, identity, outcome, {
    attempts: accounting.attempts.map((record, index) =>
      traceAttemptFromAccounting(record, fallbackAttemptIndexes.has(index)),
    ),
    filtered: accounting.filtered.map(traceFilteredEntry),
    costs: accounting.costs,
  });
}

function emitGatewayTrace(
  run: GatewayRun,
  identity: GatewayTraceCallIdentity,
  outcome: ProviderAttemptTraceOutcome,
  snapshot: GatewayTraceSnapshot = EMPTY_GATEWAY_TRACE_SNAPSHOT,
): void {
  const onTrace = run.options.onTrace;
  if (onTrace === undefined) {
    return;
  }
  try {
    const durationMs = Math.max(
      0,
      run.gateway.factory.executionRuntime.ports.now() - identity.startedAt,
    );
    const input = {
      callId: identity.callId,
      ...(identity.roleName !== undefined ? { role: identity.roleName } : {}),
      operation: "stream" as const,
      outcome,
      durationMs,
      usage: sumAttemptUsage(snapshot.attempts) ?? emptyUsage(),
      costs: snapshot.costs.map((cost) => ({ ...cost })),
      attempts: snapshot.attempts.map((attempt) => ({ ...attempt })),
      filtered: snapshot.filtered.map(traceFilteredEntry),
      attemptCount: snapshot.attempts.length,
      ...(snapshot.filtered.length > 0
        ? { filteredCount: snapshot.filtered.length }
        : {}),
    };
    const trace = normalizeProviderAttemptTrace(input);
    const result = onTrace(trace) as unknown;
    if (
      result !== undefined &&
      typeof (result as { then?: unknown }).then === "function"
    ) {
      void Promise.resolve(result).catch(() => undefined);
    }
  } catch {
    // Trace delivery is diagnostic only and must never affect the call.
  }
}

function traceAttemptFromAccounting(
  record: GatewayAttemptAccounting,
  fallback: boolean,
): ProviderAttemptTraceAttempt {
  const observation = record.observation;
  const attempt: ProviderAttemptTraceAttempt = {
    profile: record.profile,
    connection: record.connection,
    adapter: record.adapter,
    model: record.model,
    attempt: observation.attempt,
    outcome: observation.outcome,
    decision: fallback ? "fallback" : observation.decision,
    latencyMs: observation.latencyMs,
  };
  if (observation.category !== undefined) {
    attempt.category = observation.category;
  }
  if (observation.status !== undefined) {
    attempt.status = observation.status;
  }
  if (observation.retryable !== undefined) {
    attempt.retryable = observation.retryable;
  }
  if (observation.waitMs !== undefined) {
    attempt.waitMs = observation.waitMs;
  }
  if (observation.requestId !== undefined) {
    attempt.requestId = observation.requestId;
  }
  if (record.usage !== undefined) {
    attempt.usage = { ...record.usage };
  }
  if (record.cost !== undefined) {
    attempt.cost = { ...record.cost };
  }
  return attempt;
}

function traceFilteredEntry(
  entry: GatewayFilteredCandidate,
): ProviderAttemptTraceFilteredEntry {
  return {
    profile: entry.profile,
    reason: entry.reason,
    ...(entry.missingCapabilities !== undefined
      ? { missingCapabilities: [...entry.missingCapabilities] }
      : {}),
  };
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

function createBudgetCheck(
  ledger: RunBudgetLedger,
  inputTokens: number,
):
  | ((candidate: ResolvedProviderProfile, outputReserve: number) => boolean)
  | undefined {
  if (!ledger.hasLimits) {
    return undefined;
  }
  return (candidate, outputReserve) =>
    ledger.canAfford(
      projectGatewayCandidateBudget(candidate, inputTokens, outputReserve),
    );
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

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { readonly name?: unknown }).name === "AbortError"
  );
}
