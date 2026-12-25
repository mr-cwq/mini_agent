import {
  addUsage,
  type BudgetConfig,
  ConfigError,
  computeUsageCost,
  MAX_PROVIDER_ATTEMPT_TRACE_COST_GROUPS,
  parseUsageValue,
  type Usage,
  type UsageCost,
  validateUsageCost,
} from "@mini-agent/core";
import type { ResolvedProviderProfile } from "../config/resolve.js";
import type { ProviderPricing } from "../config/schema.js";
import type { ProviderAttemptObservation } from "../execution/runtime.js";
import type { GatewayFilteredCandidate } from "./candidates.js";

/** Why a candidate projection cannot be reserved against the run budget. */
export type GatewayBudgetDenialReason =
  | "missing_pricing"
  | "currency_mismatch"
  | "invalid_projection"
  | "tokens"
  | "cost";

export type GatewayBudgetAffordability =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: GatewayBudgetDenialReason };

/**
 * Pre-call resource projection for one candidate: estimated input tokens
 * (including tools) plus the output reserve, with projected cost when the
 * candidate declares pricing.
 */
export interface GatewayCandidateBudgetProjection {
  readonly tokens: number;
  readonly pricing?: ProviderPricing;
  readonly projectedCost?: UsageCost;
}

/** Active reservation held from before a candidate may run until it settles. */
export interface GatewayBudgetReservation {
  readonly id: number;
  readonly profile: string;
  readonly projectedTokens: number;
  /** Reserved micros in the budget currency; zero when no cost limit is set. */
  readonly projectedCostMicros: number;
  readonly currency?: string;
}

export type GatewayBudgetReserveResult =
  | { readonly ok: true; readonly reservation: GatewayBudgetReservation }
  | { readonly ok: false; readonly reason: GatewayBudgetDenialReason };

/** Reported accounting supplied when settling one candidate reservation. */
export interface GatewayBudgetSettlement {
  /** Sum of reported usage across transport attempts; absent if none reported. */
  readonly usage?: Usage;
  /** Cost of each transport attempt that reported usage and had pricing. */
  readonly costs?: readonly UsageCost[];
}

export interface GatewayBudgetSettlementResult {
  readonly tokens: number;
  readonly costMicros: number;
  readonly costs: readonly UsageCost[];
}

export interface RunBudgetSnapshot {
  readonly budget?: BudgetConfig;
  readonly consumedTokens: number;
  readonly reservedTokens: number;
  readonly consumedCostMicros: number;
  readonly reservedCostMicros: number;
  readonly remainingTokens?: number;
  readonly remainingCostMicros?: number;
  readonly settledCandidates: number;
  /** Per-currency cost groups accumulated from settled attempt costs. */
  readonly costs: readonly UsageCost[];
}

/**
 * Computes the candidate token projection and, when candidate pricing exists,
 * its projected cost. Cache rates are not projected because estimates carry no
 * cache token counts.
 */
export function projectGatewayCandidateBudget(
  candidate: ResolvedProviderProfile,
  inputTokens: number,
  outputReserve: number,
): GatewayCandidateBudgetProjection {
  assertTokenCount(inputTokens, "inputTokens");
  assertTokenCount(outputReserve, "outputReserve");
  const tokens = saturatingTokenSum(inputTokens, outputReserve);
  const pricing = candidate.profile.pricing;
  let projectedCost: UsageCost | undefined;
  if (pricing !== undefined) {
    try {
      projectedCost = computeUsageCost(
        {
          inputTokens,
          outputTokens: outputReserve,
          totalTokens: tokens,
        },
        pricing,
      );
    } catch {
      projectedCost = undefined;
    }
  }
  return {
    tokens,
    ...(pricing !== undefined ? { pricing } : {}),
    ...(projectedCost !== undefined ? { projectedCost } : {}),
  };
}

/**
 * Computes one transport attempt's cost from reported usage and candidate
 * pricing. Returns undefined when usage or pricing is missing, or when the
 * usage cannot be priced; costs are never fabricated.
 */
export function computeAttemptCost(
  usage: Usage | undefined,
  candidate: Pick<ResolvedProviderProfile, "profile">,
): UsageCost | undefined {
  const pricing = candidate.profile.pricing;
  if (usage === undefined || pricing === undefined) {
    return undefined;
  }
  try {
    return computeUsageCost(usage, pricing);
  } catch {
    return undefined;
  }
}

