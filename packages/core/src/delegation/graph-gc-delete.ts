import { realpath, rm } from "node:fs/promises";
import { ConfigError } from "../errors.js";
import type { RunLockGuard } from "../run-lock.js";
import { removeBaselineRef } from "./baseline.js";
import {
  buildGraphGcReport,
  type GraphGcDeleted,
  type GraphGcInspectOptions,
  type GraphGcPlanInventory,
  type GraphGcReport,
  listGraphGcPlanPrivateRefs,
  PRIVATE_DELEGATION_REF_PREFIX,
  resolveGraphGcPath,
} from "./graph-gc.js";
import { errorMessage } from "./isolation-fs.js";
import {
  assertSafePlanId,
  isSafePrivateDelegationRef,
} from "./isolation-paths.js";

export type GraphGcApplyFailureCode = "run_lock_lost" | "gc_incomplete";

export interface GraphGcApplyFailure {
  readonly code: GraphGcApplyFailureCode;
  readonly message: string;
}

export interface GraphGcApplyResult {
  readonly report: GraphGcReport;
  readonly failure?: GraphGcApplyFailure;
}

export interface ApplyGraphGcOptions extends GraphGcInspectOptions {
  /** Run lock held by the caller for the whole mutation. */
  readonly lock?: RunLockGuard;
  /** Test seam for archive directory removal; defaults to recursive rm. */
  readonly removeDirectory?: (absolutePath: string) => Promise<void>;
  /** Test seam for private ref deletion; defaults to removeBaselineRef. */
  readonly removeRef?: (
    workspaceRoot: string,
    refName: string,
  ) => Promise<void>;
}

const LOCK_LOST_MESSAGE = "The workspace Run lock was lost during Graph GC.";

/**
 * Applies Graph GC deletions for eligible plans selected by `--plan` or
 * `--older-than`. Session files are never written, preserved worktrees are
 * retained, and each item is best-effort and idempotent. The caller must hold
 * the workspace Run lock; lock loss stops all further deletion.
 */
