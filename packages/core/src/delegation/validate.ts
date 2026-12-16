import type { PermissionMode } from "../permissions.js";
import { SUBAGENT_TYPES } from "../subagent.js";
import {
  NODE_ID_PATTERN,
  PLAN_LIMITS,
  type PlanShape,
  PROTOCOL_VERSION,
  type ValidationErrorCode,
} from "./protocol.js";

export interface ValidationIssue {
  code: ValidationErrorCode;
  message: string;
  path?: string;
  nodeId?: string;
  details?: Record<string, unknown>;
}

export interface ValidationResult {
  ok: boolean;
  errors: ValidationIssue[];
}

export interface ValidatePlanOptions {
  permissionMode?: PermissionMode;
}

/**
 * Validates a shape-valid plan. Every problem is collected in the documented
 * order; no node, transcript, or workspace state is touched. The version gate
 * is the one exception: another protocol version short-circuits.
 */
export function validatePlan(
  plan: PlanShape,
  options: ValidatePlanOptions = {},
): ValidationResult {
  const errors: ValidationIssue[] = [];

  if (plan.protocolVersion !== PROTOCOL_VERSION) {
    errors.push({
      code: "protocol_version_unsupported",
      message: `Protocol version ${plan.protocolVersion} is not supported; this build accepts v1.`,
      details: { requested: plan.protocolVersion },
    });
    return { ok: false, errors };
  }

  const nodes = plan.nodes;
  if (nodes.length === 0) {
    errors.push({
      code: "plan_empty",
      message: "A plan must contain at least one node.",
    });
  }
  if (nodes.length > PLAN_LIMITS.maxNodes) {
    errors.push({
      code: "node_limit_exceeded",
      message: `A plan may contain at most ${PLAN_LIMITS.maxNodes} nodes; received ${nodes.length}.`,
      details: { limit: PLAN_LIMITS.maxNodes, actual: nodes.length },
    });
  }

  const totalPrompt = nodes.reduce(
    (total, node) => total + codePointLength(node.prompt),
    0,
  );
  if (totalPrompt > PLAN_LIMITS.maxPlanPromptCodePoints) {
    errors.push({
      code: "plan_prompt_too_long",
      message: `The plan prompt exceeds ${PLAN_LIMITS.maxPlanPromptCodePoints} code points; received ${totalPrompt}.`,
      details: {
        limit: PLAN_LIMITS.maxPlanPromptCodePoints,
        actual: totalPrompt,
      },
    });
  }

  const knownIds = new Set(nodes.map((node) => node.id));
  const firstIndexById = new Map<string, number>();

  for (const [index, node] of nodes.entries()) {
    const idLength = codePointLength(node.id);
    const idValid =
      idLength >= 1 &&
      idLength <= PLAN_LIMITS.maxNodeIdCodePoints &&
      NODE_ID_PATTERN.test(node.id);
    const nodeId = idValid ? node.id : undefined;

    if (!idValid) {
      errors.push({
        code: "node_id_invalid",
        message: `Node id at index ${index} must be kebab-case with 1-${PLAN_LIMITS.maxNodeIdCodePoints} code points.`,
        path: `nodes[${index}].id`,
      });
    }

    const firstIndex = firstIndexById.get(node.id);
    if (firstIndex !== undefined) {
      errors.push({
        code: "duplicate_node_id",
        message: `Node id "${shorten(node.id)}" duplicates the node at index ${firstIndex}.`,
        path: `nodes[${index}].id`,
        ...(nodeId !== undefined ? { nodeId } : {}),
        details: { firstIndex },
      });
    } else {
      firstIndexById.set(node.id, index);
    }

    if (!(SUBAGENT_TYPES as readonly string[]).includes(node.type)) {
      errors.push({
        code: "unknown_node_type",
        message: `Node "${shorten(node.id)}" has unknown type "${shorten(node.type)}".`,
        path: `nodes[${index}].type`,
        ...(nodeId !== undefined ? { nodeId } : {}),
        details: { allowed: [...SUBAGENT_TYPES] },
      });
    }

    const promptLength = codePointLength(node.prompt);
    if (node.prompt.trim() === "") {
      errors.push({
        code: "empty_prompt",
        message: `Node "${shorten(node.id)}" has an empty prompt.`,
        path: `nodes[${index}].prompt`,
        ...(nodeId !== undefined ? { nodeId } : {}),
      });
    } else if (promptLength > PLAN_LIMITS.maxPromptCodePoints) {
      errors.push({
        code: "prompt_too_long",
        message: `Node "${shorten(node.id)}" prompt exceeds ${PLAN_LIMITS.maxPromptCodePoints} code points; received ${promptLength}.`,
        path: `nodes[${index}].prompt`,
        ...(nodeId !== undefined ? { nodeId } : {}),
        details: {
          limit: PLAN_LIMITS.maxPromptCodePoints,
          actual: promptLength,
        },
      });
    }
  }

  for (const [index, node] of nodes.entries()) {
    const nodeId = validNodeId(node.id);
    const seen = new Set<string>();

    for (const [dependencyIndex, dependency] of node.dependsOn.entries()) {
      const path = `nodes[${index}].dependsOn[${dependencyIndex}]`;

      if (seen.has(dependency)) {
        errors.push({
          code: "duplicate_dependency",
          message: `Node "${shorten(node.id)}" lists dependency "${shorten(dependency)}" more than once.`,
          path,
          ...(nodeId !== undefined ? { nodeId } : {}),
          details: { dependency },
        });
      } else {
        seen.add(dependency);
      }

      if (dependency === node.id) {
        errors.push({
          code: "self_dependency",
          message: `Node "${shorten(node.id)}" cannot depend on itself.`,
          path,
          ...(nodeId !== undefined ? { nodeId } : {}),
        });
      } else if (!knownIds.has(dependency)) {
        errors.push({
          code: "unknown_dependency",
          message: `Node "${shorten(node.id)}" depends on unknown node "${shorten(dependency)}".`,
          path,
          ...(nodeId !== undefined ? { nodeId } : {}),
          details: { dependency },
        });
      }
    }
  }

  for (const members of dependencyCycles(nodes, knownIds)) {
    errors.push({
      code: "dependency_cycle",
      message: `Dependencies form a cycle: ${members.join(" -> ")}.`,
      path: "nodes",
      details: { nodeIds: members },
    });
  }

  if (options.permissionMode === "plan") {
    const implementers = nodes
      .filter((node) => node.type === "implementer")
      .map((node) => node.id);
    if (implementers.length > 0) {
      errors.push({
        code: "plan_mode_implementer_forbidden",
        message: "Implementer nodes are not allowed in plan mode.",
        details: { nodeIds: implementers },
      });
    }
  }

  return { ok: errors.length === 0, errors };
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function validNodeId(value: string): string | undefined {
  const length = codePointLength(value);
  return length >= 1 &&
    length <= PLAN_LIMITS.maxNodeIdCodePoints &&
    NODE_ID_PATTERN.test(value)
    ? value
    : undefined;
}

function shorten(value: string, limit = 80): string {
  const points = Array.from(value);
  return points.length <= limit
    ? value
    : `${points.slice(0, limit - 1).join("")}…`;
}

/** Returns one sorted member list per strongly connected component. */
function dependencyCycles(
  nodes: PlanShape["nodes"],
  knownIds: Set<string>,
): string[][] {
  const adjacency = new Map<string, string[]>();
  for (const node of nodes) {
    const dependencies = new Set<string>();
    for (const dependency of node.dependsOn) {
      if (dependency !== node.id && knownIds.has(dependency)) {
        dependencies.add(dependency);
      }
    }
    adjacency.set(node.id, [...dependencies]);
  }

  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowLinks = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const components: string[][] = [];

  const visit = (id: string): void => {
    indices.set(id, nextIndex);
    lowLinks.set(id, nextIndex);
    nextIndex += 1;
    stack.push(id);
    onStack.add(id);

    for (const dependency of adjacency.get(id) ?? []) {
      if (!indices.has(dependency)) {
        visit(dependency);
        lowLinks.set(
          id,
          Math.min(lowLinks.get(id) ?? 0, lowLinks.get(dependency) ?? 0),
        );
      } else if (onStack.has(dependency)) {
        lowLinks.set(
          id,
          Math.min(lowLinks.get(id) ?? 0, indices.get(dependency) ?? 0),
        );
      }
    }

    if (lowLinks.get(id) === indices.get(id)) {
      const component: string[] = [];
      let member: string | undefined;
      do {
        member = stack.pop();
        if (member !== undefined) {
          onStack.delete(member);
          component.push(member);
        }
      } while (member !== undefined && member !== id);

      if (component.length > 1) {
        components.push(component.sort());
      }
    }
  };

  for (const id of knownIds) {
    if (!indices.has(id)) {
      visit(id);
    }
  }

  return components.sort((left, right) => {
    const leftId = left[0] ?? "";
    const rightId = right[0] ?? "";
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
  });
}
