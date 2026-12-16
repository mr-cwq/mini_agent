import { describe, expect, it } from "vitest";
import { DelegationRuntime } from "./runtime.js";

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

  it("exposes the Run's delegation record sink", () => {
    const records: unknown[] = [];
    const sink = async (record: unknown): Promise<void> => {
      records.push(record);
    };
    const runtime = new DelegationRuntime({ recordSink: sink });

    expect(runtime.recordSink).toBe(sink);
  });
});
