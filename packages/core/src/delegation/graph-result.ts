import type { SubagentType } from "../subagent.js";
import type { Usage } from "../types.js";
import {
  isBaselineFingerprint,
  isSafeRelativePosixPath,
  MAX_WORKTREE_RELATIVE_PATH,
} from "./isolation-paths.js";
import {
  type ApplyStatus,
  countGraphStatuses,
  type GraphCounts,
  type GraphStatus,
  type NodeStatus,
  PLAN_LIMITS,
  PROTOCOL_VERSION,
} from "./protocol.js";
import { codePointLength, jsonByteLength, truncateCodePoints } from "./text.js";

// Caps are measured on compact JSON, but the projector only builds objects;
// it never slices serialized text, so the final serialization is valid JSON.
const GRAPH_SUMMARY_CODE_POINTS = 4_000;
const ENVELOPE_SUMMARY_CODE_POINTS = 2_000;
const ENVELOPE_FINDINGS = 20;
const ENVELOPE_FINDING_CODE_POINTS = 500;
const ENVELOPE_FILES = 50;
const ENVELOPE_FILE_CODE_POINTS = 300;
const ENVELOPE_NEXT_STEPS = 10;
const ENVELOPE_NEXT_STEP_CODE_POINTS = 500;
const ENVELOPE_ERROR_CODE_POINTS = 1_000;
const NODE_ERROR_CODE_POINTS = 1_000;
const APPLY_ERROR_CODE_POINTS = 1_000;
const APPLY_REASON_CODE_POINTS = 200;
const RESULT_WARNING_CODE_POINTS = 500;

export class GraphResultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GraphResultError";
  }
}

export type NodeEnvelopeStatus =
  "completed" | "budget_exceeded" | "cancelled" | "error";

export interface NodeEnvelopeInput {
  status: NodeEnvelopeStatus;
  summary?: string;
  findings?: readonly string[];
  files_touched?: readonly string[];
  next_steps?: readonly string[];
  error?: string;
}

export interface NodeEnvelope {
  status: NodeEnvelopeStatus;
  summary?: string;
  findings?: string[];
  files_touched?: string[];
  next_steps?: string[];
  error?: string;
  omitted?: true;
}

export interface NodeError {
  code: string;
  message: string;
  /** Optional structured context; consumers must ignore unknown keys. */
  details?: Record<string, unknown>;
}

export interface NodeTimings {
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
}

export interface GraphTimings {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
}

export interface ApplyResultInput {
  status: ApplyStatus;
  reason?: string;
  error?: NodeError | null;
  conflictRef?: string | null;
}

export interface ApplyResult {
  status: ApplyStatus;
  reason?: string;
  error: NodeError | null;
  conflictRef: string | null;
}

export type WorktreeEvidenceStatus = "preserved" | "removed";

export interface NodeWorktreeEvidence {
  path: string;
  baselineFingerprint: string;
  status: WorktreeEvidenceStatus;
}

export type NodeWorktreeEvidenceInput = NodeWorktreeEvidence;

export interface GraphNodeResultInput {
  id: string;
  type: SubagentType;
  status: NodeStatus;
  apply: ApplyResultInput;
  usage: Usage;
  timings: NodeTimings;
  transcriptPath: string | null;
  worktree?: NodeWorktreeEvidenceInput | null;
  envelope: NodeEnvelopeInput | null;
  error: NodeError | null;
  blockedBy?: readonly string[];
}

export interface NodeOmitted {
  findings: number;
  filesTouched: number;
  nextSteps: number;
  summaryShortened: boolean;
}

export interface GraphNodeResultEntry {
  id: string;
  type: SubagentType;
  status: NodeStatus;
  apply: ApplyResult;
  usage: Usage;
  timings: NodeTimings;
  transcriptPath: string | null;
  worktree?: NodeWorktreeEvidence;
  envelope: NodeEnvelope | null;
  error: NodeError | null;
  blockedBy?: string[];
  omitted?: NodeOmitted;
}

export interface GraphTruncation {
  applied: boolean;
  capBytes: number;
  finalBytes: number;
  rounds: string[];
}

export interface GraphResultInput {
  planId: string;
  status: GraphStatus;
  usage: Usage;
  timings: GraphTimings;
  nodes: readonly GraphNodeResultInput[];
  warnings?: readonly string[];
  /** Workspace-relative Transcript index pointer when the artifact was written. */
  transcriptIndexPath?: string;
}

