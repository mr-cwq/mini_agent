import type { Tool } from "./tool.js";

export type PermissionMode = "plan" | "ask" | "auto";

export type PermissionOutcome = "allow" | "deny" | "needs_approval";

export interface PermissionDecision {
  outcome: PermissionOutcome;
  reason?: string;
}

export interface PermissionPolicy {
  readonly mode: PermissionMode;
  evaluate(tool: Tool): PermissionDecision;
}

export interface PermissionPolicyOptions {
  mode: PermissionMode;
}

export function createPermissionPolicy(
  options: PermissionPolicyOptions | PermissionMode,
): PermissionPolicy {
  const mode = typeof options === "string" ? options : options.mode;

  return {
    mode,
    evaluate(tool: Tool): PermissionDecision {
      if (tool.readOnly) {
        return { outcome: "allow" };
      }

      if (mode === "plan") {
        return {
          outcome: "deny",
          reason: `Tool "${tool.name}" modifies state and is blocked in plan mode.`,
        };
      }

      if (mode === "auto") {
        return { outcome: "allow" };
      }

      return { outcome: "needs_approval" };
    },
  };
}
