import { describe, expect, it } from "vitest";
import { preflightImplementers } from "./preflight.js";

describe("preflightImplementers", () => {
  it("rejects a plan that contains implementer nodes", () => {
    const issues = preflightImplementers([
      { id: "scan", type: "explore" },
      { id: "change", type: "implementer" },
      { id: "review", type: "reviewer" },
    ]);

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      code: "isolation_unavailable",
      details: {
        reason: "worktree_isolation_unavailable",
        nodeIds: ["change"],
      },
    });
    expect(issues[0]?.message).toContain("isolation");
  });

  it("allows a read-only plan", () => {
    expect(
      preflightImplementers([
        { id: "scan", type: "explore" },
        { id: "review", type: "reviewer" },
        { id: "outline", type: "planner" },
      ]),
    ).toEqual([]);
  });
});