/**
 * Merges per-currency cost groups, preserving first-seen currency order and
 * bounding the group count to the attempt-trace contract. Overflowing merges
 * leave the existing group unchanged so every retained cost stays valid.
 */
export function accumulateGatewayCosts(
  existing: readonly UsageCost[],
  cost: UsageCost | undefined,
  maxGroups: number = MAX_PROVIDER_ATTEMPT_TRACE_COST_GROUPS,
): UsageCost[] {
  if (cost === undefined) {
    return [...existing];
  }
  validateUsageCost(cost);
  const index = existing.findIndex((group) => group.currency === cost.currency);
  if (index === -1) {
    if (existing.length >= maxGroups) {
      return [...existing];
    }
    return [...existing, { ...cost }];
  }
  const existingGroup = existing[index];
  if (existingGroup === undefined) {
    return [...existing];
  }
  const merged = mergeUsageCosts(existingGroup, cost);
  if (merged === undefined) {
    return [...existing];
  }
  const next = [...existing];
  next[index] = merged;
  return next;
}

/** Merges a list of attempt costs into bounded per-currency groups. */
export function mergeGatewayCostGroups(
  costs: readonly (UsageCost | undefined)[],
  maxGroups: number = MAX_PROVIDER_ATTEMPT_TRACE_COST_GROUPS,
): UsageCost[] {
  let groups: UsageCost[] = [];
  for (const cost of costs) {
    groups = accumulateGatewayCosts(groups, cost, maxGroups);
  }
  return groups;
}

/** Effective token total: reported total, or input+output when total is zero. */
function effectiveUsageTotalTokens(usage: Usage): number {
  return usage.totalTokens > 0
    ? usage.totalTokens
    : usage.inputTokens + usage.outputTokens;
}

function normalizeUsageTotal(usage: Usage): Usage {
  const totalTokens = effectiveUsageTotalTokens(usage);
  return totalTokens === usage.totalTokens
    ? { ...usage }
    : { ...usage, totalTokens };
}

/** Sums reported usage across attempts; undefined when none reported usage. */
export function sumAttemptUsage(
  attempts: readonly { readonly usage?: Usage }[],
): Usage | undefined {
  let total: Usage | undefined;
  for (const attempt of attempts) {
    if (attempt.usage === undefined) {
      continue;
    }
    const normalized = normalizeUsageTotal(attempt.usage);
    total = total === undefined ? normalized : addUsage(total, normalized);
  }
  return total;
}

/**
 * Run-scoped provider budget ledger shared by orchestrator, compaction,
 * subagent, and graph-node calls. Reservation and settlement mutate all state
 * synchronously, so concurrent calls can never both reserve against the same
 * remaining allowance. Actual usage may overshoot a limit for the in-flight
 * call; every later reservation then fails closed until budget is available.
 */
export class RunBudgetLedger {
  private readonly budget: BudgetConfig | undefined;
  private readonly active = new Map<number, GatewayBudgetReservation>();
  private nextReservationId = 0;
  private consumedTokensValue = 0;
  private reservedTokensValue = 0;
  private consumedCostMicrosValue = 0;
  private reservedCostMicrosValue = 0;
  private costGroups: UsageCost[] = [];
  private settledCandidates = 0;

  constructor(budget?: BudgetConfig) {
    if (budget !== undefined) {
      assertBudgetConfig(budget);
      this.budget = { ...budget };
    } else {
      this.budget = undefined;
    }
  }

  /** True when at least one budget dimension limits reservation. */
  get hasLimits(): boolean {
    return (
      this.budget?.maxTokens !== undefined ||
      this.budget?.maxCostMicros !== undefined
    );
  }

  get limits(): BudgetConfig | undefined {
    return this.budget;
  }

  get maxTokens(): number | undefined {
    return this.budget?.maxTokens;
  }

  get maxCostMicros(): number | undefined {
    return this.budget?.maxCostMicros;
  }

  get currency(): string | undefined {
    return this.budget?.currency;
  }

  get consumedTokens(): number {
    return this.consumedTokensValue;
  }

  get reservedTokens(): number {
    return this.reservedTokensValue;
  }

  get consumedCostMicros(): number {
    return this.consumedCostMicrosValue;
  }

  get reservedCostMicros(): number {
    return this.reservedCostMicrosValue;
  }

  get remainingTokens(): number | undefined {
    const max = this.maxTokens;
    return max === undefined
      ? undefined
      : max - this.consumedTokensValue - this.reservedTokensValue;
  }

