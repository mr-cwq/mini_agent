import type {
  ProviderExecutionPorts,
  ProviderTimerHandle,
} from "../execution/runtime.js";

export interface ManualProviderClockOptions {
  /** Initial monotonic time in milliseconds. Defaults to 0. */
  now?: number;
  /** Default random value when no queued value remains. Defaults to 0. */
  random?: number;
  /** Deterministic values consumed in order by `random()`. */
  randomSequence?: readonly number[];
}

interface ManualTimer {
  readonly id: number;
  readonly dueAt: number;
  readonly callback: () => void;
}

/**
 * Deterministic test clock implementing the execution pipeline ports. Time
 * only moves through `advanceBy`/`advanceTo`; timers fire in due-time then
 * insertion order and newly scheduled due timers fire within the same advance.
 */
export class ManualProviderClock implements ProviderExecutionPorts {
  private current: number;
  private randomValue: number;
  private readonly randomQueue: number[];
  private readonly timers = new Map<number, ManualTimer>();
  private readonly handleIds = new WeakMap<ProviderTimerHandle, number>();
  private nextId = 1;

  constructor(options: ManualProviderClockOptions = {}) {
    this.current = options.now ?? 0;
    this.randomValue = options.random ?? 0;
    this.randomQueue = [...(options.randomSequence ?? [])];
  }

  now(): number {
    return this.current;
  }

  setTimer(callback: () => void, delayMs: number): ProviderTimerHandle {
    if (!Number.isFinite(delayMs)) {
      throw new RangeError("Timer delay must be finite.");
    }
    const id = this.nextId;
    this.nextId += 1;
    const timer: ManualTimer = {
      id,
      dueAt: this.current + Math.max(0, delayMs),
      callback,
    };
    this.timers.set(id, timer);
    const handle: ProviderTimerHandle = {
      cancel: () => {
        this.clearTimer(handle);
      },
    };
    this.handleIds.set(handle, id);
    return handle;
  }

  clearTimer(handle: ProviderTimerHandle): void {
    const id = this.handleIds.get(handle);
    if (id === undefined) {
      return;
    }
    this.handleIds.delete(handle);
    this.timers.delete(id);
  }

  random(): number {
    const queued = this.randomQueue.shift();
    return queued ?? this.randomValue;
  }

  /** Replaces the fallback random value returned after queued values drain. */
  setRandom(value: number): void {
    this.randomValue = value;
  }

  /** Appends deterministic values for subsequent `random()` calls. */
  queueRandom(...values: number[]): void {
    this.randomQueue.push(...values);
  }

  /** Number of active (non-cancelled) timers. */
  pendingTimerCount(): number {
    return this.timers.size;
  }

  /** Advances time and fires every timer due up to and including the target. */
  advanceBy(deltaMs: number): number {
    if (!Number.isFinite(deltaMs) || deltaMs < 0) {
      throw new RangeError(
        "Clock advance must be a finite non-negative number.",
      );
    }
    return this.advanceTo(this.current + deltaMs);
  }

  /** Advances to an absolute time, firing due timers in deterministic order. */
  advanceTo(targetMs: number): number {
    if (!Number.isFinite(targetMs)) {
      throw new RangeError("Clock target must be finite.");
    }
    if (targetMs < this.current) {
      throw new RangeError("Clock cannot move backwards.");
    }

    let fired = 0;
    while (true) {
      const next = this.nextDueTimer(targetMs);
      if (next === undefined) {
        break;
      }
      this.timers.delete(next.id);
      this.current = next.dueAt;
      fired += 1;
      next.callback();
    }
    this.current = targetMs;
    return fired;
  }

  private nextDueTimer(targetMs: number): ManualTimer | undefined {
    let next: ManualTimer | undefined;
    for (const timer of this.timers.values()) {
      if (timer.dueAt > targetMs) {
        continue;
      }
      if (
        next === undefined ||
        timer.dueAt < next.dueAt ||
        (timer.dueAt === next.dueAt && timer.id < next.id)
      ) {
        next = timer;
      }
    }
    return next;
  }
}

export function createManualProviderClock(
  options: ManualProviderClockOptions = {},
): ManualProviderClock {
  return new ManualProviderClock(options);
}
