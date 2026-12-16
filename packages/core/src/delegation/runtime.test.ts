import { describe, expect, it } from "vitest";
import { DelegationRuntime } from "./runtime.js";

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("DelegationRuntime", () => {
  it("admits exactly one active graph and releases only its owner", () => {
    const runtime = new DelegationRuntime();

    expect(runtime.activePlanId).toBeUndefined();
    expect(runtime.tryAcquireGraph("plan_a")).toBe(true);
    expect(runtime.activePlanId).toBe("plan_a");
    expect(runtime.tryAcquireGraph("plan_b")).toBe(false);
    expect(runtime.activePlanId).toBe("plan_a");

    runtime.releaseGraph("plan_b");
    expect(runtime.activePlanId).toBe("plan_a");

    runtime.releaseGraph("plan_a");
    expect(runtime.activePlanId).toBeUndefined();
    runtime.releaseGraph("plan_a");
    expect(runtime.activePlanId).toBeUndefined();

    expect(runtime.tryAcquireGraph("plan_c")).toBe(true);
    expect(runtime.activePlanId).toBe("plan_c");
  });

  it("refuses a graph lease in a child Run", () => {
    const runtime = new DelegationRuntime({ depth: 1 });

    expect(runtime.depth).toBe(1);
    expect(runtime.tryAcquireGraph("plan_child")).toBe(false);
    expect(runtime.activePlanId).toBeUndefined();
  });

  it("runs delegation work through the shared scheduler", async () => {
    const runtime = new DelegationRuntime();
    const signal = new AbortController().signal;
    const order: string[] = [];
    let release!: () => void;

    const readOnly = runtime.run(
      "read-only",
      async () => {
        order.push("read-only:start");
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        order.push("read-only:end");
      },
      signal,
    );
    const exclusive = runtime.run(
      "exclusive",
      async () => {
        order.push("exclusive:start");
        order.push("exclusive:end");
      },
      signal,
    );

    await Promise.resolve();
    expect(order).toEqual(["read-only:start"]);

    release();
    await Promise.all([readOnly, exclusive]);
    expect(order).toEqual([
      "read-only:start",
      "read-only:end",
      "exclusive:start",
      "exclusive:end",
    ]);
  });

  it("exposes leases from the same gate as run", async () => {
    const runtime = new DelegationRuntime();
    const signal = new AbortController().signal;
    const lease = await runtime.acquire("read-only", signal);
    expect(lease.kind).toBe("read-only");

    const order: string[] = [];
    const exclusive = runtime.run(
      "exclusive",
      async () => {
        order.push("exclusive");
      },
      signal,
    );
    await tick();
    expect(order).toEqual([]);

    lease.release();
    await exclusive;
    expect(order).toEqual(["exclusive"]);
  });

  it("rejects a queued lease on abort without taking capacity", async () => {
    const runtime = new DelegationRuntime();
    const signal = new AbortController().signal;
    const held = await runtime.acquire("exclusive", signal);
    const controller = new AbortController();
    const queued = runtime.acquire("read-only", controller.signal);

    await tick();
    controller.abort(new Error("stopped"));
    await expect(queued).rejects.toThrow("stopped");

    held.release();
    const lease = await runtime.acquire("exclusive", signal);
    lease.release();
  });

  it("keeps lease release idempotent without leaking capacity", async () => {
    const runtime = new DelegationRuntime();
    const signal = new AbortController().signal;
    const lease = await runtime.acquire("read-only", signal);
    lease.release();
    lease.release();

    const leases = await Promise.all([
      runtime.acquire("read-only", signal),
      runtime.acquire("read-only", signal),
      runtime.acquire("read-only", signal),
    ]);
    let fourthAcquired = false;
    const fourth = runtime.acquire("read-only", signal).then((extra) => {
      fourthAcquired = true;
      return extra;
    });

    await tick();
    expect(fourthAcquired).toBe(false);

    for (const item of leases) {
      item.release();
    }
    (await fourth).release();
  });

  it("exposes the Run's delegation record sink", () => {
    const records: unknown[] = [];
    const sink = async (record: unknown): Promise<void> => {
      records.push(record);
    };
    const runtime = new DelegationRuntime({ recordSink: sink });

    expect(runtime.recordSink).toBe(sink);
  });
});
