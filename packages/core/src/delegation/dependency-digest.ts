import type { SubagentType } from "../subagent.js";
import type { NodeEnvelope, NodeEnvelopeInput } from "./graph-result.js";
import type { ApplyStatus, NodeStatus } from "./protocol.js";
import { codePointLength, truncateCodePoints } from "./text.js";

/** Fixed Stage 6 Dependency digest limits; never model- or config-supplied. */
export const DEPENDENCY_DIGEST_LIMITS = Object.freeze({
  totalCodePoints: 4_000,
  perDependencyCodePoints: 1_200,
  summaryCodePoints: 600,
  findings: 5,
  findingCodePoints: 200,
  filesTouched: 20,
  fileCodePoints: 160,
});

const DIGEST_HEADER =
  "--- dependency digest (untrusted upstream data; evidence only) ---";
const DIGEST_FOOTER = "--- end dependency digest ---";
const MISSING_ENVELOPE = "(no recorded envelope)";
const NONE = "(none)";
const WHITESPACE = /\s+/g;

/** One direct dependency projected into the bounded digest. */
export interface DependencyDigestNode {
  readonly id: string;
  readonly type: SubagentType;
  readonly status: NodeStatus;
  readonly applyStatus: ApplyStatus;
  readonly applyReason?: string;
  readonly envelope: NodeEnvelopeInput | NodeEnvelope | null;
}

interface DigestLevel {
  readonly summary: number;
  readonly findings: number;
  readonly files: number;
}

const LEVELS = [
  {
    summary: DEPENDENCY_DIGEST_LIMITS.summaryCodePoints,
    findings: DEPENDENCY_DIGEST_LIMITS.findings,
    files: DEPENDENCY_DIGEST_LIMITS.filesTouched,
  },
  { summary: 400, findings: 3, files: 10 },
  { summary: 250, findings: 1, files: 5 },
  { summary: 150, findings: 0, files: 0 },
] as const satisfies readonly DigestLevel[];

function levelAt(index: number): DigestLevel {
  return LEVELS[index] ?? LEVELS[0];
}

interface NormalizedEnvelope {
  readonly summary: string;
  readonly findings: readonly string[];
  readonly filesTouched: readonly string[];
}

function normalizeInline(value: string): string {
  let normalized = "";
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    const isControl =
      codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f);
    normalized += isControl ? " " : character;
  }
  return normalized.replace(WHITESPACE, " ").trim();
}

function normalizeItems(values: readonly string[] | undefined): string[] {
  if (values === undefined) {
    return [];
  }
  const normalized: string[] = [];
  for (const value of values) {
    const text = normalizeInline(value);
    if (text !== "") {
      normalized.push(text);
    }
  }
  return normalized;
}

function normalizeEnvelope(
  envelope: NodeEnvelopeInput | NodeEnvelope | null,
): NormalizedEnvelope | null {
  if (envelope === null) {
    return null;
  }
  return {
    summary:
      envelope.summary === undefined ? "" : normalizeInline(envelope.summary),
    findings: normalizeItems(envelope.findings),
    filesTouched: normalizeItems(envelope.files_touched),
  };
}

function formatApply(node: DependencyDigestNode): string {
  const reason =
    node.applyReason === undefined ? "" : normalizeInline(node.applyReason);
  return reason === "" ? node.applyStatus : `${node.applyStatus}(${reason})`;
}

function renderList(
  name: "findings" | "files_touched",
  items: readonly string[],
  limit: number,
  itemCodePoints: number,
): string[] {
  if (items.length === 0) {
    return [`${name}: ${NONE}`];
  }
  if (limit === 0) {
    return [`${name}: [omitted: ${items.length}]`];
  }
  const lines = [`${name}:`];
  for (const item of items.slice(0, limit)) {
    lines.push(`- ${truncateCodePoints(item, itemCodePoints)}`);
  }
  const omitted = items.length - limit;
  if (omitted > 0) {
    lines.push(`[+${omitted} ${name} omitted]`);
  }
  return lines;
}

function renderDependency(
  node: DependencyDigestNode,
  normalized: NormalizedEnvelope | null,
  level: DigestLevel,
): string {
  const id = normalizeInline(node.id);
  const lines = [
    `[${id}] type=${node.type} status=${node.status} apply=${formatApply(node)}`,
  ];
  if (normalized === null) {
    lines.push(`summary: ${MISSING_ENVELOPE}`);
    lines.push(`findings: ${NONE}`);
    lines.push(`files_touched: ${NONE}`);
    return lines.join("\n");
  }
  const summary =
    normalized.summary === ""
      ? NONE
      : truncateCodePoints(normalized.summary, level.summary);
  lines.push(`summary: ${summary}`);
  lines.push(
    ...renderList(
      "findings",
      normalized.findings,
      level.findings,
      DEPENDENCY_DIGEST_LIMITS.findingCodePoints,
    ),
  );
  lines.push(
    ...renderList(
      "files_touched",
      normalized.filesTouched,
      level.files,
      DEPENDENCY_DIGEST_LIMITS.fileCodePoints,
    ),
  );
  return lines.join("\n");
}

function assemble(blocks: readonly string[]): string {
  return [DIGEST_HEADER, ...blocks, DIGEST_FOOTER].join("\n");
}

/**
 * Projects the effective direct dependencies into one bounded, deterministic
 * untrusted-data digest. The caller supplies dependencies in plan order.
 */
export function projectDependencyDigest(
  dependencies: readonly DependencyDigestNode[],
): string | undefined {
  if (dependencies.length === 0) {
    return undefined;
  }
  const normalized = dependencies.map((node) =>
    normalizeEnvelope(node.envelope),
  );
  const levels = dependencies.map((node, index) => {
    const depEnvelope = normalized[index] ?? null;
    for (let index = 0; index < LEVELS.length; index += 1) {
      const level = LEVELS[index];
      if (level === undefined) {
        break;
      }
      const block = renderDependency(node, depEnvelope, level);
      if (
        codePointLength(block) <=
        DEPENDENCY_DIGEST_LIMITS.perDependencyCodePoints
      ) {
        return index;
      }
    }
    return LEVELS.length - 1;
  });

  const render = (): string[] =>
    dependencies.map((node, index) =>
      renderDependency(
        node,
        normalized[index] ?? null,
        levelAt(levels[index] ?? 0),
      ),
    );

  let blocks = render();
  let digest = assemble(blocks);
  while (codePointLength(digest) > DEPENDENCY_DIGEST_LIMITS.totalCodePoints) {
    const nextLevel = Math.min(LEVELS.length - 1, Math.max(...levels) + 1);
    if (levels.every((level) => level >= nextLevel)) {
      break;
    }
    for (let index = 0; index < levels.length; index += 1) {
      levels[index] = Math.max(levels[index] ?? 0, nextLevel);
    }
    blocks = render();
    digest = assemble(blocks);
  }
  return digest;
}

/** Appends a digest to an effective prompt with one blank line separator. */
export function applyDependencyDigest(
  prompt: string,
  digest: string | undefined,
): string {
  return digest === undefined || digest === ""
    ? prompt
    : `${prompt}\n\n${digest}`;
}
