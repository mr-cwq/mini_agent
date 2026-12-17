import { execFile } from "node:child_process";
import { access, realpath } from "node:fs/promises";
import path from "node:path";
import type { NonGitImplementerPolicy } from "../config.js";
import { sameFilesystemPath } from "../workspace-path.js";
import type { RejectionIssue } from "./protocol.js";
import type { IsolationMode } from "./records.js";

/** What the workspace looks like to the implementer-isolation policy. */
export type RepositoryKind =
  "git-top-level" | "git-subdirectory" | "non-git" | "probe-failed";

export const ISOLATION_DISABLED_WARNING =
  "implementer isolation disabled: non-git workspace opt-in; changes are written directly and cannot be rolled back per node.";

export const NON_GIT_OPT_IN_SOURCE = "delegation.nonGitImplementers";

/** Non-contract reasons carried in `details`; ADR-0016 keeps one code. */
export const ISOLATION_REASONS = {
  worktreeUnavailable: "worktree_unavailable",
  gitSubdirectory: "git_subdirectory",
  probeFailed: "repository_probe_failed",
  nonGitWorkspace: "non_git_workspace",
  baselineUnborn: "baseline_unborn",
  baselineIncomplete: "baseline_incomplete",
  baselineUnsupported: "baseline_unsupported",
  worktreePathTooLong: "worktree_path_too_long",
} as const;

const GIT_PROBE_TIMEOUT_MS = 5_000;

/** Isolates the git probe so policy tests need no repository. */
export type RepositoryProbe = (
  workspaceRoot: string,
) => Promise<RepositoryKind>;

export interface PreflightPlanOptions {
  nodes: readonly { id: string; type: string }[];
  workspaceRoot: string;
  policy: NonGitImplementerPolicy;
  probe?: RepositoryProbe;
}

export type PreflightOutcome =
  | {
      ok: true;
      isolationMode: IsolationMode;
      /** The configuration that selected a non-default isolation mode. */
      isolationSource?: string;
      warnings: string[];
    }
  | { ok: false; issues: RejectionIssue[] };

/**
 * Decides whether the plan's implementers may run. Read-only plans need no
 * probe. Implementers require the workspace to be the root of a git repository
 * so the graph can capture a baseline and land worktrees; the caller captures
 * and validates the graph baseline before plan_started. A non-git workspace may
 * opt into serial, unisolated execution by config only.
 */
export async function preflightPlan(
  options: PreflightPlanOptions,
): Promise<PreflightOutcome> {
  const implementers = options.nodes
    .filter((node) => node.type === "implementer")
    .map((node) => node.id);
  if (implementers.length === 0) {
    return { ok: true, isolationMode: "none", warnings: [] };
  }

  const repository = await (options.probe ?? probeRepository)(
    options.workspaceRoot,
  );
  const reject = (reason: string, message: string): PreflightOutcome => ({
    ok: false,
    issues: [
      {
        code: "isolation_unavailable",
        message,
        details: { reason, nodeIds: implementers },
      },
    ],
  });

  switch (repository) {
    case "git-top-level":
      return { ok: true, isolationMode: "worktree", warnings: [] };
    case "git-subdirectory":
      return reject(
        ISOLATION_REASONS.gitSubdirectory,
        "Implementer nodes require the workspace to be the root of its git repository.",
      );
    case "probe-failed":
      return reject(
        ISOLATION_REASONS.probeFailed,
        "The repository could not be inspected, so implementer nodes are unavailable.",
      );
    case "non-git":
      return options.policy === "reject"
        ? reject(
            ISOLATION_REASONS.nonGitWorkspace,
            "Implementer nodes require isolation, which a non-git workspace cannot provide.",
          )
        : {
            ok: true,
            isolationMode: "serial-unisolated",
            isolationSource: NON_GIT_OPT_IN_SOURCE,
            warnings: [
              `${ISOLATION_DISABLED_WARNING} (config: ${NON_GIT_OPT_IN_SOURCE}=serial-unisolated)`,
            ],
          };
  }
}

/**
 * Runs an argv-only `git rev-parse`. A failed probe fails closed when the
 * workspace is inside any repository (including a subdirectory); with no
 * repository anywhere above it, the workspace is non-git.
 */
export async function probeRepository(
  workspaceRoot: string,
): Promise<RepositoryKind> {
  const toplevel = await gitTopLevel(workspaceRoot);
  if (toplevel === undefined) {
    return (await isInsideRepository(workspaceRoot))
      ? "probe-failed"
      : "non-git";
  }

  try {
    const [root, top] = await Promise.all([
      realpath(workspaceRoot),
      realpath(toplevel),
    ]);
    return sameFilesystemPath(root, top) ? "git-top-level" : "git-subdirectory";
  } catch {
    return "probe-failed";
  }
}

function gitTopLevel(workspaceRoot: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", workspaceRoot, "rev-parse", "--show-toplevel"],
      { timeout: GIT_PROBE_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => {
        const toplevel = stdout.trim();
        resolve(error || toplevel === "" ? undefined : toplevel);
      },
    );
  });
}

/** Looks for `.git` at the workspace and every ancestor. */
async function isInsideRepository(workspaceRoot: string): Promise<boolean> {
  let current = path.resolve(workspaceRoot);
  while (true) {
    try {
      await access(path.join(current, ".git"));
      return true;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return false;
      }
      current = parent;
    }
  }
}
