import type { SubagentType } from "../subagent.js";
import {
  type GraphBudgetDimension,
  type GraphBudgetReason,
  graphBudgetReason,
} from "./budget.js";
import {
  type ApplySkipReason,
  type ApplyStatus,
  applyStatusBlocksDependents,
  applyStatusSucceeded,
  countGraphStatuses,
  type GraphCounts,
  type GraphStatus,
  type NodeStatus,
  nodeStatusBlocksDependents,
  TERMINAL_APPLY_STATUSES,
  TERMINAL_NODE_STATUSES,
} from "./protocol.js";
import type { ApplyMode } from "./records.js";

export class GraphStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GraphStateError";
  }
}

/** One immutable node in an accepted plan. */
export interface AcceptedPlanNode {
  readonly id: string;
  readonly type: SubagentType;
  readonly prompt: string;
  readonly dependsOn: readonly string[];
  readonly index: number;
}

export interface AcceptedPlan {
  readonly planId: string;
  readonly nodes: readonly AcceptedPlanNode[];
}

export interface CreateAcceptedPlanInput {
  planId: string;
  nodes: readonly {
    id: string;
    type: SubagentType;
    prompt: string;
    dependsOn: readonly string[];
  }[];
}

/**
 * The terminal statuses a live engine may assign to a running node.
 * `interrupted` is derived by the session reader (#58), never assigned live.
 */
export const LIVE_NODE_OUTCOMES = [
  "completed",
  "failed",
  "budget_exceeded",
] as const satisfies readonly NodeStatus[];

export type NodeOutcome = (typeof LIVE_NODE_OUTCOMES)[number];

export type ApplyOutcome =
  { status: "applied" } | { status: "conflict" | "failed"; reason?: string };

/**
 * One node's effective prior state when seeding a resumed attempt. Terminal
 * states are preserved; `interrupted` marks a previously started attempt with
 * no finish, which becomes pending on continue or stays interrupted on cancel.
 */
export type SeedNodeStatus = (typeof TERMINAL_NODE_STATUSES)[number];

export interface GraphSeedNodeState {
  readonly id: string;
  readonly status: SeedNodeStatus;
  /** Highest prior node attempt; null when the node never started. */
  readonly attempt: number | null;
  readonly blockedBy?: readonly string[];
  /** Effective apply status from reconstruction; omitted leaves the default. */
  readonly applyStatus?: ApplyStatus;
  readonly applyReason?: string;
}

export interface GraphStateSeed {
  readonly nodes: readonly GraphSeedNodeState[];
  /**
   * Cancellation already took effect (cancel resume). Interrupted nodes stay
   * interrupted, nothing becomes ready, and finalization reports cancelled.
   */
  readonly cancellationEffective?: boolean;
}

export interface NodeView
  extends Pick<AcceptedPlanNode, "id" | "type" | "index"> {
  readonly status: NodeStatus;
  readonly applyStatus: ApplyStatus;
  readonly applyReason?: string;
  readonly blockedBy?: readonly string[];
  /** Budget reason set by the graph-budget sweep. */
  readonly reason?: GraphBudgetReason;
}

interface MutableNodeState
  extends Pick<AcceptedPlanNode, "id" | "type" | "index"> {
  status: NodeStatus;
  /** The attempt this node's current or upcoming start uses. */
  attempt: number;
  applyStatus: ApplyStatus;
  applyReason?: string;
  blockedBy?: readonly string[];
  reason?: GraphBudgetReason;
}

/**
 * Freezes a validated plan into the engine's immutable input. The engine never
 * lets the model or a later stage rewrite node order, ids, prompts, or edges.
 */
