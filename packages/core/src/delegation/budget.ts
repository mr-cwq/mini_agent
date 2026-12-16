/**
 * Graph-level budget accounting. The ledger is pure: it never reads a clock or
 * an executor, so admission decisions stay testable without either. The graph
 * engine owns sequencing; #86 reuses the same ledger for concurrent admissions.
 */

/** Default limit on all node usage in one graph run. */
export const DEFAULT_GRAPH_MAX_TOKENS = 500_000;

/** Default admission window for one graph run, from acceptance. */
export const DEFAULT_GRAPH_TIMEOUT_MS = 1_800_000;

/** The budget dimension that refused a start, as reported to the model. */
export type GraphBudgetDimension = "tokens" | "time";

/** The state-machine reason for an unstarted node the graph could not fund. */
export type GraphBudgetReason = "graph_tokens" | "graph_time";

export function graphBudgetReason(
  dimension: GraphBudgetDimension,
): GraphBudgetReason {
  return dimension === "tokens" ? "graph_tokens" : "graph_time";
}

/** The graph-wide limits resolved from configuration. */
export interface GraphBudgetLimits {
  maxTokens: number;
  timeMs: number;
}

/** The per-node allowance resolved from `subagents` configuration. */
export interface NodeBudgetAllowance {
  maxTokens: number;
  timeoutMs: number;
}

/**
 * Tracks `consumed` observed usage and `reserved` full allowances of admitted,
 * non-terminal nodes. `available` may go negative when observed usage
 * overshoots a reservation; it is deliberately never clamped.
 */
export class TokenLedger {
  readonly limit: number;
  private consumedTokens = 0;
  private reservedTokens = 0;

  constructor(limit: number) {
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new RangeError(
        `The token limit must be a positive integer; received ${String(limit)}.`,
      );
    }
    this.limit = limit;
  }

  /** Observed usage charged by terminal nodes. */
  get consumed(): number {
    return this.consumedTokens;
  }

  /** Full allowances held by admitted, non-terminal nodes. */
  get reserved(): number {
    return this.reservedTokens;
  }

  get available(): number {
    return this.limit - this.consumedTokens - this.reservedTokens;
  }

  /** Admission tests the full node allowance against what remains. */
  canReserve(allowance: number): boolean {
    return this.available >= allowance;
  }

  /** Holds a node's full allowance from admission until it terminates. */
  reserve(allowance: number): void {
    assertAmount(allowance, "reservation");
    this.reservedTokens += allowance;
  }

  /** Returns a reservation for an admitted node that never reported usage. */
  release(reservation: number): void {
    assertAmount(reservation, "reservation");
    if (reservation > this.reservedTokens) {
      throw new RangeError(
        `Cannot release ${reservation} reserved tokens; only ${this.reservedTokens} are held.`,
      );
    }
    this.reservedTokens -= reservation;
  }

  /** Charges the usage a terminal node actually observed. */
  charge(observed: number): void {
    assertAmount(observed, "observed usage");
    this.consumedTokens += observed;
  }

  /** Termination: release the unused allowance, then charge observed usage. */
  settle(reservation: number, observed: number): void {
    // Validate both amounts before mutating, so a bad call changes nothing.
    assertAmount(reservation, "reservation");
    assertAmount(observed, "observed usage");
    this.release(reservation);
    this.charge(observed);
  }
}

export interface AdmissionCheck {
  ledger: TokenLedger;
  /** Full token allowance the candidate node needs at admission. */
  nodeTokens: number;
  /** Full timeout the candidate node needs before the deadline. */
  nodeTimeoutMs: number;
  /** Monotonic "now" in milliseconds. */
  nowMs: number;
  /** Monotonic acceptance deadline. */
  deadlineMs: number;
}

/**
 * Returns the refused dimension, or `null` when the full allowance and full
 * timeout both fit. Callers check this only when no other node is in flight
 * (the sequential engine); once admissions overlap (#86), a token refusal with
 * outstanding reservations is awaited rather than declared as exhaustion.
 */
export function checkAdmission(
  check: AdmissionCheck,
): GraphBudgetDimension | null {
  if (!check.ledger.canReserve(check.nodeTokens)) {
    return "tokens";
  }
  if (check.nowMs + check.nodeTimeoutMs > check.deadlineMs) {
    return "time";
  }
  return null;
}

function assertAmount(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(
      `The ${name} must be a non-negative integer; received ${String(value)}.`,
    );
  }
}
