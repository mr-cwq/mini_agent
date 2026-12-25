import { randomUUID } from "node:crypto";
import { appendFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { ApprovalResolution } from "./approval.js";
import {
  normalizeProviderAttemptTrace,
  type ProviderAttemptTrace,
} from "./attempt-trace.js";
import type { CheckpointOutcome } from "./checkpoint.js";
import type { CompactionSummary } from "./compaction.js";
import type { GraphRecord } from "./delegation/records.js";
import { MiniAgentError } from "./errors.js";
import type { CompactionEvent, DoneReason } from "./events.js";
import { MediaArtifactStore } from "./media-artifacts.js";
import type { PermissionMode } from "./permissions.js";
import { ensurePrivateDirectory } from "./private-dir.js";
import {
  formatZodIssues,
  type ProviderIdentity,
  providerIdentitySchema,
} from "./provider-schemas.js";
import {
  collectSessionMismatches,
  readSessionFile,
  reconstructResumeMessages,
  type ScannedSession,
  SESSION_FORMAT_VERSION,
  type SessionReadResult,
} from "./session-reader.js";
import type { Message, TodoItem, Usage } from "./types.js";
import { inferWorkspaceRootFromPath } from "./workspace-path.js";

const SESSION_FILE_SUFFIX = ".jsonl";

export class SessionError extends MiniAgentError {}

/** The session's workspace, model, or profile does not match this runtime. */
export class SessionMismatchError extends SessionError {
  readonly code = "session_mismatch" as const;
}

export interface SessionLoadOptions {
  cwd?: string;
  workspaceRoot?: string;
  model?: string;
  profile?: string;
  /** Expected provider identity; validated when the session persists one. */
  provider?: ProviderIdentity;
  force?: boolean;
  /** Materialize artifact media into inline bytes on load (default true). */
  hydrateMedia?: boolean;
}

export interface LoadedSession {
  store: SessionStore;
  id: string;
  createdAt: string;
  path: string;
  messages: Message[];
  usage: Usage;
  warnings: string[];
  compactionSummary?: CompactionSummary;
}

export interface SessionSummary {
  id: string;
  /** Missing when the session file has no timestamp and its mtime is unreadable. */
  createdAt?: string;
  path: string;
  model?: string;
  profile?: string;
  messageCount: number;
  runCount: number;
  formatVersion: number;
  provider?: ProviderIdentity;
  /** Non-empty scan warnings, including unsupported future format versions. */
  warnings?: string[];
}

/**
 * Lists persisted sessions newest first. Malformed files are skipped rather
 * than failing the listing.
 */
export async function listRecentSessions(
  directory: string,
  limit = 10,
): Promise<SessionSummary[]> {
  if (limit <= 0) {
    return [];
  }

  const names = await listSessionFiles(directory);
  const summaries: SessionSummary[] = [];
  for (const name of names) {
    const filePath = path.join(directory, name);
    const result = await scanIfReadable(filePath);
    if (!result) {
      continue;
    }

    let createdAt = result.header.createdAt;
    if (createdAt === "") {
      try {
        createdAt = (await stat(filePath)).mtime.toISOString();
      } catch {
        createdAt = "";
      }
    }

    summaries.push({
      id: result.header.id,
      ...(createdAt === "" ? {} : { createdAt }),
      path: filePath,
      messageCount: result.messageCount,
      runCount: result.runCount,
      formatVersion: result.formatVersion,
      ...(result.model === undefined ? {} : { model: result.model }),
      ...(result.profile === undefined ? {} : { profile: result.profile }),
      ...(result.provider === undefined ? {} : { provider: result.provider }),
      ...(result.warnings.length > 0 ? { warnings: [...result.warnings] } : {}),
    });
  }

  summaries.sort((left, right) => {
    const byCreatedAt = (right.createdAt ?? "").localeCompare(
      left.createdAt ?? "",
    );
    return byCreatedAt === 0
      ? right.path.localeCompare(left.path)
      : byCreatedAt;
  });

  return summaries.slice(0, limit);
}

interface ResolvedSession {
  path: string;
  session: ScannedSession;
}

export interface SessionMeta {
  model: string;
  profile: string;
  permissionMode: PermissionMode;
  workspaceRoot: string;
  cwd: string;
  provider?: ProviderIdentity;
}

export type RunStartMeta = Pick<
  SessionMeta,
  "model" | "profile" | "permissionMode" | "provider"
> & {
  runId: string;
  startedAt: string;
};

export type SessionRunEndReason = DoneReason | "error";

export interface RunEndMeta {
  runId: string;
  endedAt: string;
  reason: SessionRunEndReason;
  error?: string;
}

export type CompactionRecord = Omit<CompactionEvent, "type">;

export class SessionStore {
  readonly id: string;
  readonly createdAt: string;
  readonly workspaceRoot: string;
  private readonly filePath: string;
  private readonly mediaStore: MediaArtifactStore;
  private writeQueue: Promise<void> = Promise.resolve();

  private constructor(
    filePath: string,
    id: string,
    createdAt: string,
    workspaceRoot: string,
  ) {
    this.filePath = filePath;
    this.id = id;
    this.createdAt = createdAt;
    this.workspaceRoot = workspaceRoot;
    this.mediaStore = new MediaArtifactStore(workspaceRoot);
  }

  static async create(
    directory: string,
    meta: SessionMeta,
  ): Promise<SessionStore> {
    const provider = validatedSessionProvider(meta.provider, "session_start");
    await ensurePrivateDirectory(directory);
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const timestamp = createdAt.replace(/[:.]/g, "-");
    const filePath = path.join(
      directory,
      `${timestamp}-${id.slice(0, 8)}.jsonl`,
    );
    const workspaceRoot = path.resolve(meta.workspaceRoot || meta.cwd);
    const store = new SessionStore(filePath, id, createdAt, workspaceRoot);

    await store.append({
      type: "session_start",
      id,
      createdAt,
      ...meta,
      formatVersion: SESSION_FORMAT_VERSION,
      ...(provider === undefined ? {} : { provider }),
    });

    return store;
  }

  /**
   * Load an existing session from a `.jsonl` path, a full session id, or a
   * unique id prefix. The returned store appends to the same file without
   * writing another `session_start`.
   */
  static async load(
    directory: string,
    reference: string,
    options: SessionLoadOptions = {},
  ): Promise<LoadedSession> {
    const resolved = await resolveSessionFile(
      directory,
      reference,
      options.cwd,
    );
    const session = resolved.session;
    if (session.unsupportedFormatVersion) {
      throw new SessionError(
        `Session ${session.header.id} uses an unsupported session format version ${session.header.formatVersion} (maximum supported: ${SESSION_FORMAT_VERSION}).`,
      );
    }
    const reconstructed = reconstructResumeMessages(session);
    const warnings = [...session.warnings, ...reconstructed.warnings];

    const mismatches = collectSessionMismatches(session, options);
    if (mismatches.length > 0) {
      const detail = mismatches.join("; ");
      if (options.force) {
        warnings.push(
          `Resuming session ${session.header.id} despite mismatch: ${detail}.`,
        );
      } else {
        throw new SessionMismatchError(
          `Session ${session.header.id} has a runtime mismatch: ${detail}. Resume with force to override.`,
        );
      }
    }

    const workspaceRoot = resolveSessionWorkspaceRoot(
      resolved.path,
      directory,
      session.header,
      options,
    );
    const messages =
      options.hydrateMedia === false
        ? reconstructed.messages
        : await new MediaArtifactStore(workspaceRoot).hydrateMessages(
            reconstructed.messages,
          );

    return {
      store: new SessionStore(
        resolved.path,
        session.header.id,
        session.header.createdAt,
        workspaceRoot,
      ),
      id: session.header.id,
      createdAt: session.header.createdAt,
      path: resolved.path,
      messages,
      usage: session.usage,
      warnings,
      ...(session.compaction
        ? { compactionSummary: session.compaction.summary }
        : {}),
    };
  }

  get path(): string {
    return this.filePath;
  }

  /** Hydrates artifact media refs for provider materialization. */
  hydrateMessages(messages: Message[]): Promise<Message[]> {
    return this.mediaStore.hydrateMessages(messages);
  }

  /** Alias matching resume/provider materialization vocabulary. */
  materializeMessages(messages: Message[]): Promise<Message[]> {
    return this.hydrateMessages(messages);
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
      appendFile(this.filePath, `${JSON.stringify(record)}\n`, "utf8"),
    );
  }

  private appendRecord(record: unknown): Promise<void> {
    return appendFile(this.filePath, `${JSON.stringify(record)}\n`, "utf8");
  }

  async recordRunStart(meta: RunStartMeta): Promise<void> {
    const provider = validatedSessionProvider(meta.provider, "run_start");
    await this.append({
      type: "run_start",
      ...meta,
      ...(provider === undefined ? {} : { provider }),
    });
  }

  recordRunEnd(meta: RunEndMeta): Promise<void> {
    return this.append({ type: "run_end", ...meta });
  }

  recordMessage(message: Message): Promise<void> {
    return this.enqueue(async () => {
      const persisted = await this.mediaStore.externalizeMessage(message);
      await this.appendRecord({ type: "message", message: persisted });
    });
  }

  recordUsage(usage: Usage): Promise<void> {
    return this.append({ type: "usage", usage });
  }

  /**
   * Appends one additive, non-resumable provider attempt trace audit record.
   * The trace is normalized and bounded before persistence; readers ignore the
   * record for messages, usage, compaction, and resume validation.
   */
  async recordProviderAttemptTrace(trace: ProviderAttemptTrace): Promise<void> {
    const normalized = normalizeProviderAttemptTrace(trace);
    await this.append({
      type: "provider_attempt_trace",
      trace: normalized,
    });
  }

  recordTodoUpdate(todos: TodoItem[]): Promise<void> {
    return this.append({ type: "todo", todos });
  }

  recordCompaction(record: CompactionRecord): Promise<void> {
    return this.enqueue(async () => {
      const keptMessages = await this.mediaStore.externalizeMessages(
        record.keptMessages,
      );
      await this.appendRecord({
        type: "compaction",
        summary: record.summary,
        coveredCount: record.coveredCount,
        keptMessages,
      });
    });
  }

  recordCheckpoint(outcome: CheckpointOutcome): Promise<void> {
    return this.append({
      type: "checkpoint",
      ...outcome,
    });
  }

  /**
   * Appends one already-stamped delegation audit record. Records reach this
   * seam complete, so the store only owns ordering and durability.
   */
  recordDelegation(record: GraphRecord): Promise<void> {
    return this.append(record);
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

function looksLikeSessionPath(reference: string): boolean {
  return (
    reference.endsWith(SESSION_FILE_SUFFIX) ||
    path.isAbsolute(reference) ||
    reference.includes("/") ||
    reference.includes("\\")
  );
}

/**
 * Resolves a session reference (full id, unique prefix, or `.jsonl` path) to
 * its file path using the same rules as session resume.
 */
export async function resolveSessionPath(
  directory: string,
  reference: string,
  cwd: string = process.cwd(),
): Promise<string> {
  return (await resolveSessionFile(directory, reference, cwd)).path;
}

/**
 * Lists `.jsonl` session file paths in a directory, sorted by file name.
 * A missing directory is empty.
 */
export async function listSessionPaths(directory: string): Promise<string[]> {
  const names = await listSessionFiles(directory);
  return names.map((name) => path.join(directory, name));
}

async function resolveSessionFile(
  directory: string,
  reference: string,
  cwd: string = process.cwd(),
): Promise<ResolvedSession> {
  if (looksLikeSessionPath(reference)) {
    const candidate = path.resolve(cwd, reference);
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(candidate);
    } catch {
      throw new SessionError(`Session file not found: ${candidate}`);
    }
    if (!info.isFile()) {
      throw new SessionError(`Session path is not a file: ${candidate}`);
    }
    const result = await readSessionFile(candidate);
    if (!result.ok) {
      throw sessionStartError(candidate, result.reason);
    }
    return { path: candidate, session: result.session };
  }

  const names = await listSessionFiles(directory);
  const candidates: ResolvedSession[] = [];
  for (const name of names) {
    const filePath = path.join(directory, name);
    const session = await scanIfReadable(filePath);
    if (session) {
      candidates.push({ path: filePath, session });
    }
  }

  const exact = candidates.filter(
    (candidate) => candidate.session.header.id === reference,
  );
  const matches =
    exact.length > 0
      ? exact
      : candidates.filter((candidate) =>
          candidate.session.header.id.startsWith(reference),
        );

  if (matches.length === 1) {
    const match = matches[0];
    if (match) {
      return match;
    }
  }

  if (matches.length > 1) {
    const listing = matches
      .map((match) => `  ${match.session.header.id} (${match.path})`)
      .join("\n");
    throw new SessionError(
      `Ambiguous session prefix "${reference}". Matches:\n${listing}`,
    );
  }

  throw new SessionError(
    `Session "${reference}" was not found in ${directory}.`,
  );
}

async function listSessionFiles(directory: string): Promise<string[]> {
  try {
    const names = await readdir(directory);
    return names
      .filter((name) => name.endsWith(SESSION_FILE_SUFFIX))
      .sort((left, right) => left.localeCompare(right));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

/**
 * Scans one candidate with the shared reader, treating an unreadable or
 * headerless file as absent. This keeps listing and id lookup tolerant while
 * spending only one read per file.
 */
async function scanIfReadable(
  filePath: string,
): Promise<ScannedSession | undefined> {
  let result: SessionReadResult;
  try {
    result = await readSessionFile(filePath);
  } catch {
    return undefined;
  }
  return result.ok ? result.session : undefined;
}

function sessionStartError(
  filePath: string,
  reason: "missing_start" | "invalid_start",
): SessionError {
  return reason === "invalid_start"
    ? new SessionError(
        `Session file ${filePath} has an invalid session_start record.`,
      )
    : new SessionError(
        `Session file ${filePath} is missing a session_start record.`,
      );
}

function validatedSessionProvider(
  provider: ProviderIdentity | undefined,
  recordLabel: string,
): ProviderIdentity | undefined {
  if (provider === undefined) {
    return undefined;
  }
  const parsed = providerIdentitySchema.safeParse(provider);
  if (!parsed.success) {
    throw new SessionError(
      `Invalid ${recordLabel} provider identity: ${formatZodIssues(parsed.error.issues)}.`,
    );
  }
  return parsed.data;
}

function resolveSessionWorkspaceRoot(
  filePath: string,
  directory: string,
  header: ScannedSession["header"],
  options: SessionLoadOptions,
): string {
  if (options.workspaceRoot !== undefined) {
    return path.resolve(options.workspaceRoot);
  }
  if (header.workspaceRoot !== undefined) {
    return path.resolve(header.workspaceRoot);
  }
  if (options.cwd !== undefined) {
    return path.resolve(options.cwd);
  }
  const inferred = inferWorkspaceRootFromPath(filePath);
  return inferred ?? path.resolve(directory, "..", "..");
}
