import { describe, expect, it } from "vitest";
import {
  type AcceptedPlan,
  createAcceptedPlan,
  GraphState,
} from "./graph-state.js";

function acceptedPlan() {
  return createAcceptedPlan({
    planId: "plan_x",
    nodes: [
      { id: "a", type: "explore", prompt: "A", dependsOn: [] },
      { id: "b", type: "implementer", prompt: "B", dependsOn: ["a"] },
      { id: "c", type: "reviewer", prompt: "C", dependsOn: ["b"] },
    ],
  });
}

function branchingPlan() {
  return createAcceptedPlan({
    planId: "plan_x",
    nodes: [
      { id: "a", type: "explore", prompt: "A", dependsOn: [] },
      { id: "b", type: "reviewer", prompt: "B", dependsOn: ["a"] },
      { id: "c", type: "reviewer", prompt: "C", dependsOn: ["b"] },
      { id: "d", type: "explore", prompt: "D", dependsOn: [] },
    ],
  });
}

describe("accepted plan", () => {
  it("is deeply immutable", () => {
    const plan = acceptedPlan();

    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.nodes)).toBe(true);
    expect(Object.isFrozen(plan.nodes[0])).toBe(true);
    expect(Object.isFrozen(plan.nodes[0]?.dependsOn)).toBe(true);

    const first = plan.nodes[0];
    expect(first).toBeDefined();
    if (!first) {
      throw new Error("Expected an accepted node.");
    }

    expect(Reflect.set(first, "prompt", "changed")).toBe(false);
    expect(first.prompt).toBe("A");
  });

  it("requires a frozen accepted plan", () => {
    const mutable: AcceptedPlan = {
      planId: "plan_x",
      nodes: [
        { id: "a", type: "explore", prompt: "A", dependsOn: [], index: 0 },
      ],
    };

    expect(() => new GraphState(mutable)).toThrow();
  });

  it("rejects an empty plan and duplicate node ids", () => {
    expect(() => createAcceptedPlan({ planId: "plan_x", nodes: [] })).toThrow();
    expect(() =>
      createAcceptedPlan({
        planId: "plan_x",
        nodes: [
          { id: "a", type: "explore", prompt: "A", dependsOn: [] },
          { id: "a", type: "explore", prompt: "B", dependsOn: [] },
        ],
      }),
    ).toThrow();
  });
});

describe("GraphState initial state", () => {
  it("starts every node pending in plan order", () => {
    const state = new GraphState(acceptedPlan());

    expect(state.status).toBe("running");
    expect(state.nodes.map((node) => node.id)).toEqual(["a", "b", "c"]);
    expect(state.nodes.map((node) => node.status)).toEqual([
      "pending",
      "pending",
      "pending",
    ]);
    expect(state.nodes.map((node) => node.applyStatus)).toEqual([
      "not_applicable",
      "not_applicable",
      "not_applicable",
    ]);
  });

  it("counts every node and apply status", () => {
    const state = new GraphState(acceptedPlan());

    expect(state.counts()).toEqual({
      total: 3,
      nodes: {
        pending: 3,
        ready: 0,
        running: 0,
        completed: 0,
        failed: 0,
        blocked: 0,
        cancelled: 0,
        budget_exceeded: 0,
        interrupted: 0,
      },
      apply: {
        not_applicable: 3,
        pending: 0,
        running: 0,
        applied: 0,
        conflict: 0,
        failed: 0,
        skipped: 0,
      },
    });
  });

  it("uses pending applies for implementers when apply mode is pending", () => {
    const state = new GraphState(acceptedPlan(), { applyMode: "pending" });

    expect(state.nodes.map((node) => node.applyStatus)).toEqual([
      "not_applicable",
      "pending",
      "not_applicable",
    ]);
  });
});