  get remainingCostMicros(): number | undefined {
    const max = this.maxCostMicros;
    return max === undefined
      ? undefined
      : max - this.consumedCostMicrosValue - this.reservedCostMicrosValue;
  }

  get costs(): readonly UsageCost[] {
    return this.costGroups;
  }

  get settledCandidateCount(): number {
    return this.settledCandidates;
  }

  /**
   * Non-reserving eligibility/affordability check used for prepare-time
   * candidate filtering. Execution still reserves atomically before any call.
   */
  evaluate(
    projection: GatewayCandidateBudgetProjection,
  ): GatewayBudgetAffordability {
    assertProjection(projection);
    const pricing = projection.pricing;
    const projectedCost = projection.projectedCost;
    if (pricing !== undefined && projectedCost !== undefined) {
      if (pricing.currency !== projectedCost.currency) {
        return { ok: false, reason: "invalid_projection" };
      }
    }
    if (this.maxCostMicros !== undefined) {
      const budgetCurrency = this.currency;
      if (pricing === undefined) {
        return { ok: false, reason: "missing_pricing" };
      }
      if (budgetCurrency === undefined || pricing.currency !== budgetCurrency) {
        return { ok: false, reason: "currency_mismatch" };
      }
      if (
        projectedCost === undefined ||
        projectedCost.currency !== budgetCurrency
      ) {
        return { ok: false, reason: "invalid_projection" };
      }
    }
    const remainingTokens = this.remainingTokens;
    if (remainingTokens !== undefined && projection.tokens > remainingTokens) {
      return { ok: false, reason: "tokens" };
    }
    const remainingCost = this.remainingCostMicros;
    if (remainingCost !== undefined) {
      const projectedMicros = projectedCost?.totalMicros ?? 0;
      if (projectedMicros > remainingCost) {
        return { ok: false, reason: "cost" };
      }
    }
    return { ok: true };
  }

  /** Boolean form of {@link evaluate} for the candidate-filter seam. */
  canAfford(projection: GatewayCandidateBudgetProjection): boolean {
    return this.evaluate(projection).ok;
  }

  /**
   * Atomically checks and reserves projected tokens/cost for one candidate.
   * The check and mutation happen in one synchronous step with no awaits.
   */
  reserve(
    profile: string,
    projection: GatewayCandidateBudgetProjection,
  ): GatewayBudgetReserveResult {
    const affordability = this.evaluate(projection);
    if (!affordability.ok) {
      return affordability;
    }
    const projectedCostMicros =
      this.maxCostMicros === undefined
        ? 0
        : (projection.projectedCost?.totalMicros ?? 0);
    this.nextReservationId += 1;
    const reservation: GatewayBudgetReservation = {
      id: this.nextReservationId,
      profile,
      projectedTokens: projection.tokens,
      projectedCostMicros,
      ...(this.currency !== undefined ? { currency: this.currency } : {}),
    };
    this.active.set(reservation.id, reservation);
    this.reservedTokensValue += reservation.projectedTokens;
    this.reservedCostMicrosValue += reservation.projectedCostMicros;
    return { ok: true, reservation };
  }

  /**
   * Settles an active reservation to reported usage and attempt costs. Missing
   * usage releases the reservation and charges zero. A second settlement of the
   * same reservation is a no-op returning undefined.
   */
  settle(
    reservation: GatewayBudgetReservation,
    settlement: GatewayBudgetSettlement = {},
  ): GatewayBudgetSettlementResult | undefined {
    const held = this.active.get(reservation.id);
    if (held === undefined) {
      return undefined;
    }
    const usage = settlement.usage;
    const tokens = usage === undefined ? 0 : effectiveUsageTotalTokens(usage);
    assertTokenCount(tokens, "settled usage.totalTokens");
    const costs = settlement.costs ?? [];
    for (const cost of costs) {
      validateUsageCost(cost);
    }
    const costMicros = this.budgetCostMicros(costs);
    const nextConsumedTokens = safeAmountSum(
      this.consumedTokensValue,
      tokens,
      "consumed tokens",
    );
    const nextConsumedCostMicros = safeAmountSum(
      this.consumedCostMicrosValue,
      costMicros,
      "consumed cost micros",
    );
    let groups = this.costGroups;
    for (const cost of costs) {
      groups = accumulateGatewayCosts(groups, cost);
    }

    this.active.delete(held.id);
    this.reservedTokensValue -= held.projectedTokens;
    this.reservedCostMicrosValue -= held.projectedCostMicros;
    this.consumedTokensValue = nextConsumedTokens;
    this.consumedCostMicrosValue = nextConsumedCostMicros;
    this.costGroups = groups;
    this.settledCandidates += 1;
    return { tokens, costMicros, costs: [...costs] };
  }

