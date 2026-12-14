export type ApprovalScope = "once" | "session" | "workspace" | "deny";

export type ApprovalPreview =
  | { kind: "file"; path: string }
  | { kind: "command"; command: string; cwd: string; timeoutMs: number }
  | { kind: "tool"; summary: string };

export interface ApprovalRequest {
  toolName: string;
  callId: string;
  preview: ApprovalPreview;
}

export interface ApprovalDecision {
  scope: ApprovalScope;
}

export interface Approver {
  request(request: ApprovalRequest): Promise<ApprovalDecision>;
}