describe("readiness", () => {
  it("marks independent roots ready in plan order", () => {
    const state = new GraphState(
      createAcceptedPlan({
        planId: "plan_x",
        nodes: [
          { id: "first", type: "explore", prompt: "A", dependsOn: [] },
          { id: "second", type: "explore", prompt: "B", dependsOn: [] },
        ],
      }),
    );

    expect(state.refreshReadiness()).toEqual(["first", "second"]);
    expect(state.readyNodes().map((node) => node.id)).toEqual([
      "first",
      "second",
    ]);
  });

  it("waits for every dependency to complete", () => {
    const state = new GraphState(acceptedPlan());

    expect(state.refreshReadiness()).toEqual(["a"]);
    state.startNode("a");
    state.finishNode("a", "completed");

    expect(state.refreshReadiness()).toEqual(["b"]);
    expect(state.readyNodes().map((node) => node.id)).toEqual(["b"]);
  });

  it("lets dependents proceed after an unisolated implementer completes", () => {
    const state = new GraphState(acceptedPlan());

    state.refreshReadiness();
    state.startNode("a");
    state.finishNode("a", "completed");
    expect(state.refreshReadiness()).toEqual(["b"]);

    state.startNode("b");
    state.finishNode("b", "completed");
    expect(state.node("b").applyStatus).toBe("not_applicable");
    expect(state.refreshReadiness()).toEqual(["c"]);
  });

  it("waits for an implementer dependency's apply", () => {
    const state = new GraphState(
      createAcceptedPlan({
        planId: "plan_x",
        nodes: [
          { id: "build", type: "implementer", prompt: "A", dependsOn: [] },
          { id: "review", type: "reviewer", prompt: "B", dependsOn: ["build"] },
        ],
      }),
      { applyMode: "pending" },
    );

    expect(state.refreshReadiness()).toEqual(["build"]);
    state.startNode("build");
    state.finishNode("build", "completed");

    expect(state.refreshReadiness()).toEqual([]);
    state.startApply("build");
    state.finishApply("build", { status: "applied" });

    expect(state.refreshReadiness()).toEqual(["review"]);
  });
});

describe("blocked propagation", () => {
  it("blocks direct and transitive dependents while independent work stays ready", () => {
    const state = new GraphState(branchingPlan());
    expect(state.refreshReadiness()).toEqual(["a", "d"]);
    state.startNode("a");

    const blocked = state.finishNode("a", "failed");

    expect(blocked).toEqual(["b", "c"]);
    expect(state.node("b")).toMatchObject({
      status: "blocked",
      blockedBy: ["a"],
    });
    expect(state.node("c")).toMatchObject({
      status: "blocked",
      blockedBy: ["b"],
    });
    expect(state.node("d").status).toBe("ready");
    expect(state.readyNodes().map((node) => node.id)).toEqual(["d"]);
  });

  it("blocks dependents when a node exhausts its budget", () => {
    const state = new GraphState(branchingPlan());
    state.refreshReadiness();
    state.startNode("a");

    expect(state.finishNode("a", "budget_exceeded")).toEqual(["b", "c"]);
  });

  it("cancels dependents through the graph sweep instead of blocking them", () => {
    const state = new GraphState(branchingPlan());
    state.refreshReadiness();
    state.startNode("a");

    expect(state.requestCancellation()).toBe(true);
    expect(state.cancelNonTerminal()).toEqual(["a", "b", "c", "d"]);
    expect(state.node("b").status).toBe("cancelled");
    expect(state.node("b").blockedBy).toBeUndefined();
  });

  it("uses node_cancelled for a never-started implementer apply", () => {
    const state = new GraphState(
      createAcceptedPlan({
        planId: "plan_x",
        nodes: [
          { id: "build", type: "implementer", prompt: "A", dependsOn: [] },
          { id: "review", type: "reviewer", prompt: "B", dependsOn: ["build"] },
        ],
      }),
      { applyMode: "pending" },
    );
    state.refreshReadiness();

    expect(state.requestCancellation()).toBe(true);
    expect(state.cancelNonTerminal()).toEqual(["build", "review"]);
    expect(state.node("build")).toMatchObject({
      applyStatus: "skipped",
      applyReason: "node_cancelled",
    });
  });

  it("fails a ready node before start and blocks dependents", () => {
    const state = new GraphState(
      createAcceptedPlan({
        planId: "plan_x",
        nodes: [
          { id: "a", type: "explore", prompt: "A", dependsOn: [] },
          { id: "b", type: "reviewer", prompt: "B", dependsOn: ["a"] },
        ],
      }),
    );
    state.refreshReadiness();

    expect(state.failReadyNode("a")).toEqual(["b"]);
    expect(state.node("a").status).toBe("failed");
    expect(state.node("b").status).toBe("blocked");
  });

  it("blocks dependents when an apply fails", () => {
    const state = new GraphState(
      createAcceptedPlan({
        planId: "plan_x",
        nodes: [
          { id: "build", type: "implementer", prompt: "A", dependsOn: [] },
          { id: "review", type: "reviewer", prompt: "B", dependsOn: ["build"] },
        ],
      }),
      { applyMode: "pending" },
    );
    state.refreshReadiness();
    state.startNode("build");
    state.finishNode("build", "completed");
    state.startApply("build");

    expect(state.finishApply("build", { status: "failed" })).toEqual([
      "review",
    ]);
    expect(state.node("review").status).toBe("blocked");
  });

  it("blocks dependents when approval is denied before the apply starts", () => {
    const state = new GraphState(
      createAcceptedPlan({
        planId: "plan_x",
        nodes: [
          { id: "build", type: "implementer", prompt: "A", dependsOn: [] },
          { id: "review", type: "reviewer", prompt: "B", dependsOn: ["build"] },
        ],
      }),
      { applyMode: "pending" },
    );
    state.refreshReadiness();
    state.startNode("build");
    state.finishNode("build", "completed");

    expect(state.skipApply("build", "approval_denied")).toEqual(["review"]);
    expect(state.node("review").status).toBe("blocked");
  });

  it("blocks dependents when a completed implementer fails to apply", () => {
    const state = new GraphState(
      createAcceptedPlan({
        planId: "plan_x",
        nodes: [
          { id: "build", type: "implementer", prompt: "A", dependsOn: [] },
          { id: "review", type: "reviewer", prompt: "B", dependsOn: ["build"] },
        ],
      }),
      { applyMode: "pending" },
    );
    state.refreshReadiness();
    state.startNode("build");
    state.finishNode("build", "completed");
    state.startApply("build");

    expect(state.finishApply("build", { status: "conflict" })).toEqual([
      "review",
    ]);
    expect(state.node("review")).toMatchObject({
      status: "blocked",
      blockedBy: ["build"],
    });
  });
});

