import { PLAN_LIMITS, PROTOCOL_VERSION } from "./protocol.js";
import type { ValidationIssue } from "./validate.js";

export interface RejectionEnvelope {
  protocolVersion: typeof PROTOCOL_VERSION;
  planId: string | null;
  status: "rejected";
  errors: ValidationIssue[];
  errorsOmitted?: number;
}

export interface RejectionProjection {
  /** The bounded model-facing envelope. */
  envelope: RejectionEnvelope;
  /** The complete error list for the durable `plan_rejected` record. */
  allErrors: ValidationIssue[];
}

const MESSAGE_STAGES = [200, 80, 40] as const;
const FALLBACK_MESSAGE = "Validation failed.";

/**
 * Bounds a rejection to the protocol's 49,152-byte cap. Messages shorten
 * first, then errors are dropped from the end in plan order; the retained
 * prefix stays deterministic and `errorsOmitted` accounts for the suffix. The
 * full list is always returned for the record writer.
 */
export function projectRejection(
  planId: string | null,
  errors: ValidationIssue[],
): RejectionProjection {
  if (errors.length === 0) {
    throw new Error("A rejection requires at least one error.");
  }

  const capped = errors.map((error) => ({
    ...error,
    message: capMessage(error.message, PLAN_LIMITS.maxErrorMessageCodePoints),
  }));

  let envelope = buildEnvelope(planId, capped);
  if (measure(envelope) <= PLAN_LIMITS.maxRejectionBytes) {
    return { envelope, allErrors: errors };
  }

  let shortened = capped;
  for (const limit of MESSAGE_STAGES) {
    shortened = shortened.map((error) => ({
      ...error,
      message: capMessage(error.message, limit),
    }));
    envelope = buildEnvelope(planId, shortened);
    if (measure(envelope) <= PLAN_LIMITS.maxRejectionBytes) {
      return { envelope, allErrors: errors };
    }
  }

  const kept = largestFittingPrefix(planId, shortened);
  envelope = buildEnvelope(planId, kept, errors.length - kept.length);
  if (measure(envelope) <= PLAN_LIMITS.maxRejectionBytes) {
    return { envelope, allErrors: errors };
  }

  const first = shortened[0];
  const fallback = first
    ? [{ code: first.code, message: FALLBACK_MESSAGE }]
    : [{ code: "plan_empty" as const, message: FALLBACK_MESSAGE }];
  return {
    envelope: buildEnvelope(planId, fallback, errors.length - 1),
    allErrors: errors,
  };
}

function largestFittingPrefix(
  planId: string | null,
  errors: ValidationIssue[],
): ValidationIssue[] {
  const total = errors.length;
  let low = 1;
  let high = total;
  let best = 1;

  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = errors.slice(0, middle);
    const envelope = buildEnvelope(planId, candidate, total - middle);
    if (measure(envelope) <= PLAN_LIMITS.maxRejectionBytes) {
      best = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }

  while (best < total) {
    const candidate = errors.slice(0, best + 1);
    const envelope = buildEnvelope(planId, candidate, total - best - 1);
    if (measure(envelope) > PLAN_LIMITS.maxRejectionBytes) {
      break;
    }
    best += 1;
  }
  while (best > 1) {
    const candidate = errors.slice(0, best);
    const envelope = buildEnvelope(planId, candidate, total - best);
    if (measure(envelope) <= PLAN_LIMITS.maxRejectionBytes) {
      break;
    }
    best -= 1;
  }

  return errors.slice(0, best);
}

function buildEnvelope(
  planId: string | null,
  errors: ValidationIssue[],
  omitted?: number,
): RejectionEnvelope {
  return {
    protocolVersion: PROTOCOL_VERSION,
    planId,
    status: "rejected",
    errors,
    ...(omitted !== undefined && omitted > 0 ? { errorsOmitted: omitted } : {}),
  };
}

function capMessage(message: string, limit: number): string {
  const points = Array.from(message);
  if (points.length <= limit) {
    return message;
  }
  return `${points.slice(0, Math.max(0, limit - 1)).join("")}…`;
}

function measure(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}
