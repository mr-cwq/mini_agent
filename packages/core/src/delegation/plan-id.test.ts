import { describe, expect, it } from "vitest";
import { createPlanId, PLAN_ID_PATTERN } from "./plan-id.js";

describe("createPlanId", () => {
  it("matches the protocol format", () => {
    expect(createPlanId()).toMatch(PLAN_ID_PATTERN);
  });

  it("encodes a deterministic time and random value", () => {
    const zero = createPlanId({
      now: () => 0,
      randomBytes: () => new Uint8Array(10),
    });
    expect(zero).toBe("plan_00000000000000000000000000");

    const one = createPlanId({
      now: () => 1,
      randomBytes: () => new Uint8Array(10),
    });
    expect(one).toBe(`plan_${"0".repeat(9)}1${"0".repeat(16)}`);
  });

  it("does not reuse ids across submissions", () => {
    const ids = new Set(Array.from({ length: 1_000 }, () => createPlanId()));
    expect(ids.size).toBe(1_000);
  });
});