describe("cancellation", () => {
  it("cancels pending and running work, then finalizes cancelled", () => {
    const state = new GraphState(branchingPlan());
    state.refreshReadiness();
    state.startNode("a");

    expect(state.requestCancellation()).toBe(true);
    expect(state.cancelNonTerminal()).toEqual(["a", "b", "c", "d"]);
    expect(state.node("a").status).toBe("cancelled");
    expect(state.node("d").status).toBe("cancelled");
    expect(state.isFinalizable()).toBe(true);
    expect(state.finalize()).toBe("cancelled");
  });

  it("does not relabel a settled graph", () => {
    const state = new GraphState(
      createAcceptedPlan({
        planId: "plan_x",
        nodes: [
          { id: "a", type: "explore", prompt: "A", dependsOn: [] },
          { id: "b", type: "explore", prompt: "B", dependsOn: [] },
        ],
      }),
    );
    state.refreshReadiness();
    state.startNode("a");
    state.finishNode("a", "completed");
    state.startNode("b");
    state.finishNode("b", "completed");

    expect(state.requestCancellation()).toBe(false);
    expect(state.finalize()).toBe("completed");
  });

  it("preserves completed work and skips a pending apply", () => {
    const state = new GraphState(
      createAcceptedPlan({
        planId: "plan_x",
        nodes: [
          { id: "build", type: "implementer", prompt: "A", dependsOn: [] },
          { id: "review", type: "reviewer", prompt: "B", dependsOn: ["build"] },
        ],
      }),
      { applyMode: "pending" },
    );
    state.refreshReadiness();
    state.startNode("build");
    state.finishNode("build", "completed");

    expect(state.requestCancellation()).toBe(true);
    expect(state.cancelNonTerminal()).toEqual(["review"]);
    expect(state.node("build").status).toBe("completed");
    expect(state.node("build")).toMatchObject({
      applyStatus: "skipped",
      applyReason: "graph_cancelled",
    });
    expect(state.finalize()).toBe("cancelled");
  });

  it("refuses new node and apply starts after cancellation", () => {
    const state = new GraphState(branchingPlan());
    state.refreshReadiness();
    expect(state.requestCancellation()).toBe(true);

    expect(state.refreshReadiness()).toEqual([]);
    expect(() => state.startNode("a")).toThrow();

    const applyState = new GraphState(
      createAcceptedPlan({
        planId: "plan_x",
        nodes: [
          { id: "build", type: "implementer", prompt: "A", dependsOn: [] },
        ],
      }),
      { applyMode: "pending" },
    );
    applyState.refreshReadiness();
    applyState.startNode("build");
    applyState.finishNode("build", "completed");
    expect(applyState.requestCancellation()).toBe(true);

    expect(() => applyState.startApply("build")).toThrow();
  });

  it("lets a running apply settle before finalizing cancelled", () => {
    const state = new GraphState(
      createAcceptedPlan({
        planId: "plan_x",
        nodes: [
          { id: "build", type: "implementer", prompt: "A", dependsOn: [] },
          { id: "review", type: "reviewer", prompt: "B", dependsOn: ["build"] },
        ],
      }),
      { applyMode: "pending" },
    );
    state.refreshReadiness();
    state.startNode("build");
    state.finishNode("build", "completed");
    state.startApply("build");

    expect(state.requestCancellation()).toBe(true);
    expect(state.cancelNonTerminal()).toEqual(["review"]);
    expect(state.isFinalizable()).toBe(false);

    state.finishApply("build", { status: "applied" });
    expect(state.isFinalizable()).toBe(true);
    expect(state.finalize()).toBe("cancelled");
  });
});

