import type { DelegationKind } from "../delegation-scheduler.js";
import type { SubagentType } from "../subagent.js";
import type { GraphBudgetDimension, NodeBudgetAllowance } from "./budget.js";

/**
 * Pure admission for one graph. The engine takes a snapshot, asks this module
 * what may start, performs the I/O, and asks again. Nothing here reads a clock,
 * a ledger, or an executor, so every rule is testable as a pure decision.
 */

/** The admission class of each subagent type. */
const KIND_BY_SUBAGENT_TYPE = {
  explore: "read-only",
  reviewer: "read-only",
  planner: "read-only",
  implementer: "exclusive",
} as const satisfies Record<SubagentType, DelegationKind>;

export function delegationKindFor(type: SubagentType): DelegationKind {
  return KIND_BY_SUBAGENT_TYPE[type];
}

/** One ready node in plan position order. */
export interface AdmissionCandidate {
  readonly id: string;
  readonly kind: DelegationKind;
}

export interface AdmissionSnapshot {
  readonly ready: readonly AdmissionCandidate[];
  readonly inFlightReadOnly: number;
  readonly inFlightExclusive: number;
  readonly maxReadOnly: number;
  /** `TokenLedger.available`, including in-flight reservations. */
  readonly availableTokens: number;
  /** The full allowance every admitted node must fit. */
  readonly allowance: NodeBudgetAllowance;
  readonly nowMs: number;
  readonly deadlineMs: number;
}

export type AdmissionDecision =
  | {
      readonly type: "admit";
      readonly kind: DelegationKind;
      readonly nodeIds: readonly string[];
    }
  | { readonly type: "wait" }
  | { readonly type: "exhaust"; readonly dimension: GraphBudgetDimension }
  | { readonly type: "idle" };

const IDLE: AdmissionDecision = { type: "idle" };
const WAIT: AdmissionDecision = { type: "wait" };

/**
 * Decides which ready nodes may start now. Rules, in gate order:
 *
 * 1. Nothing starts if a full node timeout no longer fits before the deadline.
 * 2. An implementer never overlaps read-only work, and no read-only node starts
 *    while an implementer is in flight.
 * 3. A read-only head that cannot start for capacity or tokens stops every
 *    later admission, so plan order holds within the class (no overtaking).
 * 4. A ready implementer stops later read-only admissions; read-only nodes that
 *    are already in flight finish first (anti-starvation).
 * 5. A token shortage is waited out while in-flight nodes may release a
 *    reservation; without any in-flight node it is exhaustion.
 */
export function decideAdmission(
  snapshot: AdmissionSnapshot,
): AdmissionDecision {
  const head = snapshot.ready[0];
  if (head === undefined) {
    return IDLE;
  }

  // Time is graph-scoped and independent of capacity: once a full timeout no
  // longer fits, no later completion can make any node admissible.
  if (snapshot.nowMs + snapshot.allowance.timeoutMs > snapshot.deadlineMs) {
    return EXHAUST_TIME;
  }

  if (snapshot.inFlightExclusive > 0) {
    return WAIT;
  }

  if (head.kind === "exclusive") {
    if (snapshot.inFlightReadOnly > 0) {
      return WAIT;
    }
    return snapshot.availableTokens >= snapshot.allowance.maxTokens
      ? { type: "admit", kind: "exclusive", nodeIds: [head.id] }
      : EXHAUST_TOKENS;
  }

  let slots = snapshot.maxReadOnly - snapshot.inFlightReadOnly;
  if (slots <= 0) {
    return WAIT;
  }

  let available = snapshot.availableTokens;
  const nodeIds: string[] = [];
  for (const candidate of snapshot.ready) {
    if (candidate.kind === "exclusive" || slots <= 0) {
      break;
    }
    if (available < snapshot.allowance.maxTokens) {
      // An earlier admitted node holds a reservation that will be released;
      // only an empty in-flight set proves the shortage is graph-scoped.
      return nodeIds.length === 0 && snapshot.inFlightReadOnly === 0
        ? EXHAUST_TOKENS
        : batchOrWait(nodeIds);
    }
    nodeIds.push(candidate.id);
    available -= snapshot.allowance.maxTokens;
    slots -= 1;
  }

  return batchOrWait(nodeIds);
}

function batchOrWait(nodeIds: readonly string[]): AdmissionDecision {
  return nodeIds.length === 0
    ? WAIT
    : { type: "admit", kind: "read-only", nodeIds };
}

const EXHAUST_TOKENS: AdmissionDecision = {
  type: "exhaust",
  dimension: "tokens",
};
const EXHAUST_TIME: AdmissionDecision = { type: "exhaust", dimension: "time" };
