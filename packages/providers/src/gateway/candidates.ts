import {
  missingCapabilities,
  type ProviderAttemptTraceFilterReason,
  type ProviderErrorCategory,
  type ProviderRequest,
  type RequestInputModality,
} from "@mini-agent/core";
import type { ResolvedProviderProfile } from "../config/resolve.js";
import type { ProviderExecutionRuntime } from "../execution/runtime.js";

/** Filter reasons match the provider attempt-trace contract. */
export type GatewayCandidateFilterReason = ProviderAttemptTraceFilterReason;

/** One candidate excluded before a gateway request was attempted. */
export interface GatewayFilteredCandidate {
  readonly profile: string;
  readonly reason: GatewayCandidateFilterReason;
  readonly missingCapabilities?: readonly string[];
}

/** Deterministic candidate-filter inputs derived once per logical call. */
export interface GatewayCandidateFilterOptions {
  readonly roleRequiredCapabilities: readonly string[];
  readonly requestRequiredCapabilities: readonly string[];
  readonly requestRequiredModalities: readonly RequestInputModality[];
  /** Undefined when the request could not be analyzed (defer to adapters). */
  readonly inputTokens: number | undefined;
  /** Incoming request maxOutputTokens, before candidate profile defaults. */
  readonly requestMaxOutputTokens?: number;
  readonly runtime: ProviderExecutionRuntime;
  /**
   * Extension seam for a run-scoped budget ledger. It runs after context fit
   * and before health; returning false excludes the candidate as `budget`.
   */
  readonly checkBudget?: (
    candidate: ResolvedProviderProfile,
    outputReserve: number,
  ) => boolean;
}

export type GatewayCandidateEvaluation =
  | { readonly eligible: true; readonly candidate: ResolvedProviderProfile }
  | {
      readonly eligible: false;
      readonly candidate: ResolvedProviderProfile;
      readonly filtered: GatewayFilteredCandidate;
    };

/** Output token reserve used for context-window fit and budget projection. */
export function gatewayOutputReserve(
  request: Pick<ProviderRequest, "maxOutputTokens">,
  candidate: ResolvedProviderProfile,
): number {
  return request.maxOutputTokens ?? candidate.profile.maxOutputTokens ?? 0;
}

/**
 * Evaluates one candidate against deterministic pre-call filters. First
 * failing filter wins in fixed order: capability, modality, context window,
 * budget, then breaker health.
 */
export function evaluateGatewayCandidate(
  candidate: ResolvedProviderProfile,
  options: GatewayCandidateFilterOptions,
): GatewayCandidateEvaluation {
  const capabilities = candidate.capabilities;

  const missingRole = missingCapabilities(
    capabilities,
    options.roleRequiredCapabilities,
  );
  const missingRequest = missingCapabilities(
    capabilities,
    options.requestRequiredCapabilities,
  );
  if (missingRole.length > 0 || missingRequest.length > 0) {
    return {
      eligible: false,
      candidate,
      filtered: {
        profile: candidate.profileName,
        reason: "capability",
        missingCapabilities: [...new Set([...missingRole, ...missingRequest])],
      },
    };
  }

  const missingModalities = options.requestRequiredModalities
    .filter((modality) => !capabilities.inputModalities[modality])
    .map((modality) => `inputModalities.${modality}`);
  if (missingModalities.length > 0) {
    return {
      eligible: false,
      candidate,
      filtered: {
        profile: candidate.profileName,
        reason: "modality",
        missingCapabilities: missingModalities,
      },
    };
  }

  const reserve = gatewayOutputReserve(
    { maxOutputTokens: options.requestMaxOutputTokens },
    candidate,
  );
  if (options.inputTokens !== undefined) {
    const fits =
      options.inputTokens <= candidate.contextWindow &&
      reserve <= candidate.contextWindow - options.inputTokens;
    if (!fits) {
      return {
        eligible: false,
        candidate,
        filtered: {
          profile: candidate.profileName,
          reason: "context_window",
        },
      };
    }
  }

  if (
    options.checkBudget !== undefined &&
    !options.checkBudget(candidate, reserve)
  ) {
    return {
      eligible: false,
      candidate,
      filtered: {
        profile: candidate.profileName,
        reason: "budget",
      },
    };
  }

  if (options.runtime.circuitState(candidate.connectionName) === "open") {
    return {
      eligible: false,
      candidate,
      filtered: {
        profile: candidate.profileName,
        reason: "health",
      },
    };
  }

  return { eligible: true, candidate };
}

/** Evaluates every configured candidate, preserving configuration order. */
export function evaluateGatewayCandidates(
  candidates: readonly ResolvedProviderProfile[],
  options: GatewayCandidateFilterOptions,
): {
  readonly eligible: readonly ResolvedProviderProfile[];
  readonly filtered: readonly GatewayFilteredCandidate[];
} {
  const eligible: ResolvedProviderProfile[] = [];
  const filtered: GatewayFilteredCandidate[] = [];
  for (const candidate of candidates) {
    const evaluation = evaluateGatewayCandidate(candidate, options);
    if (evaluation.eligible) {
      eligible.push(evaluation.candidate);
    } else {
      filtered.push(evaluation.filtered);
    }
  }
  return { eligible, filtered };
}

/**
 * Places a pinned eligible candidate first and keeps every other candidate in
 * configuration order. An excluded pin leaves configuration order unchanged.
 */
export function orderEligibleCandidates<
  T extends { readonly profileName: string },
>(eligible: readonly T[], pinnedProfile: string | undefined): T[] {
  if (pinnedProfile === undefined) {
    return [...eligible];
  }
  const pinnedIndex = eligible.findIndex(
    (candidate) => candidate.profileName === pinnedProfile,
  );
  if (pinnedIndex <= 0) {
    return [...eligible];
  }
  const ordered = [...eligible];
  const [pinned] = ordered.splice(pinnedIndex, 1);
  if (pinned !== undefined) {
    ordered.unshift(pinned);
  }
  return ordered;
}

/**
 * Maps pre-call filter exclusions to the zero-eligible aggregate category:
 * unsupported_capability > context_length > quota > overloaded.
 */
export function gatewayFilteredCategory(
  filtered: readonly GatewayFilteredCandidate[],
): ProviderErrorCategory {
  let unsupported = false;
  let context = false;
  let budget = false;
  let health = false;
  for (const entry of filtered) {
    switch (entry.reason) {
      case "capability":
      case "modality": {
        unsupported = true;
        break;
      }
      case "context_window": {
        context = true;
        break;
      }
      case "budget": {
        budget = true;
        break;
      }
      case "health": {
        health = true;
        break;
      }
    }
  }
  if (unsupported) {
    return "unsupported_capability";
  }
  if (context) {
    return "context_length";
  }
  if (budget) {
    return "quota";
  }
  if (health) {
    return "overloaded";
  }
  return "protocol";
}
