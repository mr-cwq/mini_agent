import { readFile } from "node:fs/promises";
import {
  type CompactionSummary,
  compactionSummarySchema,
} from "./compaction.js";
import type { ContentPart, Message, Usage } from "./types.js";
import { addUsage, emptyUsage } from "./usage.js";
import { sameFilesystemPath } from "./workspace-path.js";

/**
 * The decoded `session_start` record. This is the only record every session
 * file must have, so it doubles as the header for every consumer.
 */
export interface SessionHeader {
  id: string;
  createdAt: string;
  model?: string;
  profile?: string;
  workspaceRoot?: string;
}

export interface ScannedCompaction {
  summary: CompactionSummary;
  keptMessages: Message[];
  /** Number of valid message records that preceded the compaction record. */
  messageIndex: number;
}

/**
 * Everything one JSONL scan can yield. Listing, resume, and id resolution all
 * compose this shape instead of decoding the file themselves.
 */
export interface ScannedSession {
  header: SessionHeader;
  messages: Message[];
  usage: Usage;
  warnings: string[];
  compaction?: ScannedCompaction;
  /** Latest `run_start` that carried both a model and a profile. */
  latestRun?: { model: string; profile: string };
  /** Effective model from the latest session or run start, for summaries. */
  model?: string;
  /** Effective profile from the latest session or run start, for summaries. */
  profile?: string;
  messageCount: number;
  runCount: number;
}

export type SessionReadResult =
  | { ok: true; session: ScannedSession }
  | { ok: false; reason: "missing_start" | "invalid_start" };

export type JsonlEntry =
  | { lineNumber: number; record: Record<string, unknown> }
  | { lineNumber: number; malformed: true };

/**
 * The single tolerant JSONL decoder: blank lines are skipped, malformed lines
 * and non-object values are reported with their 1-based line number, and
 * everything else is yielded in file order. Callers own record-type warnings.
 */
export function decodeSessionJsonl(content: string): JsonlEntry[] {
  const entries: JsonlEntry[] = [];
  const lines = content.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") {
      continue;
    }
    const lineNumber = index + 1;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      entries.push({ lineNumber, malformed: true });
      continue;
    }
    if (!isRecord(record)) {
      entries.push({ lineNumber, malformed: true });
      continue;
    }
    entries.push({ lineNumber, record });
  }
  return entries;
}

/**
 * Reads one session JSONL file exactly once and decodes every record it needs.
 * Malformed records become warnings; an unusable header fails the scan so
 * callers can skip the file (listing, id lookup) or report it (path resume).
 */
export async function readSessionFile(
  filePath: string,
): Promise<SessionReadResult> {
  const content = await readFile(filePath, "utf8");
  let header: SessionHeader | undefined;
  let latestRun: { model: string; profile: string } | undefined;
  let compaction: ScannedCompaction | undefined;
  let model: string | undefined;
  let profile: string | undefined;
  const messages: Message[] = [];
  const warnings: string[] = [];
  let usage = emptyUsage();
  let messageCount = 0;
  let runCount = 0;

  for (const entry of decodeSessionJsonl(content)) {
    if ("malformed" in entry) {
      warnings.push(
        `Skipped malformed session record at line ${entry.lineNumber}.`,
      );
      continue;
    }
    const { lineNumber, record } = entry;

    switch (record.type) {
      case "session_start": {
        // The first session_start is decisive, matching how a session header
        // is defined. Later ones are ignored along with other legacy records.
        if (header !== undefined) {
          break;
        }
        if (typeof record.id !== "string") {
          return { ok: false, reason: "invalid_start" };
        }
        const startModel = stringOrUndefined(record.model);
        const startProfile = stringOrUndefined(record.profile);
        const workspaceRoot = stringOrUndefined(record.workspaceRoot);
        header = {
          id: record.id,
          createdAt:
            typeof record.createdAt === "string" ? record.createdAt : "",
          ...(startModel === undefined ? {} : { model: startModel }),
          ...(startProfile === undefined ? {} : { profile: startProfile }),
          ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
        };
        model = startModel;
        profile = startProfile;
        break;
      }
      case "message": {
        messageCount += 1;
        const message = parseMessage(record.message);
        if (message) {
          messages.push(message);
        } else {
          warnings.push(`Skipped malformed message at line ${lineNumber}.`);
        }
        break;
      }
      case "compaction": {
        const parsed = parseCompaction(record);
        if (parsed) {
          // The latest valid compaction supersedes earlier ones.
          compaction = { ...parsed, messageIndex: messages.length };
        } else {
          warnings.push(
            `Skipped malformed compaction record at line ${lineNumber}.`,
          );
        }
        break;
      }
      case "usage": {
        const parsedUsage = parseUsage(record.usage);
        if (parsedUsage) {
          usage = addUsage(usage, parsedUsage);
        } else {
          warnings.push(
            `Skipped malformed usage record at line ${lineNumber}.`,
          );
        }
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
        if (runModel !== undefined && runProfile !== undefined) {
          latestRun = { model: runModel, profile: runProfile };
        }
        break;
      }
      case "run_end":
      case "session_end": {
        // Legacy and current terminal records carry no resumable context.
        break;
      }
      default: {
        // Unknown record types are forward-compatible and ignored. Delegation
        // records are additive audit facts: Stage 1 writes them but reconstructs
        // no graph state, so they never touch messages or usage.
        break;
      }
    }
  }

  if (header === undefined) {
    return { ok: false, reason: "missing_start" };
  }

  return {
    ok: true,
    session: {
      header,
      messages,
      usage,
      warnings,
      messageCount,
      runCount,
      ...(compaction === undefined ? {} : { compaction }),
      ...(latestRun === undefined ? {} : { latestRun }),
      ...(model === undefined ? {} : { model }),
      ...(profile === undefined ? {} : { profile }),
    },
  };
}