export interface GraphResult {
  protocolVersion: typeof PROTOCOL_VERSION;
  planId: string;
  status: GraphStatus;
  counts: GraphCounts;
  usage: Usage;
  timings: GraphTimings;
  summary: string;
  nodes: GraphNodeResultEntry[];
  warnings?: string[];
  transcriptIndexPath?: string;
  truncation?: GraphTruncation;
}

/**
 * Projects one node envelope to the protocol's bounded fields. Durable
 * `node_finished` records use the same caps so an audit trail can never carry
 * an unbounded model envelope.
 */
export function boundNodeEnvelope(input: NodeEnvelopeInput): NodeEnvelope {
  return capNodeEnvelope(input, {
    findings: 0,
    filesTouched: 0,
    nextSteps: 0,
    summaryShortened: false,
  }).envelope;
}

/**
 * Projects the engine's terminal facts into the model-facing Graph result.
 * The input node order is the plan order and is preserved.
 */
export function projectGraphResult(input: GraphResultInput): GraphResult {
  if (input.status === "running") {
    throw new GraphResultError(
      "A model-facing graph result requires a terminal status.",
    );
  }

  const nodes = input.nodes.map((node) => projectNode(node));
  const counts = countGraphStatuses(
    nodes.map((node) => ({
      status: node.status,
      applyStatus: node.apply.status,
    })),
  );
  const warnings = boundResultWarnings(input.warnings ?? []);
  const summary = buildSummary(
    input.planId,
    input.status,
    counts,
    nodes,
    GRAPH_SUMMARY_CODE_POINTS,
  );
  const rounds: string[] = [];
  if (summary.dropped > 0) {
    rounds.push("summary_drop_lines");
  }
  if (summary.shortened) {
    rounds.push("summary_truncated");
  }

  const result: GraphResult = {
    protocolVersion: PROTOCOL_VERSION,
    planId: input.planId,
    status: input.status,
    counts,
    usage: input.usage,
    timings: input.timings,
    summary: summary.summary,
    nodes,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(input.transcriptIndexPath !== undefined
      ? { transcriptIndexPath: input.transcriptIndexPath }
      : {}),
  };

  if (
    rounds.length > 0 ||
    jsonByteLength(result) > PLAN_LIMITS.maxGraphResultBytes
  ) {
    const truncation: GraphTruncation = {
      applied: true,
      capBytes: PLAN_LIMITS.maxGraphResultBytes,
      // A fixed 5-digit placeholder keeps the measured width stable once the
      // real final byte count replaces it.
      finalBytes: 99_999,
      rounds,
    };
    result.truncation = truncation;
    if (jsonByteLength(result) > PLAN_LIMITS.maxGraphResultBytes) {
      reduceGraphResult(result, truncation);
    }
    truncation.finalBytes = jsonByteLength(result);
    if (jsonByteLength(result) > PLAN_LIMITS.maxGraphResultBytes) {
      throw new GraphResultError(
        `Graph result exceeds the ${PLAN_LIMITS.maxGraphResultBytes}-byte cap without removable content.`,
      );
    }
  }

  return result;
}

function reduceGraphResult(
  result: GraphResult,
  truncation: GraphTruncation,
): void {
  const fits = (): boolean =>
    jsonByteLength(result) <= PLAN_LIMITS.maxGraphResultBytes;

  const round = (name: string, mutate: () => boolean): boolean => {
    if (!mutate()) {
      return false;
    }
    truncation.rounds.push(name);
    return fits();
  };

  const rounds: Array<[string, () => boolean]> = [
    ["drop_next_steps", () => dropEnvelopeField(result, "next_steps")],
    ["drop_files_touched", () => dropEnvelopeField(result, "files_touched")],
    ["drop_findings", () => dropEnvelopeField(result, "findings")],
    ["shorten_summary", () => shortenEnvelopes(result, 1_000)],
    ["shorten_summary_500", () => shortenEnvelopes(result, 500)],
    ["shorten_summary_200", () => shortenEnvelopes(result, 200)],
    ["minimal_envelope", () => minimalEnvelopes(result)],
    ["graph_summary_2000", () => shortenGraphSummary(result, 2_000)],
    ["graph_summary_1000", () => shortenGraphSummary(result, 1_000)],
    ["shorten_node_errors", () => shortenNodeErrors(result, 200)],
    ["minimal_all_envelopes", () => minimalEnvelopes(result)],
    ["graph_summary_final_1000", () => shortenGraphSummary(result, 1_000)],
  ];

  for (const [name, mutate] of rounds) {
    if (round(name, mutate)) {
      return;
    }
  }
}

