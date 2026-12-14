import { randomUUID } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { ApprovalResolution } from "./approval.js";
import type { CheckpointOutcome } from "./checkpoint.js";
import type { DoneReason } from "./events.js";
import type { Message, TodoItem, Usage } from "./types.js";

export interface SessionMeta {
  model: string;
  profile: string;
  permissionMode: string;
  workspaceRoot: string;
  cwd: string;
}

export class SessionRecorder {
  readonly id: string;
  readonly createdAt: string;
  private readonly filePath: string;

  private constructor(filePath: string, id: string, createdAt: string) {
    this.filePath = filePath;
    this.id = id;
    this.createdAt = createdAt;
  }

  static async create(
    directory: string,
    meta: SessionMeta,
  ): Promise<SessionRecorder> {
    await mkdir(directory, { recursive: true });
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const timestamp = createdAt.replace(/[:.]/g, "-");
    const filePath = path.join(
      directory,
      `${timestamp}-${id.slice(0, 8)}.jsonl`,
    );
    const recorder = new SessionRecorder(filePath, id, createdAt);

    await recorder.append({
      type: "session_start",
      id,
      createdAt,
      ...meta,
    });

    return recorder;
  }

  get path(): string {
    return this.filePath;
  }

  private async append(record: unknown): Promise<void> {
    await appendFile(this.filePath, `${JSON.stringify(record)}\n`, "utf8");
  }

  recordMessage(message: Message): Promise<void> {
    return this.append({ type: "message", message });
  }

  recordUsage(usage: Usage): Promise<void> {
    return this.append({ type: "usage", usage });
  }

  recordTodoUpdate(todos: TodoItem[]): Promise<void> {
    return this.append({ type: "todo", todos });
  }

  recordCheckpoint(outcome: CheckpointOutcome): Promise<void> {
    return this.append({
      type: "checkpoint",
      checkpointId: outcome.checkpointId,
      complete: outcome.complete,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
    });
  }

  recordApproval(resolution: ApprovalResolution): Promise<void> {
    return this.append({
      type: "approval",
      toolName: resolution.request.toolName,
      callId: resolution.request.callId,
      outcome: resolution.outcome,
      ...(resolution.outcome === "allowed" ? { scope: resolution.scope } : {}),
      preview: resolution.request.preview,
    });
  }

  close(reason: DoneReason | "error", error?: string): Promise<void> {
    return this.append({
      type: "session_end",
      reason,
      ...(error ? { error } : {}),
    });
  }
}