export function createAcceptedPlan(
  input: CreateAcceptedPlanInput,
): AcceptedPlan {
  // Domain invariant guards. Protocol errors (plan_empty, duplicate_node_id)
  // are reported by validatePlan before this factory runs.
  if (input.nodes.length === 0) {
    throw new GraphStateError("An accepted plan requires at least one node.");
  }

  const ids = new Set<string>();
  const nodes = input.nodes.map((node, index) => {
    if (ids.has(node.id)) {
      throw new GraphStateError(
        `Duplicate node id "${node.id}" in an accepted plan.`,
      );
    }
    ids.add(node.id);
    return Object.freeze({
      id: node.id,
      type: node.type,
      prompt: node.prompt,
      dependsOn: Object.freeze([...node.dependsOn]),
      index,
    });
  });

  return Object.freeze({
    planId: input.planId,
    nodes: Object.freeze(nodes),
  });
}

/**
 * The pure lifecycle of one Delegation graph. Every status change is validated
 * here; the engine only sequences calls and awaits I/O.
 */
export class GraphState {
  readonly plan: AcceptedPlan;
  readonly applyMode: ApplyMode;
  private graphStatus: GraphStatus = "running";
  private cancelActive = false;
  private readonly nodesById: Map<string, MutableNodeState>;
  private readonly order: readonly string[];

  constructor(
    plan: AcceptedPlan,
    options: { applyMode?: ApplyMode; seed?: GraphStateSeed } = {},
  ) {
    if (
      !Object.isFrozen(plan) ||
      !Object.isFrozen(plan.nodes) ||
      plan.nodes.some(
        (node) => !Object.isFrozen(node) || !Object.isFrozen(node.dependsOn),
      )
    ) {
      throw new GraphStateError(
        "GraphState requires an accepted, immutable plan.",
      );
    }

    this.plan = plan;
    this.applyMode = options.applyMode ?? "not_applicable";
    this.cancelActive = options.seed?.cancellationEffective === true;
    this.order = plan.nodes.map((node) => node.id);
    this.nodesById = new Map(
      plan.nodes.map((node) => [
        node.id,
        {
          id: node.id,
          type: node.type,
          index: node.index,
          status: "pending",
          attempt: 1,
          applyStatus: initialApplyStatus(node.type, this.applyMode),
        } satisfies MutableNodeState,
      ]),
    );
    if (options.seed) {
      this.applySeed(options.seed);
    }
  }

  /** The attempt number this node's current or upcoming start uses. */
  attemptOf(id: string): number {
    return this.requireNode(id).attempt;
  }

  get status(): GraphStatus {
    return this.graphStatus;
  }

  /** True once cancellation took effect for this graph attempt. */
  get cancellationEffective(): boolean {
    return this.cancelActive;
  }

  get nodes(): readonly NodeView[] {
    return this.order.map((id) => this.view(this.requireNode(id)));
  }

  node(id: string): NodeView {
    return this.view(this.requireNode(id));
  }

  /** Marks newly eligible pending nodes ready and returns them in plan order. */
  refreshReadiness(): readonly string[] {
    if (this.graphStatus !== "running" || this.cancelActive) {
      return [];
    }

    const ready: string[] = [];
    for (const id of this.order) {
      const node = this.requireNode(id);
      if (node.status === "pending" && this.dependenciesSatisfied(node)) {
        node.status = "ready";
        ready.push(id);
      }
    }
    return ready;
  }

  readyNodes(): readonly NodeView[] {
    return this.order
      .map((id) => this.requireNode(id))
      .filter((node) => node.status === "ready")
      .map((node) => this.view(node));
  }

  startNode(id: string): void {
    this.assertRunning();
    if (this.cancelActive) {
      throw new GraphStateError(
        "Cannot start a node after cancellation took effect.",
      );
    }
    const node = this.requireNode(id);
    this.assertStatus(node, "ready", "start");
    node.status = "running";
  }

  /** Fails a ready node before its child Run starts (execution-root setup). */
  failReadyNode(id: string): readonly string[] {
    this.assertRunning();
    if (this.cancelActive) {
      throw new GraphStateError(
        "Cannot fail a node after cancellation took effect.",
      );
    }
    const node = this.requireNode(id);
    this.assertStatus(node, "ready", "fail");
    node.status = "failed";
    if (node.applyStatus === "pending") {
      node.applyStatus = "skipped";
      node.applyReason = "node_failed";
    }
    return this.blockDependents(id);
  }

