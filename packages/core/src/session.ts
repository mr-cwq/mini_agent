import { randomUUID } from "node:crypto";
import { appendFile, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { ApprovalResolution } from "./approval.js";
import type { CheckpointOutcome } from "./checkpoint.js";
import {
  type CompactionSummary,
  compactionSummarySchema,
} from "./compaction.js";
import { MiniAgentError } from "./errors.js";
import type { CompactionEvent, DoneReason } from "./events.js";
import type { PermissionMode } from "./permissions.js";
import { ensurePrivateDirectory } from "./private-dir.js";
import type { ContentPart, Message, TodoItem, Usage } from "./types.js";
import { addUsage, emptyUsage } from "./usage.js";

const SESSION_FILE_SUFFIX = ".jsonl";

export class SessionError extends MiniAgentError {}

export interface SessionLoadOptions {
  cwd?: string;
  workspaceRoot?: string;
  model?: string;
  profile?: string;
  force?: boolean;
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
    const summary = await readSessionSummary(path.join(directory, name));
    if (summary) {
      summaries.push(summary);
    }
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

interface ParsedCompaction {
  summary: CompactionSummary;
  keptMessages: Message[];
  /** Number of message records that preceded the compaction event. */
  messageIndex: number;
}

interface ParsedSession {
  id: string;
  createdAt: string;
  model?: string;
  profile?: string;
  workspaceRoot?: string;
  latestRun?: { model: string; profile: string };
  messages: Message[];
  usage: Usage;
  warnings: string[];
  compaction?: ParsedCompaction;
}

interface SessionCandidate {
  id: string;
  path: string;
}

export interface SessionMeta {
  model: string;
  profile: string;
  permissionMode: PermissionMode;
  workspaceRoot: string;
  cwd: string;
}

export type RunStartMeta = Pick<
  SessionMeta,
  "model" | "profile" | "permissionMode"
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
    const filePath = await resolveSessionFile(
      directory,
      reference,
      options.cwd,
    );
    const parsed = await parseSessionFile(filePath);
    const warnings = [...parsed.warnings];
    // The latest compaction event supersedes earlier ones: its kept messages
    // plus every message recorded after it are the context the run actually
    // used. Raw records stay in the file for audit.
    const activeMessages = parsed.compaction
      ? [
          ...parsed.compaction.keptMessages,
          ...parsed.messages.slice(parsed.compaction.messageIndex),
        ]
      : parsed.messages;
    const messages = trimIncompleteTail(activeMessages, warnings);

    const mismatches = collectMismatches(parsed, options);
    if (mismatches.length > 0) {
      const detail = mismatches.join("; ");
      if (options.force) {
        warnings.push(
          `Resuming session ${parsed.id} despite mismatch: ${detail}.`,
        );
      } else {
        throw new SessionError(
          `Session ${parsed.id} has a runtime mismatch: ${detail}. Resume with force to override.`,
        );
      }
    }

    return {
      store: new SessionStore(filePath, parsed.id, parsed.createdAt),
      id: parsed.id,
      createdAt: parsed.createdAt,
      path: filePath,
      messages,
      usage: parsed.usage,
      warnings,
      ...(parsed.compaction
        ? { compactionSummary: parsed.compaction.summary }
        : {}),
    };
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
    return this.append({ type: "run_end", ...meta });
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

  recordCompaction(record: CompactionRecord): Promise<void> {
    return this.append({
      type: "compaction",
      summary: record.summary,
      coveredCount: record.coveredCount,
      keptMessages: record.keptMessages,
    });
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function looksLikeSessionPath(reference: string): boolean {
  return (
    reference.endsWith(SESSION_FILE_SUFFIX) ||
    path.isAbsolute(reference) ||
    reference.includes("/") ||
    reference.includes("\\")
  );
}

async function resolveSessionFile(
  directory: string,
  reference: string,
  cwd: string = process.cwd(),
): Promise<string> {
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
    return candidate;
  }

  const names = await listSessionFiles(directory);
  const candidates: SessionCandidate[] = [];
  for (const name of names) {
    const filePath = path.join(directory, name);
    const id = await readSessionId(filePath);
    if (id !== undefined) {
      candidates.push({ id, path: filePath });
    }
  }

  const exact = candidates.filter((candidate) => candidate.id === reference);
  const matches =
    exact.length > 0
      ? exact
      : candidates.filter((candidate) => candidate.id.startsWith(reference));

  if (matches.length === 1) {
    const match = matches[0];
    if (match) {
      return match.path;
    }
  }

  if (matches.length > 1) {
    const listing = matches
      .map((match) => `  ${match.id} (${match.path})`)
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

async function readSessionId(filePath: string): Promise<string | undefined> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch {
    return undefined;
  }

  for (const line of content.split(/\r?\n/)) {
    if (line.trim() === "") {
      continue;
    }
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      isRecord(record) &&
      record.type === "session_start" &&
      typeof record.id === "string"
    ) {
      return record.id;
    }
  }

  return undefined;
}

async function readSessionSummary(
  filePath: string,
): Promise<SessionSummary | undefined> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch {
    return undefined;
  }

  let id: string | undefined;
  let createdAt = "";
  let model: string | undefined;
  let profile: string | undefined;
  let messageCount = 0;
  let runCount = 0;

  for (const line of content.split(/\r?\n/)) {
    if (line.trim() === "") {
      continue;
    }
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(record)) {
      continue;
    }

    switch (record.type) {
      case "session_start": {
        if (id !== undefined) {
          break;
        }
        if (typeof record.id !== "string") {
          return undefined;
        }
        id = record.id;
        createdAt =
          typeof record.createdAt === "string" ? record.createdAt : "";
        model = stringOrUndefined(record.model);
        profile = stringOrUndefined(record.profile);
        break;
      }
      case "run_start": {
        runCount += 1;
        const runModel = stringOrUndefined(record.model);
        const runProfile = stringOrUndefined(record.profile);
        if (runModel !== undefined) {
          model = runModel;
        }
        if (runProfile !== undefined) {
          profile = runProfile;
        }
        break;
      }
      case "message": {
        messageCount += 1;
        break;
      }
      default: {
        break;
      }
    }
  }

  if (id === undefined) {
    return undefined;
  }

  if (createdAt === "") {
    try {
      createdAt = (await stat(filePath)).mtime.toISOString();
    } catch {
      createdAt = "";
    }
  }

  return {
    id,
    ...(createdAt === "" ? {} : { createdAt }),
    path: filePath,
    messageCount,
    runCount,
    ...(model === undefined ? {} : { model }),
    ...(profile === undefined ? {} : { profile }),
  };
}

