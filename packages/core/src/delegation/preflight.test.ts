import { describe, expect, it, vi } from "vitest";
import {
  ISOLATION_DISABLED_WARNING,
  NON_GIT_OPT_IN_SOURCE,
  preflightPlan,
  type RepositoryKind,
} from "./preflight.js";

const IMPLEMENTER = { id: "change", type: "implementer" };
const READ_ONLY = { id: "scan", type: "explore" };
const WORKSPACE = "/workspace";

function probeOf(kind: RepositoryKind) {
  const classify = vi.fn(async () => kind);
  return { probe: classify, classify };
}

function preflight(
  kind: RepositoryKind,
  options: {
    nodes?: readonly { id: string; type: string }[];
    policy?: "reject" | "serial-unisolated";
  } = {},
) {
  const harness = probeOf(kind);
  return {
    classify: harness.classify,
    result: preflightPlan({
      nodes: options.nodes ?? [READ_ONLY, IMPLEMENTER],
      workspaceRoot: WORKSPACE,
      policy: options.policy ?? "reject",
      probe: harness.probe,
    }),
  };
}

describe("preflightPlan", () => {
  it("allows a read-only plan without inspecting the repository", async () => {
    const { result, classify } = preflight("git-top-level", {
      nodes: [READ_ONLY],
    });

    await expect(result).resolves.toEqual({
      ok: true,
      isolationMode: "none",
      warnings: [],
    });
    expect(classify).not.toHaveBeenCalled();
  });

  it("rejects implementers in a git top-level workspace", async () => {
    const { result } = preflight("git-top-level");

    const outcome = await result;
    if (outcome.ok) {
      throw new Error("expected a rejection");
    }
    expect(outcome.issues).toHaveLength(1);
    expect(outcome.issues[0]).toMatchObject({
      code: "isolation_unavailable",
      details: {
        reason: "worktree_isolation_unavailable",
        nodeIds: ["change"],
      },
    });
  });

  it("rejects implementers in a git subdirectory", async () => {
    const { result } = preflight("git-subdirectory");

    const outcome = await result;
    if (outcome.ok) {
      throw new Error("expected a rejection");
    }
    expect(outcome.issues[0]).toMatchObject({
      code: "isolation_unavailable",
      details: { reason: "git_subdirectory", nodeIds: ["change"] },
    });
  });

  it("fails closed when the repository probe fails", async () => {
    const { result } = preflight("probe-failed");

    const outcome = await result;
    if (outcome.ok) {
      throw new Error("expected a rejection");
    }
    expect(outcome.issues[0]).toMatchObject({
      code: "isolation_unavailable",
      details: { reason: "repository_probe_failed" },
    });
  });

  it("rejects implementers in a non-git workspace by default", async () => {
    const { result } = preflight("non-git");

    const outcome = await result;
    if (outcome.ok) {
      throw new Error("expected a rejection");
    }
    expect(outcome.issues[0]).toMatchObject({
      code: "isolation_unavailable",
      details: { reason: "non_git_workspace", nodeIds: ["change"] },
    });
  });

  it("rejects a mixed plan whole when implementers are unavailable", async () => {
    const { result } = preflight("non-git", {
      nodes: [READ_ONLY, IMPLEMENTER, { id: "outline", type: "planner" }],
    });

    const outcome = await result;
    if (outcome.ok) {
      throw new Error("expected a rejection");
    }
    expect(outcome.issues[0]?.details?.nodeIds).toEqual(["change"]);
  });

  it("allows serial unisolated implementers on explicit opt-in", async () => {
    const { result } = preflight("non-git", { policy: "serial-unisolated" });

    await expect(result).resolves.toEqual({
      ok: true,
      isolationMode: "serial-unisolated",
      isolationSource: NON_GIT_OPT_IN_SOURCE,
      warnings: [
        `${ISOLATION_DISABLED_WARNING} (config: ${NON_GIT_OPT_IN_SOURCE}=serial-unisolated)`,
      ],
    });
  });

  it("never opts into unisolated execution for a git workspace", async () => {
    const { result } = preflight("git-top-level", {
      policy: "serial-unisolated",
    });

    const outcome = await result;
    if (outcome.ok) {
      throw new Error("expected a rejection");
    }
    expect(outcome.issues[0]).toMatchObject({
      details: { reason: "worktree_isolation_unavailable" },
    });
  });
});