function dropEnvelopeField(
  result: GraphResult,
  field: "findings" | "files_touched" | "next_steps",
): boolean {
  let changed = false;

  for (const entry of result.nodes) {
    const envelope = entry.envelope;
    const items = envelope?.[field];
    if (!envelope || !items) {
      continue;
    }

    const omitted = ensureOmitted(entry);
    if (field === "findings") {
      omitted.findings += items.length;
    } else if (field === "files_touched") {
      omitted.filesTouched += items.length;
    } else {
      omitted.nextSteps += items.length;
    }
    delete envelope[field];
    changed = true;
  }

  return changed;
}

function shortenEnvelopes(result: GraphResult, limit: number): boolean {
  let changed = false;

  for (const entry of result.nodes) {
    const envelope = entry.envelope;
    if (!envelope?.summary) {
      continue;
    }
    const summary = truncateCodePoints(envelope.summary, limit);
    if (summary === envelope.summary) {
      continue;
    }
    envelope.summary = summary;
    ensureOmitted(entry).summaryShortened = true;
    changed = true;
  }

  return changed;
}

function minimalEnvelopes(result: GraphResult): boolean {
  let changed = false;

  for (const entry of result.nodes) {
    const envelope = entry.envelope;
    if (!envelope || envelope.omitted === true) {
      continue;
    }
    entry.envelope = { status: envelope.status, omitted: true };
    changed = true;
  }

  return changed;
}

function shortenGraphSummary(result: GraphResult, limit: number): boolean {
  const summary = truncateCodePoints(result.summary, limit);
  if (summary === result.summary) {
    return false;
  }
  result.summary = summary;
  return true;
}

function shortenNodeErrors(result: GraphResult, limit: number): boolean {
  let changed = false;

  for (const entry of result.nodes) {
    if (entry.error) {
      const message = truncateCodePoints(entry.error.message, limit);
      if (message !== entry.error.message) {
        entry.error = { ...entry.error, message };
        changed = true;
      }
    }
    if (entry.apply.error) {
      const message = truncateCodePoints(entry.apply.error.message, limit);
      if (message !== entry.apply.error.message) {
        entry.apply.error = { code: entry.apply.error.code, message };
        changed = true;
      }
    }
  }

  return changed;
}

function ensureOmitted(entry: GraphNodeResultEntry): NodeOmitted {
  entry.omitted ??= {
    findings: 0,
    filesTouched: 0,
    nextSteps: 0,
    summaryShortened: false,
  };
  return entry.omitted;
}

function normalizeWorktreeEvidence(
  worktree: NodeWorktreeEvidenceInput | null,
  nodeId: string,
): NodeWorktreeEvidence | undefined {
  if (worktree === null) {
    return undefined;
  }
  if (
    !isSafeRelativePosixPath(worktree.path, {
      maxLength: MAX_WORKTREE_RELATIVE_PATH,
    }) ||
    !isBaselineFingerprint(worktree.baselineFingerprint) ||
    (worktree.status !== "preserved" && worktree.status !== "removed")
  ) {
    throw new GraphResultError(
      `Node "${nodeId}" has invalid worktree evidence.`,
    );
  }
  return {
    path: worktree.path,
    baselineFingerprint: worktree.baselineFingerprint,
    status: worktree.status,
  };
}

