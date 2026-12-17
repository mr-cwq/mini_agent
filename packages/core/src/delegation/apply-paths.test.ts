import { describe, expect, it } from "vitest";
import {
  APPLY_ID_PATTERN,
  applyArtifactPaths,
  applyTreeRefName,
  createApplyId,
  createRollbackId,
  ROLLBACK_ID_PATTERN,
} from "./apply-paths.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";

describe("apply identity and artifact paths", () => {
  it("mints apply and rollback ids in the opaque ULID format", () => {
    expect(createApplyId()).toMatch(APPLY_ID_PATTERN);
    expect(createRollbackId()).toMatch(ROLLBACK_ID_PATTERN);
    const source = {
      now: () => 0,
      randomBytes: () => new Uint8Array(10),
    };
    expect(createApplyId(source)).toBe("apply_00000000000000000000000000");
    expect(createRollbackId(source)).toBe(
      "rollback_00000000000000000000000000",
    );
  });

  it("namespaces apply artifacts by plan, node, node attempt, and apply attempt", () => {
    const first = applyArtifactPaths({
      planId: PLAN_ID,
      nodeId: "impl",
      attempt: 2,
      applyAttempt: 1,
    });
    expect(first.directory).toBe(
      `.mini-agent/delegation/${PLAN_ID}/node-impl/attempt-2/apply-1`,
    );
    expect(first.patch).toBe(`${first.directory}/change.patch`);
    expect(first.manifest).toBe(`${first.directory}/apply-manifest.json`);
    expect(first.log).toBe(`${first.directory}/apply.log`);
    expect(first.conflict).toBe(`${first.directory}/conflict.json`);

    const retry = applyArtifactPaths({
      planId: PLAN_ID,
      nodeId: "impl",
      attempt: 2,
      applyAttempt: 2,
    });
    expect(retry.directory).not.toBe(first.directory);
    expect(retry.directory).toContain("/apply-2");
  });

  it("rejects unsafe apply identities", () => {
    expect(() =>
      applyArtifactPaths({
        planId: "../escape",
        nodeId: "impl",
        attempt: 1,
        applyAttempt: 1,
      }),
    ).toThrow();
    expect(() =>
      applyArtifactPaths({
        planId: PLAN_ID,
        nodeId: "Impl",
        attempt: 1,
        applyAttempt: 1,
      }),
    ).toThrow();
    expect(() =>
      applyArtifactPaths({
        planId: PLAN_ID,
        nodeId: "impl",
        attempt: 0,
        applyAttempt: 1,
      }),
    ).toThrow();
    expect(() =>
      applyArtifactPaths({
        planId: PLAN_ID,
        nodeId: "impl",
        attempt: 1,
        applyAttempt: 1.5,
      }),
    ).toThrow();
  });

  it("names deterministic private pre and post tree refs", () => {
    expect(applyTreeRefName(PLAN_ID, 1, "pre")).toBe(
      `refs/mini-agent/delegation/${PLAN_ID}/apply-1/pre`,
    );
    expect(applyTreeRefName(PLAN_ID, 2, "post")).toBe(
      `refs/mini-agent/delegation/${PLAN_ID}/apply-2/post`,
    );
    expect(() => applyTreeRefName("../escape", 1, "pre")).toThrow();
    expect(() => applyTreeRefName(PLAN_ID, 0, "pre")).toThrow();
  });
});