describe("finalization", () => {
  function twoRoots() {
    return createAcceptedPlan({
      planId: "plan_x",
      nodes: [
        { id: "a", type: "explore", prompt: "A", dependsOn: [] },
        { id: "b", type: "explore", prompt: "B", dependsOn: [] },
      ],
    });
  }

  function buildAndReview() {
    return createAcceptedPlan({
      planId: "plan_x",
      nodes: [
        { id: "build", type: "implementer", prompt: "A", dependsOn: [] },
        { id: "review", type: "reviewer", prompt: "B", dependsOn: ["build"] },
      ],
    });
  }

  it("finalizes completed when every node and apply succeeded", () => {
    const state = new GraphState(twoRoots());
    state.refreshReadiness();
    state.startNode("a");
    state.finishNode("a", "completed");
    state.startNode("b");
    state.finishNode("b", "completed");

    expect(state.isFinalizable()).toBe(true);
    expect(state.finalize()).toBe("completed");
    expect(state.finalized).toBe(true);
    expect(() => state.startNode("a")).toThrow();
  });

  it("finalizes partial when some work completed and some failed", () => {
    const state = new GraphState(twoRoots());
    state.refreshReadiness();
    state.startNode("a");
    state.finishNode("a", "completed");
    state.startNode("b");
    state.finishNode("b", "failed");

    expect(state.finalize()).toBe("partial");
  });

  it("finalizes failed when no node completed", () => {
    const state = new GraphState(twoRoots());
    state.refreshReadiness();
    state.startNode("a");
    state.finishNode("a", "failed");
    state.startNode("b");
    state.finishNode("b", "failed");

    expect(state.finalize()).toBe("failed");
  });

  it("finalizes failed when every node failed or was blocked", () => {
    const state = new GraphState(
      createAcceptedPlan({
        planId: "plan_x",
        nodes: [
          { id: "a", type: "explore", prompt: "A", dependsOn: [] },
          { id: "b", type: "reviewer", prompt: "B", dependsOn: ["a"] },
          { id: "c", type: "explore", prompt: "C", dependsOn: [] },
        ],
      }),
    );
    state.refreshReadiness();
    state.startNode("a");
    state.finishNode("a", "failed");
    state.startNode("c");
    state.finishNode("c", "budget_exceeded");

    expect(state.node("b").status).toBe("blocked");
    expect(state.finalize()).toBe("failed");
  });

  it("finalizes cancelled when cancellation wins over a failure", () => {
    const state = new GraphState(branchingPlan());
    state.refreshReadiness();
    state.startNode("a");
    state.finishNode("a", "failed");
    expect(state.node("d").status).toBe("ready");

    expect(state.requestCancellation()).toBe(true);
    expect(state.cancelNonTerminal()).toEqual(["d"]);
    expect(state.node("a").status).toBe("failed");
    expect(state.finalize()).toBe("cancelled");
  });

  it("treats an empty-patch skip as a successful apply", () => {
    const state = new GraphState(buildAndReview(), { applyMode: "pending" });
    state.refreshReadiness();
    state.startNode("build");
    state.finishNode("build", "completed");
    expect(state.skipApply("build", "empty_patch")).toEqual([]);
    state.refreshReadiness();
    state.startNode("review");
    state.finishNode("review", "completed");

    expect(state.finalize()).toBe("completed");
  });

  it("finalizes partial when a completed implementer's apply conflicts", () => {
    const state = new GraphState(buildAndReview(), { applyMode: "pending" });
    state.refreshReadiness();
    state.startNode("build");
    state.finishNode("build", "completed");
    state.startApply("build");
    state.finishApply("build", { status: "conflict" });

    expect(state.node("review").status).toBe("blocked");
    expect(state.finalize()).toBe("partial");
  });

  it("is not finalizable while work or an apply is pending", () => {
    const state = new GraphState(twoRoots());
    state.refreshReadiness();
    expect(state.isFinalizable()).toBe(false);
    expect(() => state.finalize()).toThrow();

    state.startNode("a");
    expect(state.isFinalizable()).toBe(false);
    state.finishNode("a", "completed");
    expect(state.isFinalizable()).toBe(false);

    state.startNode("b");
    state.finishNode("b", "completed");
    expect(state.isFinalizable()).toBe(true);
  });

  it("counts statuses after completion and conflict", () => {
    const completed = new GraphState(twoRoots());
    completed.refreshReadiness();
    completed.startNode("a");
    completed.finishNode("a", "completed");
    completed.startNode("b");
    completed.finishNode("b", "completed");
    completed.finalize();

    expect(completed.counts().nodes.completed).toBe(2);
    expect(completed.counts().apply.not_applicable).toBe(2);
    expect(completed.counts().total).toBe(2);

    const conflict = new GraphState(buildAndReview(), {
      applyMode: "pending",
    });
    conflict.refreshReadiness();
    conflict.startNode("build");
    conflict.finishNode("build", "completed");
    conflict.startApply("build");
    conflict.finishApply("build", { status: "conflict" });
    conflict.finalize();

    expect(conflict.counts().nodes).toMatchObject({
      completed: 1,
      blocked: 1,
    });
    expect(conflict.counts().apply).toMatchObject({
      conflict: 1,
      not_applicable: 1,
    });
  });
});

