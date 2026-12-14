import type { Tool } from "./tool.js";

export type PermissionMode = "plan" | "ask" | "auto";

export interface PermissionDecision {
  allowed: boolean;
  reason?: string;
}

export interface PermissionPolicy {
  readonly mode: PermissionMode;
  canUse(tool: Tool): PermissionDecision;
}

export interface PermissionPolicyOptions {
  mode: PermissionMode;
  /**
   * Interactive approval hook. It arrives with the M2 approval UI; until then
   * omit it so `ask` mode fails closed for state-changing tools.
   */
  approve?: (tool: Tool) => boolean;
}

export function createPermissionPolicy(
  options: PermissionPolicyOptions | PermissionMode,
): PermissionPolicy {
  const resolved: PermissionPolicyOptions =
    typeof options === "string" ? { mode: options } : options;

  return {
    mode: resolved.mode,
    canUse(tool: Tool): PermissionDecision {
      if (tool.readOnly) {
        return { allowed: true };
      }

      if (resolved.mode === "plan") {
        return {
          allowed: false,
          reason: `Tool "${tool.name}" modifies state and is blocked in plan mode.`,
        };
      }

      if (resolved.mode === "auto") {
        return { allowed: true };
      }

      if (resolved.approve) {
        return resolved.approve(tool)
          ? { allowed: true }
          : { allowed: false, reason: `User denied "${tool.name}".` };
      }

      return {
        allowed: false,
        reason: `Tool "${tool.name}" requires approval, but no approval handler is configured.`,
      };
    },
  };
}
