import type { ProviderCircuitBreakerPolicy } from "./policy.js";
import type {
  ProviderCircuitChange,
  ProviderCircuitState,
  ProviderExecutionPorts,
} from "./runtime.js";

/** Outcome of one admitted attempt, reported to the breaker on settlement. */
export type ProviderCircuitOutcome =
  "success" | "retryable_failure" | "non_retryable_failure" | "aborted";

/** One admitted attempt's lease; `complete()` is idempotent and generation-scoped. */
export interface ProviderCircuitLease {
  readonly probe: boolean;
  complete(outcome: ProviderCircuitOutcome): void;
}

/** Result of checking the circuit before an attempt. */
export type ProviderCircuitGate =
  | { readonly allowed: true; readonly lease: ProviderCircuitLease }
  | {
      readonly allowed: false;
      readonly state: "open" | "half-open";
      readonly retryAfterMs: number;
    };

/**
 * Process-local circuit breaker for one connection.
 *
 * closed --failureThreshold consecutive retryable-category failures--> open
 * open --cooldown elapsed--> half-open (at most halfOpenMaxProbes probes)
 * half-open --clean probe--> closed
 * half-open --any thrown probe error--> open (cooldown restarts)
 *
 * Non-retryable-category failures and caller aborts leave the closed counter
 * unchanged. Outcomes are generation-scoped so stale concurrent attempts cannot
 * corrupt a newer circuit state.
 */
export class ProviderConnectionBreaker {
  private state: ProviderCircuitState = "closed";
  private generation = 0;
  private consecutiveFailures = 0;
  private openedAt = 0;
  private cooldownMs = 0;
  private probesInFlight = 0;

  constructor(
    private readonly connection: string,
    private readonly ports: ProviderExecutionPorts,
    private readonly emitChange: (change: ProviderCircuitChange) => void,
  ) {}

  /** Effective state without mutating or emitting transitions. */
  currentState(): ProviderCircuitState {
    if (this.state === "open" && this.cooldownElapsed(this.ports.now())) {
      return "half-open";
    }
    return this.state;
  }

  begin(policy: ProviderCircuitBreakerPolicy): ProviderCircuitGate {
    const now = this.ports.now();
    if (this.state === "open" && this.cooldownElapsed(now)) {
      this.state = "half-open";
      this.generation += 1;
      this.consecutiveFailures = 0;
      this.probesInFlight = 0;
      this.emitChange({
        connection: this.connection,
        from: "open",
        to: "half-open",
        reason: "cooldown_elapsed",
        atMs: now,
      });
    }

    if (this.state === "open") {
      return {
        allowed: false,
        state: "open",
        retryAfterMs: Math.max(0, this.openedAt + this.cooldownMs - now),
      };
    }
    if (this.state === "half-open") {
      if (this.probesInFlight >= policy.halfOpenMaxProbes) {
        return { allowed: false, state: "half-open", retryAfterMs: 0 };
      }
      this.probesInFlight += 1;
      return { allowed: true, lease: this.createLease(true, policy) };
    }
    return { allowed: true, lease: this.createLease(false, policy) };
  }

  private createLease(
    probe: boolean,
    policy: ProviderCircuitBreakerPolicy,
  ): ProviderCircuitLease {
    const generation = this.generation;
    let completed = false;
    return {
      probe,
      complete: (outcome) => {
        if (completed) {
          return;
        }
        completed = true;
        this.completeAttempt(probe, generation, policy, outcome);
      },
    };
  }

  private completeAttempt(
    probe: boolean,
    generation: number,
    policy: ProviderCircuitBreakerPolicy,
    outcome: ProviderCircuitOutcome,
  ): void {
    if (generation !== this.generation) {
      return;
    }
    const now = this.ports.now();

    if (this.state === "closed") {
      if (probe) {
        return;
      }
      if (outcome === "success") {
        this.consecutiveFailures = 0;
        return;
      }
      if (outcome !== "retryable_failure") {
        return;
      }
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= policy.failureThreshold) {
        this.open("failure_threshold", "closed", policy.cooldownMs, now);
      }
      return;
    }

    if (this.state === "half-open" && probe) {
      if (outcome === "aborted") {
        this.probesInFlight = Math.max(0, this.probesInFlight - 1);
        return;
      }
      if (outcome === "success") {
        this.probesInFlight = 0;
        this.generation += 1;
        this.state = "closed";
        this.consecutiveFailures = 0;
        this.emitChange({
          connection: this.connection,
          from: "half-open",
          to: "closed",
          reason: "probe_succeeded",
          atMs: now,
        });
        return;
      }
      this.open("probe_failed", "half-open", policy.cooldownMs, now);
    }
  }

  private open(
    reason: string,
    from: ProviderCircuitState,
    cooldownMs: number,
    now: number,
  ): void {
    this.state = "open";
    this.generation += 1;
    this.consecutiveFailures = 0;
    this.probesInFlight = 0;
    this.openedAt = now;
    this.cooldownMs = cooldownMs;
    this.emitChange({
      connection: this.connection,
      from,
      to: "open",
      reason,
      atMs: now,
    });
  }

  private cooldownElapsed(now: number): boolean {
    return now >= this.openedAt + this.cooldownMs;
  }
}