describe("graph budget exhaustion", () => {
  it("marks every pending and ready node budget_exceeded without blocking", () => {
    const state = new GraphState(branchingPlan());
    expect(state.refreshReadiness()).toEqual(["a", "d"]);

    expect(
      state.markUnstartedBudgetExceeded("tokens").map((entry) => entry.id),
    ).toEqual(["a", "b", "c", "d"]);

    for (const id of ["a", "b", "c", "d"]) {
      expect(state.node(id)).toMatchObject({
        status: "budget_exceeded",
        applyStatus: "not_applicable",
        reason: "graph_tokens",
      });
      expect(state.node(id).blockedBy).toBeUndefined();
    }
    expect(state.isFinalizable()).toBe(true);
    expect(state.finalize()).toBe("failed");
    expect(state.counts().nodes.budget_exceeded).toBe(4);
  });

  it("uses the time reason for time exhaustion", () => {
    const state = new GraphState(branchingPlan());
    state.refreshReadiness();

    expect(
      state.markUnstartedBudgetExceeded("time").map((entry) => entry.id),
    ).toEqual(["a", "b", "c", "d"]);
    expect(state.node("a").reason).toBe("graph_time");
  });

  it("preserves completed work so finalization stays partial", () => {
    const state = new GraphState(
      createAcceptedPlan({
        planId: "plan_x",
        nodes: [
          { id: "a", type: "explore", prompt: "A", dependsOn: [] },
          { id: "b", type: "explore", prompt: "B", dependsOn: [] },
        ],
      }),
    );
    state.refreshReadiness();
    state.startNode("a");
    state.finishNode("a", "completed");

    expect(
      state.markUnstartedBudgetExceeded("tokens").map((entry) => entry.id),
    ).toEqual(["b"]);
    expect(state.node("a").status).toBe("completed");
    expect(state.finalize()).toBe("partial");
  });

  it("leaves a running node and its status untouched", () => {
    const state = new GraphState(branchingPlan());
    state.refreshReadiness();
    state.startNode("a");

    expect(
      state.markUnstartedBudgetExceeded("time").map((entry) => entry.id),
    ).toEqual(["b", "c", "d"]);
    expect(state.node("a").status).toBe("running");
    expect(state.isFinalizable()).toBe(false);
  });

  it("clears an owed implementer apply to not_applicable", () => {
    const state = new GraphState(
      createAcceptedPlan({
        planId: "plan_x",
        nodes: [
          { id: "build", type: "implementer", prompt: "A", dependsOn: [] },
          { id: "review", type: "reviewer", prompt: "B", dependsOn: ["build"] },
        ],
      }),
      { applyMode: "pending" },
    );
    state.refreshReadiness();

    expect(
      state.markUnstartedBudgetExceeded("tokens").map((entry) => entry.id),
    ).toEqual(["build", "review"]);
    expect(state.node("build")).toMatchObject({
      status: "budget_exceeded",
      applyStatus: "not_applicable",
    });
    expect(state.node("build").applyReason).toBeUndefined();
  });
});