  finishNode(id: string, status: NodeOutcome): readonly string[] {
    this.assertRunning();
    if (!LIVE_NODE_OUTCOME_SET.has(status)) {
      throw new GraphStateError(`"${status}" is not a live node outcome.`);
    }
    const node = this.requireNode(id);
    this.assertStatus(node, "running", "finish");
    node.status = status;

    if (status !== "completed" && node.applyStatus === "pending") {
      node.applyStatus = "skipped";
      node.applyReason =
        status === "failed" ? "node_failed" : "node_budget_exceeded";
    }

    return status === "failed" || status === "budget_exceeded"
      ? this.blockDependents(id)
      : [];
  }

  startApply(id: string): void {
    this.assertRunning();
    if (this.cancelActive) {
      throw new GraphStateError(
        "Cannot start an apply after cancellation took effect.",
      );
    }
    const node = this.requireNode(id);
    if (node.status !== "completed") {
      throw new GraphStateError(
        `Cannot start an apply for node "${id}" before it completes.`,
      );
    }
    if (node.applyStatus !== "pending") {
      throw new GraphStateError(
        `Node "${id}" has no pending apply; it is "${node.applyStatus}".`,
      );
    }
    node.applyStatus = "running";
  }

  finishApply(id: string, outcome: ApplyOutcome): readonly string[] {
    this.assertRunning();
    const node = this.requireNode(id);
    if (node.applyStatus !== "running") {
      throw new GraphStateError(
        `Cannot finish an apply for node "${id}" that is "${node.applyStatus}".`,
      );
    }

    node.applyStatus = outcome.status;
    node.applyReason =
      outcome.status === "applied" ? undefined : outcome.reason;
    return applyOutcomeSucceeded(outcome) ? [] : this.blockDependents(id);
  }

  /**
   * Terminates a pending apply before it enters `running` (validation, drift,
   * safety checkpoint, or I/O failure). Pre-start conflicts/failures block
   * dependents exactly like running outcomes.
   */
  finishPendingApply(
    id: string,
    outcome: { status: "conflict" | "failed"; reason?: string },
  ): readonly string[] {
    this.assertRunning();
    const node = this.requireNode(id);
    if (node.status !== "completed") {
      throw new GraphStateError(
        `Cannot finish an apply for node "${id}" before it completes.`,
      );
    }
    if (node.applyStatus !== "pending") {
      throw new GraphStateError(
        `Node "${id}" has no pending apply; it is "${node.applyStatus}".`,
      );
    }

    node.applyStatus = outcome.status;
    node.applyReason = outcome.reason;
    return this.blockDependents(id);
  }

  /**
   * Skips an owed apply before it starts. Node failures, blocking, and
   * cancellation set their own skip reasons through the lifecycle methods.
   */
  skipApply(id: string, reason: ApplySkipReason): readonly string[] {
    this.assertRunning();
    if (reason !== "empty_patch" && reason !== "approval_denied") {
      throw new GraphStateError(
        `"${reason}" is not a manual apply skip reason.`,
      );
    }

    const node = this.requireNode(id);
    if (node.status !== "completed") {
      throw new GraphStateError(
        `Cannot skip an apply for node "${id}" before it completes.`,
      );
    }
    if (node.applyStatus !== "pending") {
      throw new GraphStateError(
        `Node "${id}" has no pending apply; it is "${node.applyStatus}".`,
      );
    }

    node.applyStatus = "skipped";
    node.applyReason = reason;
    return reason === "empty_patch" ? [] : this.blockDependents(id);
  }

  /** Records cancellation intent; false when every node and apply is terminal. */
  requestCancellation(): boolean {
    if (
      this.graphStatus !== "running" ||
      this.cancelActive ||
      this.isFinalizable()
    ) {
      return false;
    }
    this.cancelActive = true;
    return true;
  }

