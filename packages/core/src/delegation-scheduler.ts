export type DelegationKind = "read-only" | "exclusive";

export const MAX_CONCURRENT_READ_ONLY_DELEGATIONS = 3;

interface QueueEntry {
  kind: DelegationKind;
  start(): void;
  cleanup?: () => void;
}

/**
 * Schedules subagent delegations for one parent run. Read-only delegations run
 * concurrently up to the documented limit; exclusive delegations wait for all
 * active read-only work and block new read-only work until they finish. The
 * queue is FIFO, so an exclusive delegation cannot be starved by later
 * read-only delegations.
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
    await this.acquire(kind, signal);
    try {
      return await work();
    } finally {
      this.release(kind);
    }
  }

  private acquire(kind: DelegationKind, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(abortReason(signal));
    }

    return new Promise<void>((resolve, reject) => {
      const entry: QueueEntry = {
        kind,
        start: resolve,
      };

      const onAbort = (): void => {
        const index = this.queue.indexOf(entry);
        if (index >= 0) {
          this.queue.splice(index, 1);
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
        next.start();
        return;
      }

      if (this.activeReadOnly >= MAX_CONCURRENT_READ_ONLY_DELEGATIONS) {
        return;
      }
      this.queue.shift();
      this.activeReadOnly += 1;
      next.cleanup?.();
      next.start();
    }
  }

  private release(kind: DelegationKind): void {
    if (kind === "exclusive") {
      this.exclusiveActive = false;
    } else {
      this.activeReadOnly -= 1;
    }
    this.drain();
  }
}

function abortReason(signal: AbortSignal | undefined): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    return reason;
  }
  return new DOMException("The delegation was aborted.", "AbortError");
}