function projectNode(node: GraphNodeResultInput): GraphNodeResultEntry {
  const omitted: NodeOmitted = {
    findings: 0,
    filesTouched: 0,
    nextSteps: 0,
    summaryShortened: false,
  };
  const worktree = normalizeWorktreeEvidence(node.worktree ?? null, node.id);
  const cappedEnvelope = capEnvelope(node.envelope, omitted);
  const nodeError = capError(node.error, NODE_ERROR_CODE_POINTS);
  const applyError = capError(
    node.apply.error ?? null,
    APPLY_ERROR_CODE_POINTS,
  );
  let envelope = cappedEnvelope.envelope;

  const makeEntry = (): GraphNodeResultEntry => ({
    id: node.id,
    type: node.type,
    status: node.status,
    apply: {
      status: node.apply.status,
      ...(node.apply.reason !== undefined && node.apply.reason !== ""
        ? {
            reason: truncateCodePoints(
              node.apply.reason,
              APPLY_REASON_CODE_POINTS,
            ),
          }
        : {}),
      error: applyError.error,
      conflictRef: node.apply.conflictRef ?? null,
    },
    usage: node.usage,
    timings: node.timings,
    transcriptPath: node.transcriptPath,
    ...(worktree ? { worktree } : {}),
    envelope: envelope ? cloneEnvelope(envelope) : null,
    error: nodeError.error,
    ...(node.blockedBy !== undefined && node.status === "blocked"
      ? { blockedBy: [...node.blockedBy] }
      : {}),
    ...(hasOmitted(omitted) ? { omitted: { ...omitted } } : {}),
  });

  let entry = makeEntry();
  if (jsonByteLength(entry) <= PLAN_LIMITS.maxNodeResultBytes) {
    return entry;
  }

  const mutations: Array<() => boolean> = [
    () => {
      if (!envelope?.next_steps) {
        return false;
      }
      omitted.nextSteps += envelope.next_steps.length;
      delete envelope.next_steps;
      return true;
    },
    () => {
      if (!envelope?.files_touched) {
        return false;
      }
      omitted.filesTouched += envelope.files_touched.length;
      delete envelope.files_touched;
      return true;
    },
    () => {
      if (!envelope?.findings) {
        return false;
      }
      omitted.findings += envelope.findings.length;
      delete envelope.findings;
      return true;
    },
    () => shortenEnvelopeSummary(1_000, omitted),
    () => shortenEnvelopeSummary(500, omitted),
    () => shortenEnvelopeSummary(200, omitted),
    () => {
      if (!envelope || envelope.omitted === true) {
        return false;
      }
      envelope = { status: envelope.status, omitted: true };
      return true;
    },
  ];

  for (const mutate of mutations) {
    if (!mutate()) {
      continue;
    }
    entry = makeEntry();
    if (jsonByteLength(entry) <= PLAN_LIMITS.maxNodeResultBytes) {
      return entry;
    }
  }

  // transcriptPath and conflictRef are never truncated; fail closed rather
  // than emit a misleading pointer.
  throw new GraphResultError(
    `Node "${node.id}" exceeds the ${PLAN_LIMITS.maxNodeResultBytes}-byte cap without truncatable content.`,
  );

  function shortenEnvelopeSummary(limit: number, draft: NodeOmitted): boolean {
    if (!envelope?.summary) {
      return false;
    }
    const next = truncateCodePoints(envelope.summary, limit);
    if (next === envelope.summary) {
      return false;
    }
    envelope.summary = next;
    draft.summaryShortened = true;
    return true;
  }
}

function capEnvelope(
  input: NodeEnvelopeInput | null,
  omitted: NodeOmitted,
): { envelope: NodeEnvelope | null; changed: boolean } {
  if (!input) {
    return { envelope: null, changed: false };
  }
  return capNodeEnvelope(input, omitted);
}

function capNodeEnvelope(
  input: NodeEnvelopeInput,
  omitted: NodeOmitted,
): { envelope: NodeEnvelope; changed: boolean } {
  let changed = false;
  const summary =
    input.summary !== undefined
      ? truncateCodePoints(input.summary, ENVELOPE_SUMMARY_CODE_POINTS)
      : undefined;
  if (summary !== input.summary) {
    changed = true;
    omitted.summaryShortened = true;
  }

  const findings = capItems(
    input.findings,
    ENVELOPE_FINDINGS,
    ENVELOPE_FINDING_CODE_POINTS,
  );
  if (findings) {
    omitted.findings += findings.dropped;
    changed = changed || findings.changed;
  }

  const files = capItems(
    input.files_touched,
    ENVELOPE_FILES,
    ENVELOPE_FILE_CODE_POINTS,
  );
  if (files) {
    omitted.filesTouched += files.dropped;
    changed = changed || files.changed;
  }

  const nextSteps = capItems(
    input.next_steps,
    ENVELOPE_NEXT_STEPS,
    ENVELOPE_NEXT_STEP_CODE_POINTS,
  );
  if (nextSteps) {
    omitted.nextSteps += nextSteps.dropped;
    changed = changed || nextSteps.changed;
  }

  const error =
    input.error !== undefined
      ? truncateCodePoints(input.error, ENVELOPE_ERROR_CODE_POINTS)
      : undefined;
  if (error !== input.error) {
    changed = true;
  }

  return {
    envelope: {
      status: input.status,
      ...(summary !== undefined ? { summary } : {}),
      ...(findings ? { findings: findings.items } : {}),
      ...(files ? { files_touched: files.items } : {}),
      ...(nextSteps ? { next_steps: nextSteps.items } : {}),
      ...(error !== undefined ? { error } : {}),
    },
    changed,
  };
}