  /** Cancels every non-terminal node; a running apply is left to settle. */
  cancelNonTerminal(): readonly string[] {
    if (this.graphStatus !== "running") {
      throw new GraphStateError(`The graph is already "${this.graphStatus}".`);
    }
    if (!this.cancelActive) {
      throw new GraphStateError("Cancellation was not requested.");
    }

    const cancelled: MutableNodeState[] = [];
    for (const id of this.order) {
      const node = this.requireNode(id);
      switch (node.status) {
        case "pending":
        case "ready":
          node.status = "cancelled";
          if (node.applyStatus === "pending") {
            node.applyStatus = "skipped";
            node.applyReason = "node_cancelled";
          }
          cancelled.push(node);
          break;
        case "running":
          node.status = "cancelled";
          if (node.applyStatus === "pending") {
            node.applyStatus = "skipped";
            node.applyReason = "node_not_completed";
          }
          cancelled.push(node);
          break;
        case "completed":
          if (node.applyStatus === "pending") {
            node.applyStatus = "skipped";
            node.applyReason = "graph_cancelled";
          }
          break;
        default:
          break;
      }
    }
    return cancelled.map((node) => node.id);
  }

  /**
   * Graph budget exhaustion: every node that never started becomes
   * `budget_exceeded` with the graph-scoped reason. There is no blocked
   * cascade: the whole remaining graph is out of budget.
   */
  markUnstartedBudgetExceeded(
    dimension: GraphBudgetDimension,
  ): readonly { id: string; reason: GraphBudgetReason }[] {
    this.assertRunning();
    if (this.cancelActive) {
      throw new GraphStateError(
        "Cannot exhaust the graph budget after cancellation took effect.",
      );
    }

    const reason = graphBudgetReason(dimension);
    const exhausted: { id: string; reason: GraphBudgetReason }[] = [];
    for (const id of this.order) {
      const node = this.requireNode(id);
      if (node.status !== "pending" && node.status !== "ready") {
        continue;
      }
      node.status = "budget_exceeded";
      node.reason = reason;
      // An unstarted node owes no apply, even when it is an implementer.
      node.applyStatus = "not_applicable";
      node.applyReason = undefined;
      exhausted.push({ id, reason });
    }
    return exhausted;
  }

  get finalized(): boolean {
    return this.graphStatus !== "running";
  }

  isFinalizable(): boolean {
    if (this.graphStatus !== "running") {
      return false;
    }

    const terminalNodes = new Set<string>(TERMINAL_NODE_STATUSES);
    const terminalApplies = new Set<string>(TERMINAL_APPLY_STATUSES);
    return this.order.every((id) => {
      const node = this.requireNode(id);
      return (
        terminalNodes.has(node.status) && terminalApplies.has(node.applyStatus)
      );
    });
  }

  finalize(): GraphStatus {
    if (this.graphStatus !== "running") {
      throw new GraphStateError(`The graph is already "${this.graphStatus}".`);
    }
    if (!this.isFinalizable()) {
      throw new GraphStateError(
        "The graph is not finalizable while nodes or applies are non-terminal.",
      );
    }

    let status: GraphStatus;
    if (this.cancelActive) {
      status = "cancelled";
    } else if (
      !this.order.some((id) => this.requireNode(id).status === "completed")
    ) {
      status = "failed";
    } else if (
      this.order.every((id) => {
        const node = this.requireNode(id);
        return node.status === "completed" && applySucceeded(node);
      })
    ) {
      status = "completed";
    } else {
      status = "partial";
    }

    this.graphStatus = status;
    return status;
  }

  counts(): GraphCounts {
    return countGraphStatuses(
      [...this.nodesById.values()].map((node) => ({
        status: node.status,
        applyStatus: node.applyStatus,
      })),
    );
  }