describe("GraphState seeding", () => {
  function seededPlan() {
    return createAcceptedPlan({
      planId: "plan_x",
      nodes: [
        { id: "a", type: "explore", prompt: "A", dependsOn: [] },
        { id: "b", type: "reviewer", prompt: "B", dependsOn: ["a"] },
        { id: "c", type: "explore", prompt: "C", dependsOn: ["b", "d"] },
        { id: "d", type: "explore", prompt: "D", dependsOn: [] },
        { id: "e", type: "reviewer", prompt: "E", dependsOn: ["d"] },
      ],
    });
  }

  it("keeps terminal seeds, advances interrupted attempts, and blocks dependents", () => {
    const state = new GraphState(seededPlan(), {
      seed: {
        nodes: [
          { id: "a", status: "completed", attempt: 1 },
          { id: "b", status: "interrupted", attempt: 2 },
          { id: "d", status: "failed", attempt: 1 },
        ],
      },
    });

    expect(state.node("a").status).toBe("completed");
    expect(state.attemptOf("a")).toBe(1);
    expect(state.node("b").status).toBe("pending");
    expect(state.attemptOf("b")).toBe(3);
    expect(state.node("c").status).toBe("blocked");
    expect(state.node("c").blockedBy).toEqual(["d"]);
    expect(state.node("d").status).toBe("failed");
    expect(state.node("e").status).toBe("blocked");
    expect(state.node("e").blockedBy).toEqual(["d"]);

    expect(state.refreshReadiness()).toEqual(["b"]);
    state.startNode("b");
    expect(state.attemptOf("b")).toBe(3);
  });

  it("gives never-started interrupted nodes attempt 1", () => {
    const state = new GraphState(seededPlan(), {
      seed: {
        nodes: [{ id: "b", status: "interrupted", attempt: null }],
      },
    });

    expect(state.node("b").status).toBe("pending");
    expect(state.attemptOf("b")).toBe(1);
  });

  it("keeps started interrupted nodes on a cancel seed and sweeps the rest", () => {
    const state = new GraphState(seededPlan(), {
      seed: {
        nodes: [
          { id: "a", status: "completed", attempt: 1 },
          { id: "b", status: "interrupted", attempt: 2 },
        ],
        cancellationEffective: true,
      },
    });

    expect(state.node("b").status).toBe("interrupted");
    expect(state.attemptOf("b")).toBe(2);
    expect(state.refreshReadiness()).toEqual([]);
    expect(state.cancelNonTerminal()).toEqual(["c", "d", "e"]);
    expect(state.node("b").status).toBe("interrupted");
    expect(state.isFinalizable()).toBe(true);
    expect(state.finalize()).toBe("cancelled");
    expect(state.counts().nodes).toMatchObject({
      completed: 1,
      interrupted: 1,
      cancelled: 3,
    });
  });

  it("skips owed applies on terminal and preserved-interrupted seeds", () => {
    const plan = createAcceptedPlan({
      planId: "plan_x",
      nodes: [
        { id: "failed", type: "implementer", prompt: "F", dependsOn: [] },
        { id: "cancelled", type: "implementer", prompt: "C", dependsOn: [] },
        { id: "budget", type: "implementer", prompt: "B", dependsOn: [] },
        { id: "blocked", type: "implementer", prompt: "L", dependsOn: [] },
        { id: "interrupted", type: "implementer", prompt: "I", dependsOn: [] },
      ],
    });
    const state = new GraphState(plan, {
      applyMode: "pending",
      seed: {
        nodes: [
          { id: "failed", status: "failed", attempt: 1 },
          { id: "cancelled", status: "cancelled", attempt: 1 },
          { id: "budget", status: "budget_exceeded", attempt: 1 },
          { id: "blocked", status: "blocked", attempt: 1, blockedBy: [] },
          { id: "interrupted", status: "interrupted", attempt: 1 },
        ],
        cancellationEffective: true,
      },
    });

    expect(state.node("failed")).toMatchObject({
      applyStatus: "skipped",
      applyReason: "node_failed",
    });
    expect(state.node("cancelled")).toMatchObject({
      applyStatus: "skipped",
      applyReason: "node_cancelled",
    });
    expect(state.node("budget")).toMatchObject({
      applyStatus: "skipped",
      applyReason: "node_budget_exceeded",
    });
    expect(state.node("blocked")).toMatchObject({
      applyStatus: "skipped",
      applyReason: "node_blocked",
    });
    expect(state.node("interrupted")).toMatchObject({
      status: "interrupted",
      applyStatus: "skipped",
      applyReason: "node_interrupted",
    });
  });

  it("rejects malformed or unknown seeds", () => {
    expect(
      () =>
        new GraphState(seededPlan(), {
          seed: { nodes: [{ id: "missing", status: "completed", attempt: 1 }] },
        }),
    ).toThrow();
    expect(
      () =>
        new GraphState(seededPlan(), {
          seed: {
            nodes: [
              { id: "a", status: "completed", attempt: 1 },
              { id: "a", status: "failed", attempt: 1 },
            ],
          },
        }),
    ).toThrow();
    expect(
      () =>
        new GraphState(seededPlan(), {
          seed: {
            nodes: [{ id: "a", status: "pending" as never, attempt: null }],
          },
        }),
    ).toThrow();
    expect(
      () =>
        new GraphState(seededPlan(), {
          seed: { nodes: [{ id: "a", status: "failed", attempt: 0 }] },
        }),
    ).toThrow();
  });
});

