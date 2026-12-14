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
  | { kind: "tool"; summary: string };

export interface ApprovalRequest {
  toolName: string;
  callId: string;
  preview: ApprovalPreview;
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
  }
}
