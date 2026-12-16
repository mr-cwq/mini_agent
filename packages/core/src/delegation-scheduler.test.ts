import { describe, expect, it } from "vitest";
import {
  DelegationScheduler,
  MAX_CONCURRENT_READ_ONLY_DELEGATIONS,
} from "./delegation-scheduler.js";

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("DelegationScheduler", () => {
  it("runs at most three read-only delegations at once", async () => {
    const scheduler = new DelegationScheduler();
    const blockers: Array<() => void> = [];
    const started: number[] = [];
    let running = 0;
    let maxRunning = 0;

    const jobs = Array.from({ length: 4 }, (_, index) =>
      scheduler.run("read-only", async () => {
        started.push(index);
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        await new Promise<void>((resolve) => blockers.push(resolve));
        running -= 1;
      }),
    );

    await tick();
    expect(started).toEqual([0, 1, 2]);
    expect(MAX_CONCURRENT_READ_ONLY_DELEGATIONS).toBe(3);

    blockers.shift()?.();
    await tick();
    expect(started).toEqual([0, 1, 2, 3]);

    while (blockers.length > 0) {
      blockers.shift()?.();
      await tick();
    }
    await Promise.all(jobs);
    expect(maxRunning).toBe(3);
  });

  it("makes an exclusive delegation wait for active read-only work", async () => {
    const scheduler = new DelegationScheduler();
    const order: string[] = [];
    let releaseReadOnly!: () => void;

    const readOnly = scheduler.run("read-only", async () => {
      order.push("read-only:start");
      await new Promise<void>((resolve) => {
        releaseReadOnly = resolve;
      });
      order.push("read-only:end");
    });

    await tick();

    const exclusive = scheduler.run("exclusive", async () => {
      order.push("exclusive:start");
      order.push("exclusive:end");
    });

    await tick();
    expect(order).toEqual(["read-only:start"]);

    releaseReadOnly();
    await Promise.all([readOnly, exclusive]);
    expect(order).toEqual([
      "read-only:start",
      "read-only:end",
      "exclusive:start",
      "exclusive:end",
    ]);
  });

  it("serializes exclusive delegations and blocks later read-only work", async () => {
    const scheduler = new DelegationScheduler();
    const order: string[] = [];
    const blockers: Array<() => void> = [];

    const first = scheduler.run("exclusive", async () => {
      order.push("first:start");
      await new Promise<void>((resolve) => blockers.push(resolve));
      order.push("first:end");
    });

    await tick();
    const second = scheduler.run("exclusive", async () => {
      order.push("second:start");
      order.push("second:end");
    });
    const readOnly = scheduler.run("read-only", async () => {
      order.push("read-only:start");
      order.push("read-only:end");
    });

    await tick();
    expect(order).toEqual(["first:start"]);

    blockers.shift()?.();
    await tick();
    expect(order).toEqual([
      "first:start",
      "first:end",
      "second:start",
      "second:end",
      "read-only:start",
      "read-only:end",
    ]);
    await Promise.all([first, second, readOnly]);
  });

  it("rejects a queued delegation when its signal aborts", async () => {
    const scheduler = new DelegationScheduler();
    let release!: () => void;
    const active = scheduler.run("exclusive", async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await tick();

    const controller = new AbortController();
    const queued = scheduler.run(
      "read-only",
      async () => undefined,
      controller.signal,
    );
    controller.abort(new Error("stopped"));

    await expect(queued).rejects.toThrow("stopped");

    release();
    await active;
  });

  it("admits at most three read-only leases", async () => {
    const scheduler = new DelegationScheduler();
    const leases = await Promise.all([
      scheduler.acquire("read-only"),
      scheduler.acquire("read-only"),
      scheduler.acquire("read-only"),
    ]);
    let fourthAcquired = false;
    const fourth = scheduler.acquire("read-only").then((lease) => {
      fourthAcquired = true;
      return lease;
    });

    await tick();
    expect(fourthAcquired).toBe(false);

    leases[0].release();
    const next = await fourth;
    expect(next.kind).toBe("read-only");

    leases[1].release();
    leases[2].release();
    next.release();
  });

  it("makes an exclusive lease wait for every read-only holder and blocks new ones", async () => {
    const scheduler = new DelegationScheduler();
    const readOnly = await Promise.all([
      scheduler.acquire("read-only"),
      scheduler.acquire("read-only"),
    ]);
    let exclusiveAcquired = false;
    const exclusive = scheduler.acquire("exclusive").then((lease) => {
      exclusiveAcquired = true;
      return lease;
    });
    let lateReadOnlyAcquired = false;
    const lateReadOnly = scheduler.acquire("read-only").then((lease) => {
      lateReadOnlyAcquired = true;
      return lease;
    });

    await tick();
    expect(exclusiveAcquired).toBe(false);
    expect(lateReadOnlyAcquired).toBe(false);

    readOnly[0].release();
    await tick();
    expect(exclusiveAcquired).toBe(false);

    readOnly[1].release();
    const exclusiveLease = await exclusive;
    expect(exclusiveLease.kind).toBe("exclusive");
    await tick();
    expect(lateReadOnlyAcquired).toBe(false);

    exclusiveLease.release();
    const lateLease = await lateReadOnly;
    expect(lateLease.kind).toBe("read-only");
    lateLease.release();
  });

  it("rejects a queued lease on abort without taking capacity", async () => {
    const scheduler = new DelegationScheduler();
    const held = await scheduler.acquire("exclusive");
    const controller = new AbortController();
    const queued = scheduler.acquire("read-only", controller.signal);

    await tick();
    controller.abort(new Error("stopped"));
    await expect(queued).rejects.toThrow("stopped");

    held.release();
    const leases = await Promise.all([
      scheduler.acquire("read-only"),
      scheduler.acquire("read-only"),
      scheduler.acquire("read-only"),
    ]);
    let fourthAcquired = false;
    const fourth = scheduler.acquire("read-only").then((lease) => {
      fourthAcquired = true;
      return lease;
    });

    await tick();
    expect(fourthAcquired).toBe(false);

    for (const lease of leases) {
      lease.release();
    }
    (await fourth).release();
  });

  it("admits work queued behind an aborted exclusive head", async () => {
    const scheduler = new DelegationScheduler();
    const blocker = await scheduler.acquire("read-only");
    const controller = new AbortController();
    const exclusive = scheduler.acquire("exclusive", controller.signal);
    let readOnlyAcquired = false;
    const readOnly = scheduler.acquire("read-only").then((lease) => {
      readOnlyAcquired = true;
      return lease;
    });

    await tick();
    expect(readOnlyAcquired).toBe(false);

    controller.abort(new Error("give up"));
    await expect(exclusive).rejects.toThrow("give up");

    const lease = await Promise.race([
      readOnly,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("the queue did not drain")), 1_000),
      ),
    ]);
    expect(readOnlyAcquired).toBe(true);

    lease.release();
    blocker.release();
  });

  it("keeps release idempotent and never leaks capacity on throw or abort", async () => {
    const scheduler = new DelegationScheduler();

    await expect(
      scheduler.run("read-only", async () => {
        throw new Error("work failed");
      }),
    ).rejects.toThrow("work failed");

    const blocker = await scheduler.acquire("exclusive");
    const controller = new AbortController();
    const aborted = scheduler.run(
      "read-only",
      async () => undefined,
      controller.signal,
    );
    await tick();
    controller.abort(new Error("stopped"));
    await expect(aborted).rejects.toThrow("stopped");
    blocker.release();

    const lease = await scheduler.acquire("read-only");
    lease.release();
    lease.release();

    const held = await Promise.all([
      scheduler.acquire("read-only"),
      scheduler.acquire("read-only"),
      scheduler.acquire("read-only"),
    ]);
    let fourthAcquired = false;
    const fourth = scheduler.acquire("read-only").then((extra) => {
      fourthAcquired = true;
      return extra;
    });

    await tick();
    expect(fourthAcquired).toBe(false);

    for (const item of held) {
      item.release();
    }
    (await fourth).release();
  });
});
