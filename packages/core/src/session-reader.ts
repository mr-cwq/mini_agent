import { readFile } from "node:fs/promises";
import {
  type CompactionSummary,
  compactionSummarySchema,
} from "./compaction.js";
import {
  type ProviderIdentity,
  parsePersistedMessage,
  parseUsageValue,
  providerIdentitySchema,
} from "./provider-schemas.js";
import type { Message, Usage } from "./types.js";
import { addUsage, emptyUsage } from "./usage.js";
import { sameFilesystemPath } from "./workspace-path.js";

/** Format version written by this version of the agent. */
export const SESSION_FORMAT_VERSION = 2;
export const MIN_SUPPORTED_SESSION_FORMAT_VERSION = 1;
export const SUPPORTED_SESSION_FORMAT_VERSIONS = [
  MIN_SUPPORTED_SESSION_FORMAT_VERSION,
  SESSION_FORMAT_VERSION,
] as const;

/**
 * The decoded `session_start` record. This is the only record every session
 * file must have, so it doubles as the header for every consumer. Missing
 * `formatVersion` on older files reads as 1.
 */
export interface SessionHeader {
  id: string;
  createdAt: string;
  formatVersion: number;
  model?: string;
  profile?: string;
  workspaceRoot?: string;
  provider?: ProviderIdentity;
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
  /** Effective format version: missing on old files reads as 1. */
  formatVersion: number;
  /** True when the header declares a format version newer than supported. */
  unsupportedFormatVersion: boolean;
  /**
   * Effective provider identity: latest `run_start` identity when present,
   * otherwise the `session_start` identity.
   */
  provider?: ProviderIdentity;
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
  let effectiveProvider: ProviderIdentity | undefined;
  let model: string | undefined;
  let profile: string | undefined;
  const messages: Message[] = [];
  const warnings: string[] = [];
  const warnedUnknownRecordTypes = new Set<string>();
  let usage = emptyUsage();
  let messageCount = 0;
  let runCount = 0;