  snapshot(): RunBudgetSnapshot {
    return {
      ...(this.budget !== undefined ? { budget: { ...this.budget } } : {}),
      consumedTokens: this.consumedTokensValue,
      reservedTokens: this.reservedTokensValue,
      consumedCostMicros: this.consumedCostMicrosValue,
      reservedCostMicros: this.reservedCostMicrosValue,
      ...(this.remainingTokens !== undefined
        ? { remainingTokens: this.remainingTokens }
        : {}),
      ...(this.remainingCostMicros !== undefined
        ? { remainingCostMicros: this.remainingCostMicros }
        : {}),
      settledCandidates: this.settledCandidates,
      costs: this.costGroups,
    };
  }

  /** Sums attempt costs in the budget currency; unconfigured currency is zero. */
  private budgetCostMicros(costs: readonly UsageCost[]): number {
    const currency = this.currency;
    if (currency === undefined) {
      return 0;
    }
    let total = 0;
    for (const cost of costs) {
      if (cost.currency !== currency) {
        continue;
      }
      total = safeAmountSum(total, cost.totalMicros, "settled cost micros");
    }
    return total;
  }
}

export type GatewayCandidateOutcome = "success" | "error" | "aborted";

/**
 * Accounting record for one transport attempt observed during a gateway call.
 * It carries the raw observation plus repaired usage/cost for trace assembly.
 */
export interface GatewayAttemptAccounting {
  readonly profile: string;
  readonly connection: string;
  readonly adapter: string;
  readonly model: string;
  readonly observation: ProviderAttemptObservation;
  /** Parsed reported usage for this attempt, when valid and present. */
  readonly usage?: Usage;
  /** Attempt cost computed only when usage and candidate pricing exist. */
  readonly cost?: UsageCost;
}

/** Accounting record for one attempted candidate (possibly several attempts). */
export interface GatewayCandidateAccounting {
  readonly profile: string;
  readonly outcome: GatewayCandidateOutcome;
  readonly attempts: readonly GatewayAttemptAccounting[];
  /** Sum of reported attempt usage for this candidate, when any. */
  readonly usage?: Usage;
  /** Per-currency attempt cost groups for this candidate. */
  readonly costs: readonly UsageCost[];
}

/**
 * Per-logical-call accounting collected by the gateway for trace assembly:
 * complete pre-attempt filters (including runtime budget exclusions),
 * per-transport-attempt usage/cost, per-candidate settlements, and bounded
 * per-currency top-level cost groups. No cost is fabricated without pricing.
 */
export class GatewayCallAccounting {
  private readonly filteredEntries: GatewayFilteredCandidate[];
  private readonly attemptRecords: GatewayAttemptAccounting[] = [];
  private readonly candidateRecords: GatewayCandidateAccounting[] = [];
  private costGroups: UsageCost[] = [];

  constructor(initialFiltered: readonly GatewayFilteredCandidate[] = []) {
    this.filteredEntries = [...initialFiltered];
  }

  /** Live filtered list: prepare-time filters plus runtime budget skips. */
  get filtered(): readonly GatewayFilteredCandidate[] {
    return this.filteredEntries;
  }

  get attempts(): readonly GatewayAttemptAccounting[] {
    return this.attemptRecords;
  }

  get candidates(): readonly GatewayCandidateAccounting[] {
    return this.candidateRecords;
  }

  /** Per-currency sum of all attempt costs, bounded to the trace contract. */
  get costs(): readonly UsageCost[] {
    return this.costGroups;
  }

  recordFiltered(entry: GatewayFilteredCandidate): void {
    this.filteredEntries.push(entry);
  }

  recordAttempt(
    candidate: ResolvedProviderProfile,
    observation: ProviderAttemptObservation,
  ): GatewayAttemptAccounting {
    const usage =
      observation.usage === undefined
        ? undefined
        : parseUsageValue(observation.usage);
    const cost = computeAttemptCost(usage, candidate);
    const record: GatewayAttemptAccounting = {
      profile: candidate.profileName,
      connection: observation.connection,
      adapter: observation.adapter,
      model: observation.model,
      observation,
      ...(usage !== undefined ? { usage } : {}),
      ...(cost !== undefined ? { cost } : {}),
    };
    this.attemptRecords.push(record);
    if (cost !== undefined) {
      this.costGroups = accumulateGatewayCosts(this.costGroups, cost);
    }
    return record;
  }

