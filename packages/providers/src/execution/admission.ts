import { ProviderError } from "@mini-agent/core";
import { callerAbortError } from "./errors.js";
import type {
  ProviderLimitsPolicy,
  ProviderRateLimitPolicy,
} from "./policy.js";
import type { ProviderExecutionPorts, ProviderTimerHandle } from "./runtime.js";

/** One admitted transport attempt; `release()` is idempotent. */
export interface ProviderPermit {
  readonly connection: string;
  release(): void;
}

interface Waiter {
  readonly limits: ProviderLimitsPolicy;
  readonly signal: AbortSignal | undefined;
  readonly resolve: (permit: ProviderPermit) => void;
  readonly reject: (error: unknown) => void;
  readonly onAbort: () => void;
  settled: boolean;
}

/**
 * Per-connection FIFO admission: concurrency slots plus an optional
 * sliding-window rate limit are granted atomically to the queue head. Waiting
 * requests consume no capacity; aborting removes the waiter immediately.
 */
export class ProviderConnectionAdmission {
  private active = 0;
  private readonly grantedAt: number[] = [];
  private readonly waiters: Waiter[] = [];
  private rateTimer: ProviderTimerHandle | undefined;

  constructor(
    private readonly connection: string,
    private readonly ports: ProviderExecutionPorts,
  ) {}

  acquire(
    limits: ProviderLimitsPolicy,
    signal?: AbortSignal,
  ): Promise<ProviderPermit> {
    if (signal?.aborted) {
      return Promise.reject(callerAbortError(signal));
    }

    const now = this.ports.now();
    this.pruneGranted(now, limits.rateLimit);
    if (this.waiters.length === 0 && this.canAdmit(limits, now)) {
      return Promise.resolve(this.grant(limits, now));
    }
    if (this.waiters.length >= limits.maxQueued) {
      return Promise.reject(queueFullError(this.connection));
    }

    return new Promise<ProviderPermit>((resolve, reject) => {
      const waiter: Waiter = {
        limits,
        signal,
        resolve,
        reject,
        onAbort: () => {
          if (waiter.settled) {
            return;
          }
          waiter.settled = true;
          const index = this.waiters.indexOf(waiter);
          if (index !== -1) {
            this.waiters.splice(index, 1);
          }
          signal?.removeEventListener("abort", waiter.onAbort);
          reject(callerAbortError(signal as AbortSignal));
          this.pump();
        },
        settled: false,
      };
      this.waiters.push(waiter);
      if (signal !== undefined) {
        if (signal.aborted) {
          waiter.onAbort();
          return;
        }
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.pump();
    });
  }

  private canAdmit(limits: ProviderLimitsPolicy, now: number): boolean {
    if (this.active >= limits.maxConcurrent) {
      return false;
    }
    return this.hasRateCapacity(limits, now);
  }

  private isRateBlocked(limits: ProviderLimitsPolicy, now: number): boolean {
    return limits.rateLimit !== null && !this.hasRateCapacity(limits, now);
  }

  private hasRateCapacity(limits: ProviderLimitsPolicy, now: number): boolean {
    if (limits.rateLimit === null) {
      return true;
    }
    this.pruneGranted(now, limits.rateLimit);
    return this.grantedAt.length < limits.rateLimit.maxRequests;
  }

  private grant(limits: ProviderLimitsPolicy, now: number): ProviderPermit {
    this.active += 1;
    if (limits.rateLimit !== null) {
      this.grantedAt.push(now);
    }
    let released = false;
    return {
      connection: this.connection,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        this.active = Math.max(0, this.active - 1);
        this.pump();
      },
    };
  }

  private pump(): void {
    const now = this.ports.now();
    while (this.waiters.length > 0) {
      const head = this.waiters[0] as Waiter;
      if (!this.canAdmit(head.limits, now)) {
        if (this.isRateBlocked(head.limits, now)) {
          this.scheduleRateWake(
            head.limits.rateLimit as ProviderRateLimitPolicy,
            now,
          );
        } else {
          this.clearRateTimer();
        }
        return;
      }

      this.waiters.shift();
      head.settled = true;
      head.signal?.removeEventListener("abort", head.onAbort);
      head.resolve(this.grant(head.limits, now));
    }
    this.clearRateTimer();
  }

  private scheduleRateWake(
    rateLimit: ProviderRateLimitPolicy,
    now: number,
  ): void {
    if (this.rateTimer !== undefined) {
      return;
    }
    const oldest = this.grantedAt[0];
    if (oldest === undefined) {
      return;
    }
    const delayMs = Math.max(0, Math.ceil(oldest + rateLimit.windowMs - now));
    this.rateTimer = this.ports.setTimer(() => {
      this.rateTimer = undefined;
      this.pump();
    }, delayMs);
  }

  private clearRateTimer(): void {
    if (this.rateTimer !== undefined) {
      this.ports.clearTimer(this.rateTimer);
      this.rateTimer = undefined;
    }
  }

  private pruneGranted(
    now: number,
    rateLimit: ProviderRateLimitPolicy | null,
  ): void {
    if (rateLimit === null) {
      return;
    }
    const cutoff = now - rateLimit.windowMs;
    while (
      this.grantedAt.length > 0 &&
      (this.grantedAt[0] as number) <= cutoff
    ) {
      this.grantedAt.shift();
    }
  }
}

function queueFullError(connection: string): ProviderError {
  return new ProviderError("Provider connection queue is full.", {
    category: "overloaded",
    retryable: false,
    connection,
  });
}
