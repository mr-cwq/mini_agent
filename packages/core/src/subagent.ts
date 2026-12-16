import { appendFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { PermissionMode } from "./permissions.js";
import { ensurePrivateDirectory } from "./private-dir.js";
import { loadPrompt } from "./prompts.js";
import type { Message, Usage } from "./types.js";

/** Subagent types available through the task tool. */
export const SUBAGENT_TYPES = [
  "explore",
  "reviewer",
  "planner",
  "implementer",
] as const;

export type SubagentType = (typeof SUBAGENT_TYPES)[number];

export const DEFAULT_SUBAGENT_MAX_TOKENS = 100_000;
export const DEFAULT_SUBAGENT_TIMEOUT_MS = 600_000;

export const subagentResultSchema = z.object({
  summary: z.string().min(1).describe("One-paragraph answer to the task"),
  findings: z
    .array(z.string().min(1))
    .describe("Concrete observations, including relevant workspace paths"),
  files_touched: z
    .array(z.string().min(1))
    .optional()
    .describe("Workspace-relative files that matter to the result"),
  next_steps: z
    .array(z.string().min(1))
    .optional()
    .describe("Recommended follow-up work"),
});

export type SubagentResult = z.infer<typeof subagentResultSchema>;

export type SubagentBudgetKind = "tokens" | "time";

export interface SubagentBudget {
  maxTokens: number;
  timeoutMs: number;
}

export type SubagentTaskResult =
  | ({ status: "completed"; transcriptPath?: string } & SubagentResult)
  | {
      status: "budget_exceeded";
      summary: string;
      findings: string[];
      transcriptPath?: string;
    }
  | { status: "cancelled"; error: string; transcriptPath?: string }
  | { status: "error"; error: string; transcriptPath?: string };

export interface SubagentPromptOptions {
  workspaceRoot: string;
  permissionMode?: PermissionMode;
}

export async function buildSubagentPrompt(
  type: SubagentType,
  options: SubagentPromptOptions,
): Promise<string> {
  const template = await loadPrompt(type);
  return template
    .replaceAll("{{workspaceRoot}}", options.workspaceRoot)
    .replaceAll("{{permissionMode}}", options.permissionMode ?? "inherit");
}

const UNSAFE_TRANSCRIPT_SEGMENT = /[^a-zA-Z0-9._-]/g;

function transcriptSegment(value: string): string {
  const safe = value.replace(UNSAFE_TRANSCRIPT_SEGMENT, "_");
  return safe === "" || safe === "." || safe === ".." ? "delegation" : safe;
}

export function subagentTranscriptPath(
  workspaceRoot: string,
  sessionId: string,
  toolCallId: string,
): string {
  return path.join(
    workspaceRoot,
    ".mini-agent",
    "subagents",
    transcriptSegment(sessionId),
    `${transcriptSegment(toolCallId)}.jsonl`,
  );
}

/** The identity of one graph node attempt. */
export interface GraphNodeKey {
  planId: string;
  nodeId: string;
  attempt: number;
}

/** A graph node transcript is keyed by plan, node, and attempt. */
export function graphNodeTranscriptPath(
  workspaceRoot: string,
  sessionId: string,
  key: GraphNodeKey,
): string {
  if (!Number.isInteger(key.attempt) || key.attempt < 1) {
    throw new Error("Graph transcript attempt must be a positive integer.");
  }
  return path.join(
    workspaceRoot,
    ".mini-agent",
    "subagents",
    transcriptSegment(sessionId),
    transcriptSegment(key.planId),
    transcriptSegment(key.nodeId),
    `attempt-${key.attempt}.jsonl`,
  );
}

export interface SubagentTranscriptOptions {
  workspaceRoot: string;
  sessionId: string;
  toolCallId: string;
  subagentType: SubagentType;
  prompt: string;
}

export interface GraphNodeTranscriptOptions extends GraphNodeKey {
  workspaceRoot: string;
  sessionId: string;
  subagentType: SubagentType;
  prompt: string;
}

interface SubagentStartRecord {
  type: "subagent_start";
  subagentType: SubagentType;
  sessionId: string;
  toolCallId?: string;
  planId?: string;
  nodeId?: string;
  attempt?: number;
  prompt: string;
  startedAt: string;
}

export class SubagentTranscript {
  readonly path: string;
  readonly relativePath: string;
  private writeQueue: Promise<void> = Promise.resolve();

  private constructor(filePath: string, relativePath: string) {
    this.path = filePath;
    this.relativePath = relativePath;
  }

  static async create(
    options: SubagentTranscriptOptions,
  ): Promise<SubagentTranscript> {
    return SubagentTranscript.createAt(
      subagentTranscriptPath(
        options.workspaceRoot,
        options.sessionId,
        options.toolCallId,
      ),
      options.workspaceRoot,
      {
        type: "subagent_start",
        subagentType: options.subagentType,
        sessionId: options.sessionId,
        toolCallId: options.toolCallId,
        prompt: options.prompt,
        startedAt: new Date().toISOString(),
      },
    );
  }

  static async createForGraphNode(
    options: GraphNodeTranscriptOptions,
  ): Promise<SubagentTranscript> {
    return SubagentTranscript.createAt(
      graphNodeTranscriptPath(
        options.workspaceRoot,
        options.sessionId,
        options,
      ),
      options.workspaceRoot,
      {
        type: "subagent_start",
        subagentType: options.subagentType,
        sessionId: options.sessionId,
        planId: options.planId,
        nodeId: options.nodeId,
        attempt: options.attempt,
        prompt: options.prompt,
        startedAt: new Date().toISOString(),
      },
    );
  }

  private static async createAt(
    filePath: string,
    workspaceRoot: string,
    start: SubagentStartRecord,
  ): Promise<SubagentTranscript> {
    await ensurePrivateDirectory(path.dirname(filePath));
    const relativePath = path
      .relative(workspaceRoot, filePath)
      .split(path.sep)
      .join("/");
    const transcript = new SubagentTranscript(filePath, relativePath);
    await transcript.append(start);
    return transcript;
  }

  recordMessage(message: Message): Promise<void> {
    return this.append({ type: "message", message });
  }

  recordUsage(usage: Usage): Promise<void> {
    return this.append({ type: "usage", usage });
  }

  recordResult(result: SubagentTaskResult): Promise<void> {
    return this.append({ type: "subagent_result", result });
  }

  flush(): Promise<void> {
    return this.writeQueue;
  }

  private append(record: unknown): Promise<void> {
    const write = this.writeQueue.then(() =>
      appendFile(this.path, `${JSON.stringify(record)}\n`, "utf8"),
    );
    this.writeQueue = write.catch(() => undefined);
    return write;
  }
}
