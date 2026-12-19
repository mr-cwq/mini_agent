import { randomUUID } from "node:crypto";
import {
  appendFile,
  chmod,
  copyFile,
  lstat,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  assertSafePlanId,
  isWindowsReservedSegment,
  nodeDirectorySegment,
} from "./delegation/isolation-paths.js";
import { MediaArtifactStore } from "./media-artifacts.js";
import type { PermissionMode } from "./permissions.js";
import { ensurePrivateDirectory } from "./private-dir.js";
import { loadPrompt } from "./prompts.js";
import { parsePersistedMessage } from "./provider-schemas.js";
import { decodeSessionJsonl } from "./session-reader.js";
import type { Message, Usage } from "./types.js";
import { addUsage, emptyUsage } from "./usage.js";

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
  let segment =
    safe === "" || safe === "." || safe === ".." ? "delegation" : safe;
  if (
    segment !== "." &&
    segment !== ".." &&
    (segment.endsWith(".") ||
      segment.endsWith(" ") ||
      isWindowsReservedSegment(segment))
  ) {
    segment = `_${segment}`;
  }
  return segment;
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

/** Canonical workspace-relative archive path for a graph node transcript. */
export function graphNodeTranscriptArchivePath(
  planId: string,
  nodeId: string,
  attempt: number,
): string {
  assertSafePlanId(planId);
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error("Graph transcript attempt must be a positive integer.");
  }
  return `.mini-agent/delegation/${planId}/${nodeDirectorySegment(nodeId)}/attempt-${attempt}/transcript.jsonl`;
}

export interface ArchiveGraphNodeTranscriptOptions {
  readonly sourcePath: string;
  readonly workspaceRoot: string;
  readonly planId: string;
  readonly nodeId: string;
  readonly attempt: number;
}

/**
 * Atomically copies one live transcript from a node worktree into the
 * workspace's private delegation archive and returns its workspace-relative
 * POSIX path. The source is never modified.
 */
