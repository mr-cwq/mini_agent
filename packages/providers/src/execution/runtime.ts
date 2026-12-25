import type { ProviderErrorCategory, Usage } from "@mini-agent/core";
import {
  ProviderConnectionAdmission,
  type ProviderPermit,
} from "./admission.js";
import {
  type ProviderCircuitGate,
  type ProviderCircuitLease,
  type ProviderCircuitOutcome,
  ProviderConnectionBreaker,
} from "./breaker.js";
import { sanitizeObservationField } from "./observations.js";
import {
  mergeProviderExecutionPolicy,
  type ProviderCircuitBreakerPolicy,
  type ProviderExecutionPolicy,
  type ProviderExecutionPolicyInput,
  type ProviderLimitsPolicy,
  resolveProviderExecutionPolicy,
} from "./policy.js";

export interface ProviderTimerHandle {
  /** Optional clock-owned cancellation; `clearTimer` remains authoritative. */
  cancel?(): void;
}

/** Injectable time, timer, and randomness ports for deterministic execution. */
export interface ProviderExecutionPorts {
  /** Monotonic milliseconds. */
  now(): number;
  setTimer(callback: () => void, delayMs: number): ProviderTimerHandle;
  clearTimer(handle: ProviderTimerHandle): void;
  /** Returns a value in [0, 1) used for retry jitter. */
  random(): number;
}

export const PROVIDER_CIRCUIT_STATES = ["closed", "open", "half-open"] as const;

export type ProviderCircuitState = (typeof PROVIDER_CIRCUIT_STATES)[number];

export type ProviderTimeoutKind = "headers" | "idle" | "total";

export const PROVIDER_ATTEMPT_OPERATIONS = Object.freeze([
  "stream",
  "embed",
  "models",
  "probe",
  "batch_submit",
  "batch_status",
  "batch_list",
  "batch_cancel",
  "batch_file_download",
  "count_tokens",
] as const);

export type ProviderAttemptOperation =
  (typeof PROVIDER_ATTEMPT_OPERATIONS)[number];

/** Bounded, content-free aggregate counts for one streaming attempt. */
export interface ProviderAttemptStreamStats {
  /** Incremental stream chunks: text, reasoning, and tool-call deltas. */
  chunks: number;
  textDeltas: number;
  reasoningDeltas: number;
  toolCalls: number;
  citations: number;
  /** Total provider events yielded by the attempt. */
  events: number;
}

export type ProviderAttemptDecision =
  | "completed"
  | "retry"
  | "fail"
  | "fail_fast"
  | "breaker_open"
  | "queue_full"
  | "aborted";

/** Bounded, sanitized in-memory facts for one transport attempt. */
export interface ProviderAttemptObservation {
  connection: string;
  adapter: string;
  model: string;
  /** 1-based transport attempt number. */
  attempt: number;
  outcome: "success" | "error";
  category?: ProviderErrorCategory;
  status?: number;
  retryable?: boolean;
  decision: ProviderAttemptDecision;
  /** Wait before the next attempt when `decision` is `retry`. */
  waitMs?: number;
  /** Sanitized, bounded upstream request id for this attempt, when reported. */
  requestId?: string;
  latencyMs: number;
  timeoutKind?: ProviderTimeoutKind;
  /** Last usage event observed before the attempt ended, when any. */
  usage?: Usage;
  breakerState?: ProviderCircuitState;
  /** Provider operation kind that produced this attempt, when known. */
  operation?: ProviderAttemptOperation;
  /** Stream event aggregates; present only for streaming attempts. */
  stats?: ProviderAttemptStreamStats;
}

export interface ProviderCircuitChange {
  connection: string;
  from: ProviderCircuitState;
  to: ProviderCircuitState;
  reason: string;
  atMs: number;
}

/** Safe in-memory diagnostic hooks; observer failures never affect calls. */
export interface ProviderExecutionObserver {
  onAttempt?(observation: ProviderAttemptObservation): void | Promise<void>;
  onCircuitChange?(change: ProviderCircuitChange): void | Promise<void>;
}

export interface ProviderExecutionRuntimeOptions {
  policy?: ProviderExecutionPolicyInput;
  ports?: ProviderExecutionPorts;
  observer?: ProviderExecutionObserver;
}