function capItems(
  items: readonly string[] | undefined,
  maxItems: number,
  maxCodePoints: number,
): { items: string[]; dropped: number; changed: boolean } | undefined {
  if (items === undefined) {
    return undefined;
  }

  const kept = items
    .slice(0, maxItems)
    .map((item) => truncateCodePoints(item, maxCodePoints));
  let changed = items.length > maxItems;

  for (let index = 0; index < kept.length; index += 1) {
    const original = items[index];
    if (original !== undefined && kept[index] !== original) {
      changed = true;
    }
  }

  return {
    items: kept,
    dropped: Math.max(0, items.length - maxItems),
    changed,
  };
}

function capError(
  error: NodeError | null,
  limit: number,
): { error: NodeError | null; changed: boolean } {
  if (!error) {
    return { error: null, changed: false };
  }

  const message = truncateCodePoints(error.message, limit);
  return {
    error: {
      code: error.code,
      message,
      ...(error.details !== undefined ? { details: { ...error.details } } : {}),
    },
    changed: message !== error.message,
  };
}

function cloneEnvelope(envelope: NodeEnvelope): NodeEnvelope {
  return {
    status: envelope.status,
    ...(envelope.summary !== undefined ? { summary: envelope.summary } : {}),
    ...(envelope.findings !== undefined
      ? { findings: [...envelope.findings] }
      : {}),
    ...(envelope.files_touched !== undefined
      ? { files_touched: [...envelope.files_touched] }
      : {}),
    ...(envelope.next_steps !== undefined
      ? { next_steps: [...envelope.next_steps] }
      : {}),
    ...(envelope.error !== undefined ? { error: envelope.error } : {}),
    ...(envelope.omitted !== undefined ? { omitted: envelope.omitted } : {}),
  };
}

function hasOmitted(omitted: NodeOmitted): boolean {
  return (
    omitted.findings > 0 ||
    omitted.filesTouched > 0 ||
    omitted.nextSteps > 0 ||
    omitted.summaryShortened
  );
}

function buildSummary(
  planId: string,
  status: GraphStatus,
  counts: GraphCounts,
  nodes: readonly GraphNodeResultEntry[],
  maxCodePoints: number,
): { summary: string; dropped: number; shortened: boolean } {
  const lines = [
    `Plan ${planId}: ${status}`,
    `Nodes: ${counts.total} total, ${counts.nodes.completed} completed, ${counts.nodes.failed} failed, ${counts.nodes.blocked} blocked, ${counts.nodes.cancelled} cancelled, ${counts.nodes.budget_exceeded} budget exceeded, ${counts.nodes.interrupted} interrupted`,
  ];
  let shortened = false;

  for (const node of nodes) {
    let line = `- ${node.id} ${node.type}: ${node.status}`;
    if (node.type === "implementer") {
      line += `; apply ${node.apply.status}`;
      if (node.apply.error) {
        const code = truncateCodePoints(node.apply.error.code, 64);
        shortened = shortened || code !== node.apply.error.code;
        line += `; ${code}`;
      }
    }
    if (node.error) {
      const code = truncateCodePoints(node.error.code, 64);
      shortened = shortened || code !== node.error.code;
      line += `; ${code}`;
    }
    lines.push(line);
  }

  let dropped = 0;
  while (
    codePointLength(lines.join("\n")) > maxCodePoints &&
    lines.length > 2
  ) {
    lines.pop();
    dropped += 1;
  }
  const note = dropped > 0 ? `… ${dropped} node lines omitted` : "";
  let body = lines.join("\n");
  if (note !== "") {
    const available = Math.max(0, maxCodePoints - codePointLength(note) - 1);
    const fittedBody = truncateCodePoints(body, available);
    if (fittedBody !== body) {
      shortened = true;
    }
    body = fittedBody;
    return { summary: `${body}\n${note}`, dropped, shortened };
  }

  let summary = body;
  if (codePointLength(summary) > maxCodePoints) {
    summary = truncateCodePoints(summary, maxCodePoints);
    shortened = true;
  }

  return { summary, dropped, shortened };
}

/** Caps result warnings to 9 entries of 500 code points plus an overflow note. */
export function boundResultWarnings(warnings: readonly string[]): string[] {
  const bounded = warnings
    .slice(0, 9)
    .map((warning) => truncateCodePoints(warning, RESULT_WARNING_CODE_POINTS));
  if (warnings.length > 9) {
    bounded.push(`${warnings.length - 9} more warnings omitted.`);
  }
  return bounded;
}

/** Code-point cap the Graph result applies to each warning entry. */
export function boundResultWarning(warning: string): string {
  return truncateCodePoints(warning, RESULT_WARNING_CODE_POINTS);
}