export async function archiveGraphNodeTranscript(
  options: ArchiveGraphNodeTranscriptOptions,
): Promise<string> {
  const info = await lstat(options.sourcePath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error("Live transcript is not a regular file.");
  }
  const relativePath = graphNodeTranscriptArchivePath(
    options.planId,
    options.nodeId,
    options.attempt,
  );
  const target = path.join(options.workspaceRoot, ...relativePath.split("/"));
  await ensurePrivateDirectory(path.dirname(target));
  const temporary = path.join(
    path.dirname(target),
    `.transcript.${randomUUID()}.tmp`,
  );
  try {
    await copyFile(options.sourcePath, temporary);
    await chmod(temporary, 0o600).catch(() => undefined);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  return relativePath;
}

export interface GraphNodeTranscriptOptions extends GraphNodeKey {
  workspaceRoot: string;
  sessionId: string;
  subagentType: SubagentType;
  prompt: string;
}

export interface SubagentStartRecord {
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
  readonly workspaceRoot: string;
  private readonly mediaStore: MediaArtifactStore;
  private writeQueue: Promise<void> = Promise.resolve();

  private constructor(
    filePath: string,
    relativePath: string,
    workspaceRoot: string,
  ) {
    this.path = filePath;
    this.relativePath = relativePath;
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.mediaStore = new MediaArtifactStore(this.workspaceRoot);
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
    const transcript = new SubagentTranscript(
      filePath,
      relativePath,
      workspaceRoot,
    );
    await transcript.append(start);
    return transcript;
  }

  recordMessage(message: Message): Promise<void> {
    return this.enqueue(async () => {
      const persisted = await this.mediaStore.externalizeMessage(message);
      await appendFile(
        this.path,
        `${JSON.stringify({ type: "message", message: persisted })}\n`,
        "utf8",
      );
    });
  }

  recordUsage(usage: Usage): Promise<void> {
    return this.append({ type: "usage", usage });
  }

  recordResult(result: SubagentTaskResult): Promise<void> {
    return this.append({ type: "subagent_result", result });
  }

  /** Reads this transcript through the shared tolerant reader. */
  read(options: TranscriptReadOptions = {}): Promise<TranscriptReadResult> {
    return readTranscriptFile(this.path, {
      workspaceRoot: this.workspaceRoot,
      ...options,
    });
  }

  flush(): Promise<void> {
    return this.writeQueue;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writeQueue.then(operation);
    this.writeQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private append(record: unknown): Promise<void> {
    return this.enqueue(() =>
      appendFile(this.path, `${JSON.stringify(record)}\n`, "utf8"),
    );
  }
}

export interface TranscriptReadOptions {
  /** Materialize artifact media into inline bytes while reading. */
  hydrateMedia?: boolean;
  /** Workspace root that owns `.mini-agent/artifacts`; inferred when omitted. */
  workspaceRoot?: string;
}

export interface TranscriptReadResult {
  messages: Message[];
  usage: Usage;
  warnings: string[];
  start?: SubagentStartRecord;
  result?: SubagentTaskResult;
}

/**
 * Shared tolerant transcript reader. Reuses the session JSONL decoder, parses
 * messages through the shared persisted schema, keeps artifact refs without
 * loading bytes by default, and warns once per unknown record type.
 */
export function parseTranscriptJsonl(content: string): TranscriptReadResult {
  const messages: Message[] = [];
  const warnings: string[] = [];
  const warnedUnknown = new Set<string>();
  let usage = emptyUsage();
  let start: SubagentStartRecord | undefined;
  let result: SubagentTaskResult | undefined;

  for (const entry of decodeSessionJsonl(content)) {
    if ("malformed" in entry) {
      warnings.push(
        `Skipped malformed transcript record at line ${entry.lineNumber}.`,
      );
      continue;
    }
    const { lineNumber, record } = entry;
    const type = record.type;
    if (typeof type !== "string" || type === "") {
      warnings.push(
        `Skipped malformed transcript record at line ${lineNumber}.`,
      );
      continue;
    }

    switch (type) {
      case "subagent_start": {
        const parsed = parseSubagentStartRecord(record);
        if (parsed) {
          start = parsed;
        } else {
          warnings.push(
            `Skipped malformed transcript record at line ${lineNumber}.`,
          );
        }
        break;
      }
      case "message": {
        const parsed = parsePersistedMessage(record.message);
        if (parsed.ok && parsed.message !== undefined) {
          messages.push(parsed.message);
          for (const skipped of parsed.skippedPartTypes) {
            warnings.push(
              `Skipped unknown content part type ${JSON.stringify(skipped)} in transcript message at line ${lineNumber}.`,
            );
          }
        } else {
          warnings.push(
            `Skipped malformed transcript message at line ${lineNumber}.`,
          );
        }
        break;
      }
      case "usage": {
        const parsedUsage = parseTranscriptUsage(record.usage);
        if (parsedUsage) {
          usage = addUsage(usage, parsedUsage);
        } else {
          warnings.push(
            `Skipped malformed transcript record at line ${lineNumber}.`,
          );
        }
        break;
      }
      case "subagent_result": {
        const parsedResult = parseSubagentResult(record.result);
        if (parsedResult) {
          result = parsedResult;
        } else {
          warnings.push(
            `Skipped malformed transcript record at line ${lineNumber}.`,
          );
        }
        break;
      }
      default: {
        if (!warnedUnknown.has(type)) {
          warnedUnknown.add(type);
          warnings.push(
            `Skipped unknown transcript record type ${JSON.stringify(type)}.`,
          );
        }
        break;
      }
    }
  }

  return {
    messages,
    usage,
    warnings,
    ...(start === undefined ? {} : { start }),
    ...(result === undefined ? {} : { result }),
  };
}

export async function readTranscriptFile(
  filePath: string,
  options: TranscriptReadOptions = {},
): Promise<TranscriptReadResult> {
  const content = await readFile(filePath, "utf8");
  const parsed = parseTranscriptJsonl(content);
  if (options.hydrateMedia === true) {
    const workspaceRoot =
      options.workspaceRoot ?? inferWorkspaceRootFromPath(filePath);
    if (workspaceRoot === undefined) {
      throw new Error(
        "Cannot hydrate transcript media without a workspace root.",
      );
    }
    parsed.messages = await new MediaArtifactStore(
      workspaceRoot,
    ).hydrateMessages(parsed.messages);
  }
  return parsed;
}

export const readSubagentTranscript = readTranscriptFile;
export const readTranscript = readTranscriptFile;
export const parseTranscript = parseTranscriptJsonl;

function parseSubagentStartRecord(
  record: Record<string, unknown>,
): SubagentStartRecord | undefined {
  if (
    typeof record.subagentType !== "string" ||
    !(SUBAGENT_TYPES as readonly string[]).includes(record.subagentType) ||
    typeof record.sessionId !== "string" ||
    typeof record.prompt !== "string" ||
    typeof record.startedAt !== "string"
  ) {
    return undefined;
  }
  if (
    record.toolCallId !== undefined &&
    typeof record.toolCallId !== "string"
  ) {
    return undefined;
  }
  if (record.planId !== undefined && typeof record.planId !== "string") {
    return undefined;
  }
  if (record.nodeId !== undefined && typeof record.nodeId !== "string") {
    return undefined;
  }
  if (
    record.attempt !== undefined &&
    (typeof record.attempt !== "number" ||
      !Number.isInteger(record.attempt) ||
      record.attempt < 1)
  ) {
    return undefined;
  }
  return {
    type: "subagent_start",
    subagentType: record.subagentType as SubagentType,
    sessionId: record.sessionId,
    ...(record.toolCallId === undefined
      ? {}
      : { toolCallId: record.toolCallId }),
    ...(record.planId === undefined ? {} : { planId: record.planId }),
    ...(record.nodeId === undefined ? {} : { nodeId: record.nodeId }),
    ...(record.attempt === undefined ? {} : { attempt: record.attempt }),
    prompt: record.prompt,
    startedAt: record.startedAt,
  };
}

function parseTranscriptUsage(value: unknown): Usage | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const { inputTokens, outputTokens, totalTokens } = record;
  if (
    typeof inputTokens !== "number" ||
    typeof outputTokens !== "number" ||
    typeof totalTokens !== "number"
  ) {
    return undefined;
  }
  return { inputTokens, outputTokens, totalTokens };
}

function parseSubagentResult(value: unknown): SubagentTaskResult | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const transcriptPath =
    typeof record.transcriptPath === "string"
      ? { transcriptPath: record.transcriptPath }
      : {};
  if (
    record.transcriptPath !== undefined &&
    typeof record.transcriptPath !== "string"
  ) {
    return undefined;
  }

  switch (record.status) {
    case "completed": {
      if (
        typeof record.summary !== "string" ||
        !isStringArray(record.findings) ||
        (record.files_touched !== undefined &&
          !isStringArray(record.files_touched)) ||
        (record.next_steps !== undefined && !isStringArray(record.next_steps))
      ) {
        return undefined;
      }
      return {
        status: "completed",
        summary: record.summary,
        findings: record.findings,
        ...(record.files_touched === undefined
          ? {}
          : { files_touched: record.files_touched }),
        ...(record.next_steps === undefined
          ? {}
          : { next_steps: record.next_steps }),
        ...transcriptPath,
      };
    }
    case "budget_exceeded": {
      if (
        typeof record.summary !== "string" ||
        !isStringArray(record.findings)
      ) {
        return undefined;
      }
      return {
        status: "budget_exceeded",
        summary: record.summary,
        findings: record.findings,
        ...transcriptPath,
      };
    }
    case "cancelled":
    case "error": {
      if (typeof record.error !== "string") {
        return undefined;
      }
      return {
        status: record.status,
        error: record.error,
        ...transcriptPath,
      };
    }
    default: {
      return undefined;
    }
  }
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
  );
}

function inferWorkspaceRootFromPath(filePath: string): string | undefined {
  let current = path.dirname(path.resolve(filePath));
  while (true) {
    if (path.basename(current) === ".mini-agent") {
      return path.dirname(current);
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}