async function parseSessionFile(filePath: string): Promise<ParsedSession> {
  const content = await readFile(filePath, "utf8");
  const parsed: ParsedSession = {
    id: "",
    createdAt: "",
    messages: [],
    usage: emptyUsage(),
    warnings: [],
  };
  let sawStart = false;

  const lines = content.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") {
      continue;
    }

    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      parsed.warnings.push(
        `Skipped malformed session record at line ${index + 1}.`,
      );
      continue;
    }
    if (!isRecord(record)) {
      parsed.warnings.push(
        `Skipped malformed session record at line ${index + 1}.`,
      );
      continue;
    }

    switch (record.type) {
      case "session_start": {
        if (sawStart) {
          break;
        }
        if (typeof record.id !== "string") {
          throw new SessionError(
            `Session file ${filePath} has an invalid session_start record.`,
          );
        }
        sawStart = true;
        parsed.id = record.id;
        parsed.createdAt =
          typeof record.createdAt === "string" ? record.createdAt : "";
        parsed.model = stringOrUndefined(record.model);
        parsed.profile = stringOrUndefined(record.profile);
        parsed.workspaceRoot = stringOrUndefined(record.workspaceRoot);
        break;
      }
      case "message": {
        const message = parseMessage(record.message);
        if (message) {
          parsed.messages.push(message);
        } else {
          parsed.warnings.push(
            `Skipped malformed message at line ${index + 1}.`,
          );
        }
        break;
      }
      case "compaction": {
        const compaction = parseCompaction(record);
        if (compaction) {
          parsed.compaction = {
            ...compaction,
            messageIndex: parsed.messages.length,
          };
        } else {
          parsed.warnings.push(
            `Skipped malformed compaction record at line ${index + 1}.`,
          );
        }
        break;
      }
      case "usage": {
        const usage = parseUsage(record.usage);
        if (usage) {
          parsed.usage = addUsage(parsed.usage, usage);
        }
        break;
      }
      case "run_start": {
        const model = stringOrUndefined(record.model);
        const profile = stringOrUndefined(record.profile);
        if (model !== undefined && profile !== undefined) {
          parsed.latestRun = { model, profile };
        }
        break;
      }
      case "run_end":
      case "session_end": {
        break;
      }
      default: {
        break;
      }
    }
  }

  if (!sawStart) {
    throw new SessionError(
      `Session file ${filePath} is missing a session_start record.`,
    );
  }

  return parsed;
}

