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
});
