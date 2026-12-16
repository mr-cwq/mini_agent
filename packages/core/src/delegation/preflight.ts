import type { RejectionIssue } from "./protocol.js";

/** Non-contract reason carried in `details`; ADR-0016 keeps one preflight code. */
export const WORKTREE_ISOLATION_UNAVAILABLE = "worktree_isolation_unavailable";

/**
 * Stage 1 implementers need a worktree; until isolation ships (#75) the whole
 * plan is rejected, never partially admitted. Read-only plans pass.
 */
export function preflightImplementers(
  nodes: readonly { id: string; type: string }[],
): RejectionIssue[] {
  const nodeIds = nodes
    .filter((node) => node.type === "implementer")
    .map((node) => node.id);
  if (nodeIds.length === 0) {
    return [];
  }

  return [
    {
      code: "isolation_unavailable",
      message:
        "Implementer nodes require worktree isolation, which is not available in this version.",
      details: { reason: WORKTREE_ISOLATION_UNAVAILABLE, nodeIds },
    },
  ];
}
