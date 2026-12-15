import type { z } from "zod";
import { z as zod } from "zod";
import type { ApprovalPreview } from "./approval.js";
import type { CheckpointOutcome } from "./checkpoint.js";
import type { DelegationContext } from "./execution-context.js";
import type { PermissionPolicy } from "./permissions.js";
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

export interface ToolContext {
  workspaceRoot: string;
  signal: AbortSignal;
  permissions: PermissionPolicy;
  sessionId?: string;
  toolCallId?: string;
  delegation?: DelegationContext;
}

interface ToolBase {
  name: string;
  description: string;
  schema: z.ZodType;
}

/**
 * A tool that changes the workspace's source content or runs a command.
 * Preparation validates the arguments and confines paths, reads any current
 * content, and returns the preview a human approves together with an executor
 * bound to exactly that prepared state.
 */
export interface StateChangingTool extends ToolBase {
  readOnly: false;
  prepare(args: unknown, context: ToolContext): Promise<PreparedToolCall>;
  execute?: never;
}

/**
 * A tool that does not change the workspace's source content. Such tools are
 * allowed in every permission mode and declare no preparation.
 */
export interface ReadOnlyTool extends ToolBase {
  readOnly: true;
  execute(args: unknown, context: ToolContext): Promise<ToolResult>;
  prepare?: never;
}

/**
 * The result of preparing one state-changing call. The preview is what approval
 * rules and the approver see; the executor applies exactly the prepared change.
 * The executor takes no arguments and is invoked at most once per call.
 */
export interface PreparedToolCall {
  preview: ApprovalPreview;
  execute(): Promise<ToolResult>;
}

/**
 * Every tool has exactly one execution shape: state-changing tools declare
 * `prepare`, read-only and control tools declare `execute`. The union prevents
 * a tool from declaring both.
 */
export type Tool = StateChangingTool | ReadOnlyTool;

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
