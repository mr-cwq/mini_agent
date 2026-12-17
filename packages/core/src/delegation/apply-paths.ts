import {
  assertSafeNodeId,
  assertSafePlanId,
  isSafePrivateDelegationRef,
  isSafeRelativePosixPath,
  nodeDirectorySegment,
} from "./isolation-paths.js";
import {
  createOpaqueId,
  defaultPlanIdSource,
  type PlanIdSource,
} from "./plan-id.js";

export const APPLY_ID_PATTERN = /^apply_[0-9A-HJKMNP-TV-Z]{26}$/;
export const ROLLBACK_ID_PATTERN = /^rollback_[0-9A-HJKMNP-TV-Z]{26}$/;
export const MAX_APPLY_RELATIVE_PATH = 1024;

export interface ApplyAttemptIdentity {
  readonly planId: string;
  readonly nodeId: string;
  readonly attempt: number;
  readonly applyAttempt: number;
}

export interface ApplyArtifactPaths {
  readonly directory: string;
  readonly patch: string;
  readonly manifest: string;
  readonly log: string;
  readonly conflict: string;
}

export function assertPositiveApplyInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer, got ${value}.`);
  }
}

export function createApplyId(
  source: PlanIdSource = defaultPlanIdSource,
): string {
  return createOpaqueId("apply", source);
}

export function createRollbackId(
  source: PlanIdSource = defaultPlanIdSource,
): string {
  return createOpaqueId("rollback", source);
}

/**
 * Immutable workspace-relative artifact directory and files for one apply
 * attempt under the graph's delegation archive.
 */
export function applyArtifactPaths(
  identity: ApplyAttemptIdentity,
): ApplyArtifactPaths {
  assertSafePlanId(identity.planId);
  assertSafeNodeId(identity.nodeId);
  assertPositiveApplyInteger(identity.attempt, "Apply node attempt");
  assertPositiveApplyInteger(identity.applyAttempt, "Apply attempt");
  const directory = `.mini-agent/delegation/${identity.planId}/${nodeDirectorySegment(identity.nodeId)}/attempt-${identity.attempt}/apply-${identity.applyAttempt}`;
  if (
    !isSafeRelativePosixPath(directory, {
      maxLength: MAX_APPLY_RELATIVE_PATH,
    })
  ) {
    throw new Error(`Apply artifact path is invalid or too long: ${directory}`);
  }
  return Object.freeze({
    directory,
    patch: `${directory}/change.patch`,
    manifest: `${directory}/apply-manifest.json`,
    log: `${directory}/apply.log`,
    conflict: `${directory}/conflict.json`,
  });
}

/** Private ref that keeps one apply attempt's pre or post tree reachable. */
export function applyTreeRefName(
  planId: string,
  applySequence: number,
  kind: "pre" | "post",
): string {
  assertSafePlanId(planId);
  assertPositiveApplyInteger(applySequence, "Apply sequence");
  const ref = `refs/mini-agent/delegation/${planId}/apply-${applySequence}/${kind}`;
  if (!isSafePrivateDelegationRef(ref)) {
    throw new Error(`Unsafe apply tree ref name: ${ref}`);
  }
  return ref;
}
