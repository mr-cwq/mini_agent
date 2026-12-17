import type { SubagentType } from "./subagent.js";

export type ApprovalScope = "once" | "session" | "workspace" | "deny";

export type ApprovalPreview =
  | {
      kind: "file";
      path: string;
      bytes?: number;
      contentPreview?: string;
      diff?: string;
    }
  | { kind: "command"; command: string; cwd: string; timeoutMs: number }
  | { kind: "tool"; summary: string }
  | {
      kind: "apply";
      planId: string;
      nodeId: string;
      applyId: string;
      applySequence: number;
      patchRef: string;
      filesChanged: number;
      insertions: number;
      deletions: number;
      warnings: readonly string[];
      baselineFingerprint: string;
    };

export interface SubagentApproval {
  /** The subagent type that requested the approval. */
  type: SubagentType;
  /** The parent `task` or `task_plan` call that started the subagent. */
  taskCallId: string;
  /** The Delegation node, when the call came from a graph. */
  nodeId?: string;
  /** The Delegation plan that owns the graph node, when present. */
  planId?: string;
  /** The apply attempt when the approval is for landing node work. */
  applyId?: string;
  /** The candidate monotonic apply sequence for the apply approval. */
  applySequence?: number;
}

export interface ApprovalRequest {
  toolName: string;
  callId: string;
  preview: ApprovalPreview;
  /** Present when the request comes from a subagent. */
  subagent?: SubagentApproval;
}

export interface ApprovalDecision {
  scope: ApprovalScope;
}

export type ApprovalResolution =
  | {
      request: ApprovalRequest;
      outcome: "allowed";
      scope: Exclude<ApprovalScope, "deny">;
    }
  | { request: ApprovalRequest; outcome: "allowed-by-rule" }
  | { request: ApprovalRequest; outcome: "denied" };

export interface Approver {
  request(request: ApprovalRequest): Promise<ApprovalDecision>;
}

/** A one-line attribution for approvals requested by a subagent. */
export function describeApprovalAttribution(
  request: ApprovalRequest,
): string | undefined {
  if (!request.subagent) {
    return undefined;
  }
  const { type, taskCallId, nodeId, planId, applyId, applySequence } =
    request.subagent;
  const parts = [`subagent ${type}`, taskCallId];
  if (nodeId !== undefined) {
    parts.push(`node ${nodeId}`);
  }
  if (planId !== undefined) {
    parts.push(`plan ${planId}`);
  }
  if (applyId !== undefined) {
    parts.push(
      applySequence !== undefined
        ? `apply ${applyId} #${applySequence}`
        : `apply ${applyId}`,
    );
  }
  return parts.join(" · ");
}

export function describeApprovalPreview(request: ApprovalRequest): string {
  const preview = request.preview;

  switch (preview.kind) {
    case "file": {
      const size =
        preview.bytes !== undefined ? ` (${preview.bytes} bytes)` : "";
      const body = preview.diff
        ? `\n${preview.diff}`
        : preview.contentPreview
          ? `\n${preview.contentPreview}`
          : "";
      return `file: ${preview.path}${size}${body}`;
    }
    case "command": {
      return `command: ${preview.command}\ncwd: ${preview.cwd}\ntimeout: ${preview.timeoutMs}ms`;
    }
    case "tool": {
      return preview.summary;
    }
    case "apply": {
      const warnings =
        preview.warnings.length > 0
          ? `\nwarnings:\n${preview.warnings.map((warning) => `- ${warning}`).join("\n")}`
          : "";
      return `apply: plan ${preview.planId} · node ${preview.nodeId} · ${preview.applyId} #${preview.applySequence}\npatch: ${preview.patchRef}\nfiles: ${preview.filesChanged} (+${preview.insertions} -${preview.deletions})\nbaseline: ${preview.baselineFingerprint}${warnings}`;
    }
  }
}
