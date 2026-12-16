export type DelegationKind = "read-only" | "exclusive";

export const MAX_CONCURRENT_READ_ONLY_DELEGATIONS = 3;

/**
 * Capacity held for one delegation. A lease is granted only when the scheduler
 * admits the delegation's kind, and `release` returns that capacity exactly
 * once no matter how many times it is called.
 */
export interface DelegationLease {
  readonly kind: DelegationKind;
  release(): void;
}

interface QueueEntry {
  kind: DelegationKind;
  start(lease: DelegationLease): void;
  cleanup?: () => void;
}

/**
 * Schedules subagent delegations for one parent run. Read-only delegations run
 * concurrently up to the documented limit; exclusive delegations wait for all
 * active read-only work and block new read-only work until they finish. The
 * queue is FIFO, so an exclusive delegation cannot be starved by later
 * read-only delegations.
 *
 * Callers that need to hold capacity across a longer-lived operation (for
 * example a graph node that keeps its lease while its child Run executes) use
 * `acquire` and release the returned lease; `run` is the acquire/release
 * convenience wrapper.
 */
export class DelegationScheduler {
  private activeReadOnly = 0;
  private exclusiveActive = false;
  private readonly queue: QueueEntry[] = [];

  async run<T>(
    kind: DelegationKind,
    work: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const lease = await this.acquire(kind, signal);
    try {
      return await work();
    } finally {
      lease.release();
    }
  }

  acquire(
    kind: DelegationKind,
    signal?: AbortSignal,
  ): Promise<DelegationLease> {
    if (signal?.aborted) {
      return Promise.reject(abortReason(signal));
    }

    return new Promise<DelegationLease>((resolve, reject) => {
      const entry: QueueEntry = {
        kind,
        start: resolve,
      };

      const onAbort = (): void => {
        const index = this.queue.indexOf(entry);
        if (index >= 0) {
          this.queue.splice(index, 1);
          // An aborted head may have been the only thing blocking later work.
          this.drain();
        }
        reject(abortReason(signal));
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
        entry.cleanup = () => signal.removeEventListener("abort", onAbort);
      }

      this.queue.push(entry);
      this.drain();
    });
  }

  private drain(): void {
    if (this.exclusiveActive) {
      return;
    }

    while (this.queue.length > 0) {
      const next = this.queue[0];
      if (!next) {
        return;
      }

      if (next.kind === "exclusive") {
        if (this.activeReadOnly > 0) {
          return;
        }
        this.queue.shift();
        this.exclusiveActive = true;
        next.cleanup?.();
        next.start(this.createLease("exclusive"));
        return;
      }

      if (this.activeReadOnly >= MAX_CONCURRENT_READ_ONLY_DELEGATIONS) {
        return;
      }
      this.queue.shift();
      this.activeReadOnly += 1;
      next.cleanup?.();
      next.start(this.createLease("read-only"));
    }
  }

  private createLease(kind: DelegationKind): DelegationLease {
    let released = false;
    return {
      kind,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        if (kind === "exclusive") {
          this.exclusiveActive = false;
        } else {
          this.activeReadOnly -= 1;
        }
        this.drain();
      },
    };
  }
}

function abortReason(signal: AbortSignal | undefined): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    return reason;
  }
  return new DOMException("The delegation was aborted.", "AbortError");
}