  private requireNode(id: string): MutableNodeState {
    const node = this.nodesById.get(id);
    if (!node) {
      throw new GraphStateError(`Unknown node "${id}".`);
    }
    return node;
  }

  /**
   * Applies prior effective states from reconstruction. Terminal states stay
   * terminal; interrupted attempts become pending with the next node attempt
   * unless cancellation already took effect, in which case started attempts
   * stay interrupted. Dependents of terminal failures are blocked.
   */
  private applySeed(seed: GraphStateSeed): void {
    const seen = new Set<string>();
    for (const entry of seed.nodes) {
      if (seen.has(entry.id)) {
        throw new GraphStateError(`Duplicate seed state for "${entry.id}".`);
      }
      seen.add(entry.id);
      if (!SEEDABLE_NODE_STATUSES.has(entry.status)) {
        throw new GraphStateError(
          `Cannot seed node "${entry.id}" with live status "${entry.status}".`,
        );
      }
      if (
        entry.attempt !== null &&
        (!Number.isInteger(entry.attempt) || entry.attempt < 1)
      ) {
        throw new GraphStateError(
          `Seed attempt for node "${entry.id}" must be a positive integer or null.`,
        );
      }

      const node = this.requireNode(entry.id);
      if (entry.status === "interrupted") {
        if (this.cancelActive && entry.attempt !== null) {
          node.status = "interrupted";
          node.attempt = entry.attempt;
          if (!applySeededApply(node, entry, this.applyMode)) {
            skipPendingApply(node, "node_interrupted");
          }
        } else {
          node.status = "pending";
          node.attempt = entry.attempt === null ? 1 : entry.attempt + 1;
        }
        continue;
      }

      node.status = entry.status;
      node.attempt = entry.attempt ?? 1;
      const applied = applySeededApply(node, entry, this.applyMode);
      if (entry.status === "blocked") {
        if (entry.blockedBy !== undefined) {
          node.blockedBy = Object.freeze([...entry.blockedBy]);
        }
        skipPendingApply(node, "node_blocked");
        continue;
      }
      if (entry.status === "completed") {
        continue;
      }
      if (!applied) {
        skipPendingApply(node, skippedApplyReason(entry.status));
      }
    }

    this.blockSeededDependents();
  }

  /** Initial blocked cascade over seeded failures, in plan order. */
  private blockSeededDependents(): void {
    let changed = true;
    while (changed) {
      changed = false;
      for (const planNode of this.plan.nodes) {
        const node = this.requireNode(planNode.id);
        if (node.status !== "pending") {
          continue;
        }
        const blockers = planNode.dependsOn.filter((dependencyId) =>
          seededNodeBlocks(this.requireNode(dependencyId)),
        );
        if (blockers.length === 0) {
          continue;
        }
        node.status = "blocked";
        node.blockedBy = Object.freeze(blockers);
        skipPendingApply(node, "node_blocked");
        changed = true;
      }
    }
  }

  private view(node: MutableNodeState): NodeView {
    return Object.freeze({
      id: node.id,
      type: node.type,
      index: node.index,
      status: node.status,
      applyStatus: node.applyStatus,
      ...(node.applyReason !== undefined
        ? { applyReason: node.applyReason }
        : {}),
      ...(node.blockedBy !== undefined ? { blockedBy: node.blockedBy } : {}),
      ...(node.reason !== undefined ? { reason: node.reason } : {}),
    });
  }

  private blockDependents(upstreamId: string): readonly string[] {
    const blocked: MutableNodeState[] = [];

    const visit = (id: string): void => {
      for (const planNode of this.plan.nodes) {
        if (!planNode.dependsOn.includes(id)) {
          continue;
        }

        const node = this.requireNode(planNode.id);
        if (node.status === "blocked") {
          continue;
        }
        if (node.status !== "pending") {
          if (node.status === "ready" || node.status === "running") {
            throw new GraphStateError(
              `Node "${node.id}" cannot be blocked while it is "${node.status}".`,
            );
          }
          continue;
        }

        node.status = "blocked";
        node.blockedBy = Object.freeze([id]);
        if (node.applyStatus === "pending") {
          node.applyStatus = "skipped";
          node.applyReason = "node_blocked";
        }
        blocked.push(node);
        visit(node.id);
      }
    };

    visit(upstreamId);
    return blocked
      .sort((left, right) => left.index - right.index)
      .map((node) => node.id);
  }

