import { randomUUID } from "node:crypto";
import { appendFile } from "node:fs/promises";
import path from "node:path";
import type { ApprovalResolution } from "./approval.js";
import type { CheckpointOutcome } from "./checkpoint.js";
import type { DoneReason } from "./events.js";
import { ensurePrivateDirectory } from "./private-dir.js";
import type { Message, TodoItem, Usage } from "./types.js";

export interface SessionMeta {
  model: string;
  profile: string;
  permissionMode: string;
  workspaceRoot: string;
  cwd: string;
}

export interface RunStartMeta {
  runId: string;
  startedAt: string;
  model: string;
  profile: string;
  permissionMode: string;
}

export type SessionRunEndReason = DoneReason | "error";

export interface RunEndMeta {
  runId: string;
  endedAt: string;
  reason: SessionRunEndReason;
  error?: string;
}

export class SessionStore {
  readonly id: string;
  readonly createdAt: string;
  private readonly filePath: string;
  private writeQueue: Promise<void> = Promise.resolve();

  private constructor(filePath: string, id: string, createdAt: string) {
    this.filePath = filePath;
    this.id = id;
    this.createdAt = createdAt;
  }

  static async create(
    directory: string,
    meta: SessionMeta,
  ): Promise<SessionStore> {
    await ensurePrivateDirectory(directory);
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const timestamp = createdAt.replace(/[:.]/g, "-");
    const filePath = path.join(
      directory,
      `${timestamp}-${id.slice(0, 8)}.jsonl`,
    );
    const store = new SessionStore(filePath, id, createdAt);

    await store.append({
      type: "session_start",
      id,
      createdAt,
      ...meta,
    });

    return store;
  }

  get path(): string {
    return this.filePath;
  }

  private append(record: unknown): Promise<void> {
    const write = this.writeQueue.then(() =>
      appendFile(this.filePath, `${JSON.stringify(record)}\n`, "utf8"),
    );
    this.writeQueue = write.catch(() => undefined);
    return write;
  }

  recordRunStart(meta: RunStartMeta): Promise<void> {
    return this.append({ type: "run_start", ...meta });
  }

  recordRunEnd(meta: RunEndMeta): Promise<void> {
    return this.append({
      type: "run_end",
      runId: meta.runId,
      endedAt: meta.endedAt,
      reason: meta.reason,
      ...(meta.error === undefined ? {} : { error: meta.error }),
    });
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
      ...outcome,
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
}

/** @deprecated Use SessionStore. */
export { SessionStore as SessionRecorder };