export async function applyGraphGc(
  options: ApplyGraphGcOptions,
): Promise<GraphGcApplyResult> {
  if (options.planId === undefined && options.olderThanDays === undefined) {
    throw new ConfigError(
      "graph gc --apply requires --plan <planId> or --older-than <days>.",
    );
  }
  let workspaceRoot: string;
  try {
    workspaceRoot = await realpath(options.workspaceRoot);
  } catch (error) {
    throw new Error(
      `Workspace cannot be resolved for Graph GC: ${errorMessage(error)}`,
    );
  }

  const baseReport = await buildGraphGcReport({
    workspaceRoot,
    sessionPaths: options.sessionPaths,
    ...(options.session !== undefined ? { session: options.session } : {}),
    ...(options.planId !== undefined ? { planId: options.planId } : {}),
    ...(options.olderThanDays !== undefined
      ? { olderThanDays: options.olderThanDays }
      : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });

  const removeDirectory =
    options.removeDirectory ??
    (async (absolutePath: string): Promise<void> => {
      await rm(absolutePath, { recursive: true, force: true });
    });
  const removeRef =
    options.removeRef ??
    ((root: string, refName: string): Promise<void> =>
      removeBaselineRef(root, refName));

  const deleted: GraphGcDeleted = {
    plans: [],
    archiveDirectories: [],
    privateRefs: [],
  };
  const errors: string[] = [];
  let lockLost = false;

  const verifyLock = async (): Promise<boolean> => {
    if (options.lock === undefined) {
      return true;
    }
    try {
      return await options.lock.verify();
    } catch {
      return false;
    }
  };
  const noteLockLost = (): void => {
    if (!lockLost) {
      lockLost = true;
      errors.push(LOCK_LOST_MESSAGE);
    }
  };
  const recordDeleted = (
    planId: string,
    kind: "archiveDirectories" | "privateRefs",
    value: string,
  ): void => {
    if (!deleted.plans.includes(planId)) {
      deleted.plans.push(planId);
    }
    deleted[kind].push(value);
  };

  for (const plan of baseReport.plans) {
    if (!plan.eligible) {
      continue;
    }
    if (!(await verifyLock())) {
      noteLockLost();
      break;
    }
    const stopped = await applyPlan({
      workspaceRoot,
      plan,
      errors,
      removeDirectory,
      removeRef,
      verifyLock,
      noteLockLost,
      recordDeleted,
    });
    if (stopped) {
      break;
    }
  }

  const failure: GraphGcApplyFailure | undefined = lockLost
    ? { code: "run_lock_lost", message: LOCK_LOST_MESSAGE }
    : errors.length > 0
      ? {
          code: "gc_incomplete",
          message: `Graph GC completed with ${errors.length} error(s); see report.errors.`,
        }
      : undefined;

  const report: GraphGcReport = {
    ...baseReport,
    applied: true,
    deleted,
    ...(errors.length > 0 ? { errors } : {}),
  };
  return failure === undefined ? { report } : { report, failure };
}

async function applyPlan(input: {
  readonly workspaceRoot: string;
  readonly plan: GraphGcPlanInventory;
  readonly errors: string[];
  readonly removeDirectory: (absolutePath: string) => Promise<void>;
  readonly removeRef: (root: string, refName: string) => Promise<void>;
  readonly verifyLock: () => Promise<boolean>;
  readonly noteLockLost: () => void;
  readonly recordDeleted: (
    planId: string,
    kind: "archiveDirectories" | "privateRefs",
    value: string,
  ) => void;
}): Promise<boolean> {
  const { workspaceRoot, plan, errors } = input;
  const planId = plan.planId;
  try {
    assertSafePlanId(planId);
  } catch (error) {
    errors.push(
      `Skipped unsafe plan id ${JSON.stringify(planId)}: ${errorMessage(error)}`,
    );
    return false;
  }

  if (plan.archive.exists) {
    if (!(await input.verifyLock())) {
      input.noteLockLost();
      return true;
    }
    const relative = `.mini-agent/delegation/${planId}`;
    try {
      const removed = await deleteManagedArchive({
        workspaceRoot,
        planId,
        relative,
        removeDirectory: input.removeDirectory,
      });
      if (removed) {
        input.recordDeleted(planId, "archiveDirectories", relative);
      }
    } catch (error) {
      errors.push(
        `Failed to remove archive directory ${relative} for plan ${planId}: ${errorMessage(error)}`,
      );
    }
  }

  let refs: readonly string[];
  try {
    const listing = await listGraphGcPlanPrivateRefs(workspaceRoot, planId);
    if (listing.warning !== undefined) {
      errors.push(
        `Failed to inspect private refs for plan ${planId}: ${listing.warning}`,
      );
      refs = [];
    } else {
      refs = listing.refs;
    }
  } catch (error) {
    errors.push(
      `Failed to inspect private refs for plan ${planId}: ${errorMessage(error)}`,
    );
    refs = [];
  }

  const prefix = `${PRIVATE_DELEGATION_REF_PREFIX}${planId}/`;
  for (const ref of refs) {
    if (!(await input.verifyLock())) {
      input.noteLockLost();
      return true;
    }
    if (!ref.startsWith(prefix) || !isSafePrivateDelegationRef(ref)) {
      errors.push(
        `Skipped unsafe private ref ${JSON.stringify(ref)} for plan ${planId}.`,
      );
      continue;
    }
    try {
      await input.removeRef(workspaceRoot, ref);
      input.recordDeleted(planId, "privateRefs", ref);
    } catch (error) {
      errors.push(
        `Failed to delete private ref ${ref} for plan ${planId}: ${errorMessage(error)}`,
      );
    }
  }
  return false;
}

async function deleteManagedArchive(input: {
  readonly workspaceRoot: string;
  readonly planId: string;
  readonly relative: string;
  readonly removeDirectory: (absolutePath: string) => Promise<void>;
}): Promise<boolean> {
  assertSafePlanId(input.planId);
  const resolved = await resolveGraphGcPath(
    input.workspaceRoot,
    input.relative,
  );
  if (resolved.status === "missing") {
    return false;
  }
  if (resolved.status === "unsafe") {
    throw new Error(
      resolved.message ?? `Unsafe archive path: ${input.relative}`,
    );
  }
  if (resolved.isDirectory !== true) {
    throw new Error(`Archive path is not a directory: ${input.relative}`);
  }
  await input.removeDirectory(resolved.absolute);
  return true;
}