  records: for (const entry of decodeSessionJsonl(content)) {
    if ("malformed" in entry) {
      warnings.push(
        `Skipped malformed session record at line ${entry.lineNumber}.`,
      );
      continue;
    }
    const { lineNumber, record } = entry;
    const type = record.type;
    if (typeof type !== "string" || type === "") {
      warnings.push(`Skipped malformed session record at line ${lineNumber}.`);
      continue;
    }

    switch (type) {
      case "session_start": {
        // The first session_start is decisive, matching how a session header
        // is defined. Later ones are ignored along with other legacy records.
        if (header !== undefined) {
          break;
        }
        if (typeof record.id !== "string") {
          return { ok: false, reason: "invalid_start" };
        }
        const formatVersion = parseFormatVersion(record.formatVersion);
        if (formatVersion === undefined) {
          return { ok: false, reason: "invalid_start" };
        }
        const startModel = stringOrUndefined(record.model);
        const startProfile = stringOrUndefined(record.profile);
        const workspaceRoot = stringOrUndefined(record.workspaceRoot);
        const createdAt =
          typeof record.createdAt === "string" ? record.createdAt : "";

        if (formatVersion > SESSION_FORMAT_VERSION) {
          // Future formats may change later records: read only the header,
          // warn clearly, and stop interpreting the rest of the file.
          const provider = parseProviderIdentityTolerant(record.provider);
          effectiveProvider = provider;
          header = {
            id: record.id,
            createdAt,
            formatVersion,
            ...(startModel === undefined ? {} : { model: startModel }),
            ...(startProfile === undefined ? {} : { profile: startProfile }),
            ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
            ...(provider === undefined ? {} : { provider }),
          };
          warnings.push(unsupportedFormatVersionWarning(formatVersion));
          model = startModel;
          profile = startProfile;
          break records;
        }

        let provider: ProviderIdentity | undefined;
        if (record.provider !== undefined) {
          const parsed = providerIdentitySchema.safeParse(record.provider);
          if (!parsed.success) {
            return { ok: false, reason: "invalid_start" };
          }
          provider = parsed.data;
        }
        header = {
          id: record.id,
          createdAt,
          formatVersion,
          ...(startModel === undefined ? {} : { model: startModel }),
          ...(startProfile === undefined ? {} : { profile: startProfile }),
          ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
          ...(provider === undefined ? {} : { provider }),
        };
        effectiveProvider = provider;
        model = startModel;
        profile = startProfile;
        break;
      }
      case "message": {
        messageCount += 1;
        const parsed = parsePersistedMessage(record.message);
        if (parsed.ok && parsed.message !== undefined) {
          messages.push(parsed.message);
          for (const skipped of parsed.skippedPartTypes) {
            warnings.push(unknownPartWarning(skipped, lineNumber));
          }
        } else {
          warnings.push(`Skipped malformed message at line ${lineNumber}.`);
        }
        break;
      }
      case "compaction": {
        const parsed = parseCompaction(record, warnings, lineNumber);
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
        const parsedUsage = parseUsageValue(record.usage);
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
        if (record.provider !== undefined) {
          const parsed = providerIdentitySchema.safeParse(record.provider);
          if (parsed.success) {
            effectiveProvider = parsed.data;
          } else {
            warnings.push(
              `Skipped malformed provider identity in run_start record at line ${lineNumber}.`,
            );
          }
        }
        break;
      }
      case "run_end":
      case "session_end":
      case "todo":
      case "checkpoint":
      case "approval":
      case "provider_attempt_trace": {
        // Known records that carry no resumable context. Attempt traces are
        // additive audit facts and stay silently ignored.
        break;
      }
      default: {
        // Known delegation/graph records are additive audit facts: they stay
        // silently ignored so graph state is reconstructed elsewhere. Other
        // unknown record types warn once per distinct type.
        if (SILENT_DELEGATION_RECORD_TYPES.has(type)) {
          break;
        }
        if (!warnedUnknownRecordTypes.has(type)) {
          warnedUnknownRecordTypes.add(type);
          warnings.push(
            `Skipped unknown session record type ${JSON.stringify(type)} at line ${lineNumber}.`,
          );
        }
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
      formatVersion: header.formatVersion,
      unsupportedFormatVersion: header.formatVersion > SESSION_FORMAT_VERSION,
      ...(effectiveProvider === undefined
        ? {}
        : { provider: effectiveProvider }),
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
  provider?: ProviderIdentity;
}

export function collectSessionMismatches(
  session: ScannedSession,
  options: SessionMismatchOptions,
): string[] {
  const mismatches: string[] = [];
  const { header } = session;
  const sessionProvider = session.provider;
  const expectedProvider = options.provider;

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
  const providerModelMismatch =
    sessionProvider !== undefined &&
    expectedProvider !== undefined &&
    sessionProvider.model !== expectedProvider.model;
  const duplicateModelMismatch =
    sessionProvider !== undefined &&
    expectedProvider !== undefined &&
    providerModelMismatch &&
    sessionModel === sessionProvider.model &&
    options.model === expectedProvider.model;
  if (
    !duplicateModelMismatch &&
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

  if (sessionProvider !== undefined && expectedProvider !== undefined) {
    if (sessionProvider.connection !== expectedProvider.connection) {
      mismatches.push(
        `provider connection ${sessionProvider.connection} does not match ${expectedProvider.connection}`,
      );
    }
    if (sessionProvider.adapter !== expectedProvider.adapter) {
      mismatches.push(
        `provider adapter ${sessionProvider.adapter} does not match ${expectedProvider.adapter}`,
      );
    }
    if (providerModelMismatch) {
      mismatches.push(
        `provider model ${sessionProvider.model} does not match ${expectedProvider.model}`,
      );
    }
    if (
      sessionProvider.capabilityFingerprint !==
      expectedProvider.capabilityFingerprint
    ) {
      mismatches.push(
        `provider capability fingerprint ${sessionProvider.capabilityFingerprint} does not match ${expectedProvider.capabilityFingerprint}`,
      );
    }
  }

  return mismatches;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

const SILENT_DELEGATION_RECORD_TYPES: ReadonlySet<string> = new Set([
  "plan_started",
  "plan_rejected",
  "node_ready",
  "node_started",
  "node_finished",
  "graph_started",
  "graph_rejected",
  "graph_cancel_requested",
  "graph_finished",
  "graph_interrupted",
  "graph_result",
  "graph_resumed",
  "cancel_requested",
  "apply_started",
  "apply_prepared",
  "apply_finished",
  "apply_recovered",
  "apply_rollback_finished",
]);

function parseFormatVersion(value: unknown): number | undefined {
  if (value === undefined) {
    return 1;
  }
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < MIN_SUPPORTED_SESSION_FORMAT_VERSION
  ) {
    return undefined;
  }
  return value;
}

function parseProviderIdentityTolerant(
  value: unknown,
): ProviderIdentity | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = providerIdentitySchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function unsupportedFormatVersionWarning(formatVersion: number): string {
  return `Unsupported session format version ${formatVersion} (maximum supported: ${SESSION_FORMAT_VERSION}); only the session header was read.`;
}

function unknownPartWarning(type: string, lineNumber: number): string {
  return `Skipped unknown content part type ${JSON.stringify(type)} in message at line ${lineNumber}.`;
}

function parseCompaction(
  value: Record<string, unknown>,
  warnings: string[],
  lineNumber: number,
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
  const pendingWarnings: string[] = [];
  for (const entry of value.keptMessages) {
    const parsed = parsePersistedMessage(entry);
    if (!parsed.ok || parsed.message === undefined) {
      return undefined;
    }
    keptMessages.push(parsed.message);
    for (const skipped of parsed.skippedPartTypes) {
      pendingWarnings.push(unknownPartWarning(skipped, lineNumber));
    }
  }

  warnings.push(...pendingWarnings);
  return { summary: summary.data, keptMessages };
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
    trimmed.push({ ...last, parts: keptParts });
  }

  const names = calls.map((call) => call.name).filter((name) => name !== "");
  warnings.push(
    `Dropped ${calls.length} incomplete trailing tool call${
      calls.length === 1 ? "" : "s"
    }${names.length > 0 ? ` (${names.join(", ")})` : ""} from the resumed conversation.`,
  );
  return trimmed;
}
