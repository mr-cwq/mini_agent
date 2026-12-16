import { describe, expect, it } from "vitest";
import { PLAN_LIMITS } from "./protocol.js";
import { projectRejection } from "./rejection.js";
import type { ValidationIssue } from "./validate.js";

function issue(index: number, message = `Problem ${index}.`): ValidationIssue {
  return {
    code: "node_id_invalid",
    message,
    path: `nodes[${index}].id`,
  };
}

function bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

describe("projectRejection", () => {
  it("keeps a small rejection intact", () => {
    const errors = [issue(0)];
    const projection = projectRejection("plan_x", errors);

    expect(projection.envelope).toEqual({
      protocolVersion: 1,
      planId: "plan_x",
      status: "rejected",
      errors,
    });
    expect(projection.allErrors).toBe(errors);
    expect(bytes(projection.envelope)).toBeLessThanOrEqual(
      PLAN_LIMITS.maxRejectionBytes,
    );
  });

  it("shortens and drops errors deterministically when the envelope is too large", () => {
    const errors = Array.from({ length: 2_000 }, (_, index) =>
      issue(index, "x".repeat(1_000)),
    );

    const first = projectRejection("plan_x", errors);
    const second = projectRejection("plan_x", errors);

    expect(bytes(first.envelope)).toBeLessThanOrEqual(
      PLAN_LIMITS.maxRejectionBytes,
    );
    const omitted = first.envelope.errorsOmitted ?? 0;
    expect(omitted).toBeGreaterThan(0);
    expect(first.envelope.errors.length).toBeGreaterThan(0);
    expect(first.envelope.errors[0]?.code).toBe("node_id_invalid");
    expect(first.envelope.errors.length + omitted).toBe(errors.length);
    expect(first.allErrors).toBe(errors);
    expect(JSON.stringify(first.envelope)).toBe(
      JSON.stringify(second.envelope),
    );
  });

  it("shortens messages on code-point boundaries", () => {
    const errors = [issue(0, "😀".repeat(5_000))];
    const projection = projectRejection("plan_x", errors);
    const message = projection.envelope.errors[0]?.message ?? "";

    expect(Array.from(message).length).toBeLessThanOrEqual(1_000);
    expect(message.endsWith("…")).toBe(true);
    expect(projection.allErrors).toBe(errors);
  });

  it("supports a control rejection with no plan id", () => {
    const projection = projectRejection(null, [issue(0)]);

    expect(projection.envelope.planId).toBeNull();
    expect(projection.envelope.errors).toHaveLength(1);
  });
});