export type {
  ProviderCircuitGate,
  ProviderCircuitLease,
  ProviderCircuitOutcome,
  ProviderPermit,
};

/** Default production ports backed by monotonic time and Node timers. */
export function createDefaultProviderExecutionPorts(): ProviderExecutionPorts {
  return {
    now: () => performance.now(),
    setTimer: (callback, delayMs) => {
      let active = true;
      const timer = setTimeout(
        () => {
          if (!active) {
            return;
          }
          active = false;
          callback();
        },
        Math.max(0, delayMs),
      );
      return {
        cancel: () => {
          if (active) {
            active = false;
            clearTimeout(timer);
          }
        },
      };
    },
    clearTimer: (handle) => {
      handle.cancel?.();
    },
    random: () => Math.random(),
  };
}

/**
 * Process/runtime-local execution state shared by wrapped providers for one
 * connection key: policy, injected ports, observer hooks, FIFO admission
 * permits, and circuit breaker state.
 */
export class ProviderExecutionRuntime {
  readonly policy: ProviderExecutionPolicy;
  readonly ports: ProviderExecutionPorts;
  private readonly observer: ProviderExecutionObserver | undefined;
  private readonly admissions = new Map<string, ProviderConnectionAdmission>();
  private readonly breakers = new Map<string, ProviderConnectionBreaker>();

  constructor(options: ProviderExecutionRuntimeOptions = {}) {
    this.policy =
      options.policy === undefined
        ? resolveProviderExecutionPolicy()
        : resolveProviderExecutionPolicy(options.policy);
    this.ports = options.ports ?? createDefaultProviderExecutionPorts();
    this.observer = options.observer;
  }

  /** Resolves per-provider overrides against this runtime's base policy. */
  resolvePolicy(
    overrides?: ProviderExecutionPolicyInput,
  ): ProviderExecutionPolicy {
    return overrides === undefined
      ? this.policy
      : mergeProviderExecutionPolicy(this.policy, overrides);
  }

  /** Acquires one FIFO concurrency/rate permit for a transport attempt. */
  acquirePermit(
    connection: string,
    limits: ProviderLimitsPolicy,
    signal?: AbortSignal,
  ): Promise<ProviderPermit> {
    let admission = this.admissions.get(connection);
    if (admission === undefined) {
      admission = new ProviderConnectionAdmission(connection, this.ports);
      this.admissions.set(connection, admission);
    }
    return admission.acquire(limits, signal);
  }

  /** Checks breaker health for one attempt; rejected gates carry fast-fail metadata. */
  beginCircuitAttempt(
    connection: string,
    policy: ProviderCircuitBreakerPolicy,
  ): ProviderCircuitGate {
    let breaker = this.breakers.get(connection);
    if (breaker === undefined) {
      breaker = new ProviderConnectionBreaker(
        connection,
        this.ports,
        (change) => {
          this.emitCircuitChange(change);
        },
      );
      this.breakers.set(connection, breaker);
    }
    return breaker.begin(policy);
  }

  /** Read-only effective circuit state (derives half-open after cooldown). */
  circuitState(connection: string): ProviderCircuitState {
    const breaker = this.breakers.get(connection);
    return breaker === undefined ? "closed" : breaker.currentState();
  }

  /** Emits one attempt observation with observer exceptions isolated. */
  emitAttempt(observation: ProviderAttemptObservation): void {
    invokeObserver(this.observer?.onAttempt, observation);
  }

  /** Emits one breaker transition with observer exceptions isolated. */
  emitCircuitChange(change: ProviderCircuitChange): void {
    invokeObserver(this.observer?.onCircuitChange, {
      connection: sanitizeObservationField(change.connection),
      from: change.from,
      to: change.to,
      reason: sanitizeObservationField(change.reason),
      atMs: Number.isFinite(change.atMs) ? change.atMs : 0,
    });
  }
}

function invokeObserver<T>(
  callback: ((value: T) => void | Promise<void>) | undefined,
  value: T,
): void {
  if (callback === undefined) {
    return;
  }
  try {
    const result = callback(value);
    if (result !== undefined && typeof result.then === "function") {
      void Promise.resolve(result).catch(() => undefined);
    }
  } catch {
    // Observation is diagnostic only; failures must never break provider calls.
  }
}