function parseMessage(value: unknown): Message | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const role = value.role;
  if (role !== "user" && role !== "assistant" && role !== "tool") {
    return undefined;
  }
  if (!Array.isArray(value.parts)) {
    return undefined;
  }

  const parts: ContentPart[] = [];
  for (const part of value.parts) {
    if (!isRecord(part)) {
      return undefined;
    }
    switch (part.type) {
      case "text": {
        if (typeof part.text !== "string") {
          return undefined;
        }
        parts.push({ type: "text", text: part.text });
        break;
      }
      case "tool_call": {
        if (
          typeof part.id !== "string" ||
          typeof part.name !== "string" ||
          typeof part.arguments !== "string"
        ) {
          return undefined;
        }
        parts.push({
          type: "tool_call",
          id: part.id,
          name: part.name,
          arguments: part.arguments,
        });
        break;
      }
      case "tool_result": {
        if (
          typeof part.toolCallId !== "string" ||
          typeof part.content !== "string" ||
          typeof part.isError !== "boolean"
        ) {
          return undefined;
        }
        parts.push({
          type: "tool_result",
          toolCallId: part.toolCallId,
          content: part.content,
          isError: part.isError,
        });
        break;
      }
      default: {
        break;
      }
    }
  }

  return { role, parts };
}

function parseCompaction(
  value: Record<string, unknown>,
): { summary: CompactionSummary; keptMessages: Message[] } | undefined {
  const summary = compactionSummarySchema.safeParse(value.summary);
  if (
    !summary.success ||
    !Array.isArray(value.keptMessages) ||
    value.keptMessages.length === 0
  ) {
    return undefined;
  }

  const keptMessages: Message[] = [];
  for (const entry of value.keptMessages) {
    const message = parseMessage(entry);
    if (!message) {
      return undefined;
    }
    keptMessages.push(message);
  }

  return { summary: summary.data, keptMessages };
}

function parseUsage(value: unknown): Usage | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const { inputTokens, outputTokens, totalTokens } = value;
  if (
    typeof inputTokens !== "number" ||
    typeof outputTokens !== "number" ||
    typeof totalTokens !== "number"
  ) {
    return undefined;
  }

  return { inputTokens, outputTokens, totalTokens };
}

/**
 * A crash can leave a final assistant message that requests tools whose
 * results were never recorded. Removing the unmatched calls keeps the resumed
 * conversation valid; paired calls and their results are left untouched.
 */
function trimIncompleteTail(
  messages: Message[],
  warnings: string[],
): Message[] {
  const last = messages.at(-1);
  if (last?.role !== "assistant") {
    return messages;
  }

  const calls = last.parts.filter((part) => part.type === "tool_call");
  if (calls.length === 0) {
    return messages;
  }

  const keptParts = last.parts.filter((part) => part.type !== "tool_call");
  const trimmed = messages.slice(0, -1);
  if (keptParts.length > 0) {
    trimmed.push({ role: "assistant", parts: keptParts });
  }

  const names = calls.map((call) => call.name).filter((name) => name !== "");
  warnings.push(
    `Dropped ${calls.length} incomplete trailing tool call${
      calls.length === 1 ? "" : "s"
    }${names.length > 0 ? ` (${names.join(", ")})` : ""} from the resumed conversation.`,
  );
  return trimmed;
}

function collectMismatches(
  parsed: ParsedSession,
  options: SessionLoadOptions,
): string[] {
  const mismatches: string[] = [];

  if (
    options.workspaceRoot !== undefined &&
    parsed.workspaceRoot !== undefined &&
    !samePath(parsed.workspaceRoot, options.workspaceRoot)
  ) {
    mismatches.push(
      `workspace ${parsed.workspaceRoot} does not match ${options.workspaceRoot}`,
    );
  }

  const sessionModel = parsed.latestRun?.model ?? parsed.model;
  if (
    options.model !== undefined &&
    sessionModel !== undefined &&
    options.model !== sessionModel
  ) {
    mismatches.push(`model ${sessionModel} does not match ${options.model}`);
  }

  const sessionProfile = parsed.latestRun?.profile ?? parsed.profile;
  if (
    options.profile !== undefined &&
    sessionProfile !== undefined &&
    options.profile !== sessionProfile
  ) {
    mismatches.push(
      `profile ${sessionProfile} does not match ${options.profile}`,
    );
  }

  return mismatches;
}

function samePath(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  return process.platform === "win32"
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}