/**
 * Reconstructs the resumable conversation from a scan: the latest compaction
 * event's kept messages plus every message recorded after it, with an
 * incomplete trailing tool call removed.
 */
export function reconstructResumeMessages(session: ScannedSession): {
  messages: Message[];
  warnings: string[];
} {
  // The latest compaction event supersedes earlier ones: its kept messages
  // plus every message recorded after it are the context the run actually
  // used. Raw records stay in the file for audit.
  const activeMessages = session.compaction
    ? [
        ...session.compaction.keptMessages,
        ...session.messages.slice(session.compaction.messageIndex),
      ]
    : session.messages;
  const warnings: string[] = [];
  const messages = trimIncompleteTail(activeMessages, warnings);
  return { messages, warnings };
}

export interface SessionMismatchOptions {
  workspaceRoot?: string;
  model?: string;
  profile?: string;
}

export function collectSessionMismatches(
  session: ScannedSession,
  options: SessionMismatchOptions,
): string[] {
  const mismatches: string[] = [];
  const { header } = session;

  if (
    options.workspaceRoot !== undefined &&
    header.workspaceRoot !== undefined &&
    !sameFilesystemPath(header.workspaceRoot, options.workspaceRoot)
  ) {
    mismatches.push(
      `workspace ${header.workspaceRoot} does not match ${options.workspaceRoot}`,
    );
  }

  const sessionModel = session.latestRun?.model ?? header.model;
  if (
    options.model !== undefined &&
    sessionModel !== undefined &&
    options.model !== sessionModel
  ) {
    mismatches.push(`model ${sessionModel} does not match ${options.model}`);
  }

  const sessionProfile = session.latestRun?.profile ?? header.profile;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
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

  const inputTokens = parseUsageToken(value.inputTokens);
  const outputTokens = parseUsageToken(value.outputTokens);
  const totalTokens = parseUsageToken(value.totalTokens);
  if (
    inputTokens === undefined ||
    outputTokens === undefined ||
    totalTokens === undefined
  ) {
    return undefined;
  }

  const usage: Usage = { inputTokens, outputTokens, totalTokens };
  for (const field of [
    "cacheReadInputTokens",
    "cacheWriteInputTokens",
    "reasoningTokens",
  ] as const) {
    const raw = value[field];
    if (raw === undefined) {
      continue;
    }
    const parsed = parseUsageToken(raw);
    if (parsed === undefined) {
      return undefined;
    }
    usage[field] = parsed;
  }

  if (value.source !== undefined) {
    if (value.source !== "provider" && value.source !== "estimated") {
      return undefined;
    }
    usage.source = value.source;
  }

  return usage;
}

function parseUsageToken(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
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
