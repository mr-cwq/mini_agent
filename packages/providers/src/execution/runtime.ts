import type { ProviderErrorCategory, Usage } from "@mini-agent/core";
import {
  mergeProviderExecutionPolicy,
  type ProviderExecutionPolicy,
  type ProviderExecutionPolicyInput,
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
  latencyMs: number;
  timeoutKind?: ProviderTimeoutKind;
  /** Last usage event observed before the attempt ended, when any. */
  usage?: Usage;
  breakerState?: ProviderCircuitState;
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
 * connection key. Stage 2 ticket #172 provides policy, ports, isolation, and
 * observation hooks; permits and breaker state build on this runtime.
 */
export class ProviderExecutionRuntime {
  readonly policy: ProviderExecutionPolicy;
  readonly ports: ProviderExecutionPorts;
  private readonly observer: ProviderExecutionObserver | undefined;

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

  /** Read-only circuit state; ticket #175 supplies per-connection transitions. */
  circuitState(_connection: string): ProviderCircuitState {
    return "closed";
  }

  /** Emits one attempt observation with observer exceptions isolated. */
  emitAttempt(observation: ProviderAttemptObservation): void {
    invokeObserver(this.observer?.onAttempt, observation);
  }

  /** Emits one breaker transition with observer exceptions isolated. */
  emitCircuitChange(change: ProviderCircuitChange): void {
    invokeObserver(this.observer?.onCircuitChange, change);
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
