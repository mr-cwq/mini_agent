import type { z } from "zod";
import { z as zod } from "zod";
import type {
  ApprovalPreview,
  ApprovalResolution,
  Approver,
} from "./approval.js";
import type { ApprovalRuleStore } from "./approval-rules.js";
import type { CheckpointOutcome } from "./checkpoint.js";
import type { Compaction } from "./compaction.js";
import type { DelegationScheduler } from "./delegation.js";
import type { AgentEvent } from "./events.js";
import type { PermissionPolicy } from "./permissions.js";
import type { LLMProvider } from "./provider.js";
import type { SubagentBudget } from "./subagent.js";
import type { TodoItem, ToolDefinition } from "./types.js";

export interface ToolResult {
  content: string;
  isError?: boolean;
  todos?: TodoItem[];
  /**
   * True when the run should end after the current tool batch. The result is
   * still returned to the model as part of that batch; no further step runs.
   */
  terminal?: boolean;
}

export interface RunCheckpoint {
  createCheckpoint(): Promise<CheckpointOutcome>;
}

/**
 * The parent run wiring a delegating tool needs to start a subagent through
 * the normal agent loop.
 */
export interface DelegationHost {
  provider: LLMProvider;
  model: string;
  subagentProvider?: LLMProvider;
  subagentModel?: string;
  subagentBudget?: SubagentBudget;
  permissions: PermissionPolicy;
  signal: AbortSignal;
  emit(event: AgentEvent): void;
  approvalRules?: ApprovalRuleStore;
  approver?: Approver;
  onApprovalResolved?: (resolution: ApprovalResolution) => void;
  checkpoint?: RunCheckpoint;
  /** Shared by every delegation in the parent run. */
  delegationScheduler: DelegationScheduler;
  compaction?: Compaction;
  maxSteps?: number;
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  temperature?: number;
  maxOutputTokens?: number;
}

export interface ToolContext {
  workspaceRoot: string;
  signal: AbortSignal;
  permissions: PermissionPolicy;
  sessionId?: string;
  toolCallId?: string;
  delegation?: DelegationHost;
}

export interface ApprovalPreviewContext {
  workspaceRoot: string;
}

export interface Tool {
  name: string;
  description: string;
  schema: z.ZodType;
  /**
   * True when the tool does not change the workspace. Such tools are allowed in
   * every permission mode and never prompt for approval.
   */
  readOnly: boolean;
  preview?(
    args: unknown,
    context: ApprovalPreviewContext,
  ): ApprovalPreview | Promise<ApprovalPreview>;
  execute(args: unknown, context: ToolContext): Promise<ToolResult>;
}

export function toToolDefinition(tool: Tool): ToolDefinition {
  return {
    name: tool.name,
    description: tool.description,
    parameters: zod.toJSONSchema(tool.schema, {
      io: "input",
    }) as ToolDefinition["parameters"],
    readOnly: tool.readOnly,
  };
}

export type ParsedArguments =
  { ok: true; value: unknown } | { ok: false; error: string };

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.join(".");
      return `${path === "" ? "(root)" : path}: ${issue.message}`;
    })
    .join("; ");
}

export function parseToolArguments(
  tool: Tool,
  rawArguments: string,
): ParsedArguments {
  let json: unknown;
  try {
    json = rawArguments.trim() === "" ? {} : JSON.parse(rawArguments);
  } catch (error) {
    return {
      ok: false,
      error: `Invalid JSON arguments for ${tool.name}: ${(error as Error).message}`,
    };
  }

  const parsed = tool.schema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      error: `Invalid arguments for ${tool.name}: ${formatIssues(parsed.error)}`,
    };
  }

  return { ok: true, value: parsed.data };
}