describe("forbidden transitions", () => {
  it("rejects starting or finishing a node out of order", () => {
    const state = new GraphState(
      createAcceptedPlan({
        planId: "plan_x",
        nodes: [{ id: "a", type: "explore", prompt: "A", dependsOn: [] }],
      }),
    );

    expect(() => state.startNode("a")).toThrow();
    expect(() => state.finishNode("a", "completed")).toThrow();

    state.refreshReadiness();
    state.startNode("a");
    expect(() => state.startNode("a")).toThrow();
    expect(() => state.finishNode("a", "interrupted" as never)).toThrow();
    state.finishNode("a", "completed");
    expect(() => state.finishNode("a", "completed")).toThrow();
  });

  it("rejects apply transitions out of order", () => {
    const state = new GraphState(
      createAcceptedPlan({
        planId: "plan_x",
        nodes: [
          { id: "build", type: "implementer", prompt: "A", dependsOn: [] },
        ],
      }),
      { applyMode: "pending" },
    );
    state.refreshReadiness();
    state.startNode("build");

    expect(() => state.startApply("build")).toThrow();
    expect(() => state.skipApply("build", "empty_patch")).toThrow();
    state.finishNode("build", "completed");
    expect(() => state.finishApply("build", { status: "applied" })).toThrow();

    state.startApply("build");
    expect(() => state.startApply("build")).toThrow();
    expect(() => state.skipApply("build", "empty_patch")).toThrow();
    state.finishApply("build", { status: "applied" });
    expect(() => state.finishApply("build", { status: "applied" })).toThrow();
  });

  it("rejects transitions and a second finalization after the graph is terminal", () => {
    const state = new GraphState(
      createAcceptedPlan({
        planId: "plan_x",
        nodes: [{ id: "a", type: "explore", prompt: "A", dependsOn: [] }],
      }),
    );
    state.refreshReadiness();
    state.startNode("a");
    state.finishNode("a", "completed");
    state.finalize();

    expect(() => state.startNode("a")).toThrow();
    expect(() => state.finishNode("a", "completed")).toThrow();
    expect(() => state.startApply("a")).toThrow();
    expect(() => state.finishApply("a", { status: "applied" })).toThrow();
    expect(() => state.cancelNonTerminal()).toThrow();
    expect(() => state.finalize()).toThrow();
    expect(state.requestCancellation()).toBe(false);
  });

  it("requires a cancellation request before a sweep", () => {
    const state = new GraphState(
      createAcceptedPlan({
        planId: "plan_x",
        nodes: [{ id: "a", type: "explore", prompt: "A", dependsOn: [] }],
      }),
    );

    expect(() => state.cancelNonTerminal()).toThrow();
  });
});