  private dependenciesSatisfied(node: MutableNodeState): boolean {
    const planNode = this.plan.nodes[node.index];
    if (!planNode) {
      return false;
    }

    return planNode.dependsOn.every((dependencyId) => {
      const dependency = this.nodesById.get(dependencyId);
      return (
        dependency !== undefined &&
        dependency.status === "completed" &&
        applySucceeded(dependency)
      );
    });
  }

  private assertRunning(): void {
    if (this.graphStatus !== "running") {
      throw new GraphStateError(`The graph is already "${this.graphStatus}".`);
    }
  }

  private assertStatus(
    node: MutableNodeState,
    expected: NodeStatus,
    action: string,
  ): void {
    if (node.status !== expected) {
      throw new GraphStateError(
        `Cannot ${action} node "${node.id}" while it is "${node.status}"; expected "${expected}".`,
      );
    }
  }
}

const LIVE_NODE_OUTCOME_SET = new Set<string>(LIVE_NODE_OUTCOMES);

const SEEDABLE_NODE_STATUSES = new Set<string>(TERMINAL_NODE_STATUSES);

function skipPendingApply(
  node: MutableNodeState,
  reason: ApplySkipReason,
): void {
  if (node.applyStatus === "pending") {
    node.applyStatus = "skipped";
    node.applyReason = reason;
  }
}

function applySeededApply(
  node: MutableNodeState,
  entry: GraphSeedNodeState,
  applyMode: ApplyMode,
): boolean {
  if (entry.applyStatus === undefined) {
    return false;
  }
  if (entry.applyStatus === "running") {
    throw new GraphStateError(
      `Cannot seed node "${entry.id}" with live apply status "running".`,
    );
  }
  if (entry.applyStatus === "pending") {
    if (
      entry.status !== "completed" ||
      node.type !== "implementer" ||
      applyMode !== "pending"
    ) {
      throw new GraphStateError(
        `Node "${entry.id}" cannot seed a pending apply with status "${entry.status}".`,
      );
    }
  } else if (
    node.type !== "implementer" &&
    entry.applyStatus !== "not_applicable"
  ) {
    throw new GraphStateError(
      `Read-only node "${entry.id}" cannot seed apply status "${entry.applyStatus}".`,
    );
  }
  node.applyStatus = entry.applyStatus;
  if (entry.applyReason !== undefined) {
    node.applyReason = entry.applyReason;
  } else {
    node.applyReason = undefined;
  }
  return true;
}

function seededNodeBlocks(node: MutableNodeState): boolean {
  if (nodeStatusBlocksDependents(node.status)) {
    return true;
  }
  if (node.status !== "completed") {
    return false;
  }
  return applyStatusBlocksDependents(node.applyStatus, node.applyReason);
}

function skippedApplyReason(
  status: "failed" | "budget_exceeded" | "cancelled",
): ApplySkipReason {
  switch (status) {
    case "failed":
      return "node_failed";
    case "budget_exceeded":
      return "node_budget_exceeded";
    case "cancelled":
      return "node_cancelled";
  }
}

function applySucceeded(node: MutableNodeState): boolean {
  return applyStatusSucceeded(node.applyStatus, node.applyReason);
}

function applyOutcomeSucceeded(outcome: ApplyOutcome): boolean {
  return outcome.status === "applied";
}

function initialApplyStatus(
  type: SubagentType,
  applyMode: ApplyMode,
): ApplyStatus {
  return type === "implementer" && applyMode === "pending"
    ? "pending"
    : "not_applicable";
}