  recordCandidate(input: {
    readonly profile: string;
    readonly outcome: GatewayCandidateOutcome;
    readonly attempts: readonly GatewayAttemptAccounting[];
  }): GatewayCandidateAccounting {
    const usage = sumAttemptUsage(input.attempts);
    const costs = mergeGatewayCostGroups(input.attempts.map((a) => a.cost));
    const record: GatewayCandidateAccounting = {
      profile: input.profile,
      outcome: input.outcome,
      attempts: [...input.attempts],
      costs,
      ...(usage !== undefined ? { usage } : {}),
    };
    this.candidateRecords.push(record);
    return record;
  }
}

function assertBudgetConfig(budget: BudgetConfig): void {
  const maxTokens = budget.maxTokens;
  const maxCostMicros = budget.maxCostMicros;
  const currency = budget.currency;
  if (maxTokens === undefined && maxCostMicros === undefined) {
    throw new ConfigError(
      "Budget must set at least one of maxTokens or maxCostMicros.",
    );
  }
  if (maxTokens !== undefined) {
    if (
      typeof maxTokens !== "number" ||
      !Number.isSafeInteger(maxTokens) ||
      maxTokens <= 0
    ) {
      throw new ConfigError(
        "Budget maxTokens must be a positive safe integer.",
      );
    }
  }
  if (maxCostMicros !== undefined) {
    if (
      typeof maxCostMicros !== "number" ||
      !Number.isSafeInteger(maxCostMicros) ||
      maxCostMicros < 0
    ) {
      throw new ConfigError(
        "Budget maxCostMicros must be a non-negative safe integer.",
      );
    }
  }
  if (currency !== undefined) {
    if (
      typeof currency !== "string" ||
      currency.trim() === "" ||
      currency.length > 16
    ) {
      throw new ConfigError(
        "Budget currency must be a non-blank string of at most 16 characters.",
      );
    }
  }
  if (maxCostMicros !== undefined && currency === undefined) {
    throw new ConfigError(
      "Budget currency is required when maxCostMicros is set.",
    );
  }
}

function assertProjection(projection: GatewayCandidateBudgetProjection): void {
  assertTokenCount(projection.tokens, "projected tokens");
  if (projection.projectedCost !== undefined) {
    validateUsageCost(projection.projectedCost);
  }
}

function assertTokenCount(value: number, label: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(
      `${label} must be a non-negative safe integer; received ${String(value)}.`,
    );
  }
}

function saturatingTokenSum(left: number, right: number): number {
  const sum = BigInt(left) + BigInt(right);
  const max = BigInt(Number.MAX_SAFE_INTEGER);
  return Number(sum > max ? max : sum);
}

function safeAmountSum(left: number, right: number, label: string): number {
  const sum = BigInt(left) + BigInt(right);
  if (sum > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${label} exceeds the maximum safe integer value.`);
  }
  return Number(sum);
}

function mergeUsageCosts(
  left: UsageCost,
  right: UsageCost,
): UsageCost | undefined {
  const inputMicros = addMicrosOrUndefined(left.inputMicros, right.inputMicros);
  const outputMicros = addMicrosOrUndefined(
    left.outputMicros,
    right.outputMicros,
  );
  const cacheReadMicros = addMicrosOrUndefined(
    left.cacheReadMicros,
    right.cacheReadMicros,
  );
  const cacheWriteMicros = addMicrosOrUndefined(
    left.cacheWriteMicros,
    right.cacheWriteMicros,
  );
  const totalMicros = addMicrosOrUndefined(left.totalMicros, right.totalMicros);
  if (
    inputMicros === undefined ||
    outputMicros === undefined ||
    cacheReadMicros === undefined ||
    cacheWriteMicros === undefined ||
    totalMicros === undefined
  ) {
    return undefined;
  }
  const merged: UsageCost = {
    currency: left.currency,
    inputMicros,
    outputMicros,
    cacheReadMicros,
    cacheWriteMicros,
    totalMicros,
  };
  try {
    validateUsageCost(merged);
    return merged;
  } catch {
    return undefined;
  }
}

function addMicrosOrUndefined(left: number, right: number): number | undefined {
  const sum = BigInt(left) + BigInt(right);
  if (sum > BigInt(Number.MAX_SAFE_INTEGER)) {
    return undefined;
  }
  return Number(sum);
}
