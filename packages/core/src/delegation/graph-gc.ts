import type { Dirent, Stats } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { ConfigError } from "../errors.js";
import { sameFilesystemPath } from "../workspace-path.js";
import { ROLLBACK_ID_PATTERN } from "./apply-paths.js";
import { GitCommandError, runGit } from "./git.js";
import { errorMessage } from "./isolation-fs.js";
import {
  assertSafePlanId,
  isBaselineFingerprint,
  isGitObjectId,
  isSafePrivateDelegationRef,
  isSafeRelativePosixPath,
  worktreeRelativePath,
} from "./isolation-paths.js";
import {
  planIdsInRecords,
  type ReconstructedGraph,
  type ReconstructedRollback,
  type ReconstructionStatus,
  reconstructGraph,
  type ScannedDelegationRecord,
  scanDelegationRecords,
} from "./reconstruct.js";
import { rollbackArtifactPaths } from "./rollback.js";
import { transcriptIndexArtifactPath } from "./transcript-index.js";

export const GRAPH_GC_VERSION = 1;

const MS_PER_DAY = 86_400_000;
const MAX_GC_PATH_LENGTH = 4096;
const MAX_OLDER_THAN_DAYS = 100_000_000;
export const PRIVATE_DELEGATION_REF_PREFIX = "refs/mini-agent/delegation/";

const TERMINAL_GC_STATUSES: ReadonlySet<ReconstructionStatus> = new Set([
  "completed",
  "partial",
  "failed",
  "cancelled",
]);

export interface GraphGcFilters {
  session?: string;
  planId?: string;
  olderThanDays?: number;
  cutoff?: string;
  includeWorktrees?: boolean;
}

export interface GraphGcArtifactFile {
  path: string;
  bytes: number;
}

export interface GraphGcArchiveInventory {
  directory: string;
  exists: boolean;
  files: GraphGcArtifactFile[];
  fileCount: number;
  bytes: number;
}

export interface GraphGcTranscriptIndexInventory {
  path: string;
  exists: boolean;
  bytes?: number;
}

export interface GraphGcWorktreeInventory {
  nodeId: string;
  attempt: number;
  path: string;
  exists: boolean;
  retained: boolean;
  reclaimable?: true;
  removed?: true;
  dirty?: boolean;
  bytes?: number;
  warning?: string;
}

export type GraphGcRollbackManifestStatus =
  "in_progress" | "rolled_back" | "conflict" | "discarded" | "unknown";

export interface GraphGcRollbackManifest {
  rollbackId: string;
  manifestPath: string;
  status: GraphGcRollbackManifestStatus;
  settled: boolean;
  warning?: string;
}

export interface GraphGcPlanInventory {
  planId: string;
  status: ReconstructionStatus;
  graphAttempt: number;
  sessionPath: string;
  lastRecordAt: string | null;
  eligible: boolean;
  reasons: string[];
  warnings: string[];
  archive: GraphGcArchiveInventory;
  transcriptIndex: GraphGcTranscriptIndexInventory;
  privateRefs: string[];
  worktrees: GraphGcWorktreeInventory[];
  rollbacks: GraphGcRollbackManifest[];
  rollbackAudit: ReconstructedRollback[];
  bytes: number;
}

export interface GraphGcTotals {
  plans: number;
  eligiblePlans: number;
  archiveFiles: number;
  archiveBytes: number;
  worktrees: number;
  worktreeBytes: number;
  privateRefs: number;
  bytes: number;
}

export interface GraphGcDeleted {
  plans: string[];
  archiveDirectories: string[];
  privateRefs: string[];
  worktrees?: string[];
}

export interface GraphGcReport {
  gcVersion: typeof GRAPH_GC_VERSION;
  applied: boolean;
  filters: GraphGcFilters;
  plans: GraphGcPlanInventory[];
  totals: GraphGcTotals;
  warnings: string[];
  errors?: string[];
  deleted?: GraphGcDeleted;
  liveRun?: true;
}

export interface GraphGcPathResolution {
  readonly status: "ok" | "missing" | "unsafe";
  readonly absolute: string;
  readonly isDirectory?: boolean;
  readonly isFile?: boolean;
  readonly message?: string;
}

export interface GraphGcPrivateRefListing {
  readonly refs: readonly string[];
  /** Refs inside the plan namespace that fail the private-ref grammar. */
  readonly ignoredRefs?: readonly string[];
  readonly warning?: string;
}

export interface GraphGcInspectOptions {
  readonly workspaceRoot: string;
  readonly sessionPaths: readonly string[];
  /**
   * Additional session files used only to distinguish recorded plans from
   * unrecorded orphans when `sessionPaths` is narrowed by `--session`.
   */
  readonly orphanSessionPaths?: readonly string[];
  readonly session?: string;
  readonly planId?: string;
  readonly olderThanDays?: number;
  readonly includeWorktrees?: boolean;
  readonly now?: Date | string;
}

interface SessionScan {
  readonly path: string;
  readonly scan: ReturnType<typeof scanDelegationRecords>;
}

interface PlanDiscovery {
  readonly planId: string;
  readonly sessionPath: string;
  readonly scan: SessionScan;
  readonly lastRecordAt:
    | { readonly at: string; readonly ms: number }
    | undefined;
}

interface PlanReconstruction {
  readonly planId: string;
  readonly sessionPath: string;
  readonly graph: ReconstructedGraph;
  readonly lastRecordAt:
    | { readonly at: string; readonly ms: number }
    | undefined;
}

interface SafePathOk {
  readonly status: "ok";
  readonly absolute: string;
  readonly stats: Stats;
}

interface SafePathMissing {
  readonly status: "missing";
  readonly absolute: string;
}

interface SafePathUnsafe {
  readonly status: "unsafe";
  readonly absolute: string;
  readonly message: string;
}

type SafePathResult = SafePathOk | SafePathMissing | SafePathUnsafe;

interface SafeDirectoryListing {
  readonly exists: boolean;
  readonly unsafe: boolean;
  readonly entries: Dirent[];
  readonly warnings: string[];
}

interface SafeTreeInventory {
  readonly exists: boolean;
  readonly unsafe: boolean;
  readonly files: GraphGcArtifactFile[];
  readonly bytes: number;
  readonly warnings: string[];
}

interface RefInventory {
  readonly refs: string[];
  readonly warning?: string;
}

interface WorktreeIdentity {
  readonly nodeId: string;
  readonly attempt: number;
}

interface RollbackInspection {
  readonly manifests: GraphGcRollbackManifest[];
  readonly reasons: string[];
  readonly warnings: string[];
}

interface SafeFileRead {
  readonly status: "ok" | "missing" | "unsafe";
  readonly content?: string;
  readonly warning?: string;
}

/**
 * Parses and validates a non-negative integer day count for `--older-than`.
 * Fractional, negative, and non-numeric values fail closed with ConfigError.
 */
export function parseGraphGcOlderThan(value: string | number): number {
  if (typeof value === "number") {
    return validateOlderThanDays(value, String(value));
  }
  if (!/^\d+$/.test(value)) {
    throw new ConfigError(
      `Invalid --older-than value "${value}": expected a non-negative integer number of days.`,
    );
  }
  const parsed = Number(value);
  return validateOlderThanDays(parsed, value);
}

function validateOlderThanDays(value: number, source: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ConfigError(
      `Invalid --older-than value "${source}": expected a non-negative integer number of days.`,
    );
  }
  if (value > MAX_OLDER_THAN_DAYS) {
    throw new ConfigError(
      `Invalid --older-than value "${source}": maximum supported value is ${MAX_OLDER_THAN_DAYS} days.`,
    );
  }
  return value;
}

/**
 * Builds the read-only Graph GC inventory for all plans found in the supplied
 * session files. Never mutates sessions, artifacts, refs, or worktrees.
 */
export async function buildGraphGcReport(
  options: GraphGcInspectOptions,
): Promise<GraphGcReport> {
  const olderThanDays =
    options.olderThanDays === undefined
      ? undefined
      : validateOlderThanDays(
          options.olderThanDays,
          String(options.olderThanDays),
        );
  const now = options.now === undefined ? new Date() : new Date(options.now);
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) {
    throw new ConfigError("Graph GC clock is invalid.");
  }
  let cutoffMs: number | undefined;
  let cutoff: string | undefined;
  if (olderThanDays !== undefined) {
    cutoffMs = nowMs - olderThanDays * MS_PER_DAY;
    const cutoffDate = new Date(cutoffMs);
    if (!Number.isFinite(cutoffDate.getTime())) {
      throw new ConfigError(
        `Invalid --older-than value "${olderThanDays}": cutoff date is out of range.`,
      );
    }
    cutoff = cutoffDate.toISOString();
  }

  let workspaceRoot: string;
  try {
    workspaceRoot = await realpath(options.workspaceRoot);
  } catch (error) {
    throw new Error(
      `Workspace cannot be resolved for Graph GC: ${errorMessage(error)}`,
    );
  }

  const warnings: string[] = [];
  const sessionPaths = [...new Set(options.sessionPaths)].sort(compareText);
  const scans: SessionScan[] = [];
  for (const sessionPath of sessionPaths) {
    let content: string;
    try {
      content = await readFile(sessionPath, "utf8");
    } catch (error) {
      warnings.push(
        `Could not read session ${sessionPath}: ${errorMessage(error)}`,
      );
      continue;
    }
    const scan = scanDelegationRecords(content);
    warnings.push(...scan.warnings);
    scans.push({ path: sessionPath, scan });
  }

  const knownPlanIds = new Set<string>();
  const discoveries = new Map<string, PlanDiscovery>();
  for (const scan of scans) {
    for (const planId of planIdsInRecords(scan.scan.records)) {
      knownPlanIds.add(planId);
      if (discoveries.has(planId)) {
        warnings.push(
          `Plan ${planId} appears in multiple sessions; using the first discovered session.`,
        );
        continue;
      }
      discoveries.set(planId, {
        planId,
        sessionPath: scan.path,
        scan,
        lastRecordAt: lastDurableRecordAt(scan.scan.records, planId),
      });
    }
  }
  const selectedSessionSet = new Set(sessionPaths);
  for (const sessionPath of new Set(options.orphanSessionPaths ?? [])) {
    if (selectedSessionSet.has(sessionPath)) {
      continue;
    }
    try {
      const content = await readFile(sessionPath, "utf8");
      const scan = scanDelegationRecords(content);
      for (const planId of planIdsInRecords(scan.records)) {
        knownPlanIds.add(planId);
      }
    } catch {
      // Unreadable extra sessions are not part of the selected scope; their
      // plan ids simply stay unknown for orphan classification.
    }
  }

  const refInventory = await listPrivateDelegationRefs(workspaceRoot);
  if (refInventory.warning !== undefined) {
    warnings.push(refInventory.warning);
  }

  const reconstructions: PlanReconstruction[] = [];
  for (const discovery of [...discoveries.values()].sort((left, right) =>
    compareText(left.planId, right.planId),
  )) {
    if (options.planId !== undefined && discovery.planId !== options.planId) {
      continue;
    }
    const graph = reconstructGraph(
      discovery.scan.scan.records,
      discovery.planId,
    );
    reconstructions.push({
      planId: discovery.planId,
      sessionPath: discovery.sessionPath,
      graph,
      lastRecordAt: discovery.lastRecordAt,
    });
  }

  if (options.planId !== undefined && reconstructions.length === 0) {
    warnings.push(
      `No delegation graph found for plan ${options.planId} in the scanned sessions.`,
    );
  }

  const plans: GraphGcPlanInventory[] = [];
  for (const reconstruction of reconstructions) {
    plans.push(
      await inspectPlan({
        workspaceRoot,
        reconstruction,
        allRefs: refInventory.refs,
        olderThanDays,
        cutoffMs,
        includeWorktrees: options.includeWorktrees === true,
      }),
    );
  }

  await collectOrphanWarnings(
    workspaceRoot,
    knownPlanIds,
    warnings,
    refInventory,
  );
  warnings.sort(compareText);

  const totals = calculateTotals(plans);
  const filters: GraphGcFilters = {
    ...(options.session !== undefined ? { session: options.session } : {}),
    ...(options.planId !== undefined ? { planId: options.planId } : {}),
    ...(olderThanDays !== undefined ? { olderThanDays } : {}),
    ...(cutoff !== undefined ? { cutoff } : {}),
    ...(options.includeWorktrees === true ? { includeWorktrees: true } : {}),
  };

  return {
    gcVersion: GRAPH_GC_VERSION,
    applied: false,
    filters,
    plans,
    totals,
    warnings,
  };
}

async function inspectPlan(input: {
  readonly workspaceRoot: string;
  readonly reconstruction: PlanReconstruction;
  readonly allRefs: readonly string[];
  readonly olderThanDays: number | undefined;
  readonly cutoffMs: number | undefined;
  readonly includeWorktrees: boolean;
}): Promise<GraphGcPlanInventory> {
  const {
    workspaceRoot,
    reconstruction,
    olderThanDays,
    cutoffMs,
    includeWorktrees,
  } = input;
  const { planId, graph } = reconstruction;
  const reasons: string[] = [];
  const planWarnings: string[] = [];
  const addReason = (reason: string): void => {
    if (!reasons.includes(reason)) {
      reasons.push(reason);
    }
  };
  const addWarning = (warning: string): void => {
    if (!planWarnings.includes(warning)) {
      planWarnings.push(warning);
    }
  };
  for (const warning of graph.warnings) {
    addWarning(warning);
  }

  if (!TERMINAL_GC_STATUSES.has(graph.status)) {
    addReason(graph.status);
    if (graph.reason !== undefined) {
      addReason(graph.reason);
    }
  }

  if (olderThanDays !== undefined) {
    if (reconstruction.lastRecordAt === undefined) {
      addReason("missing_timestamp");
      addWarning(`Plan ${planId} has no parseable durable record timestamp.`);
    } else if (
      cutoffMs !== undefined &&
      reconstruction.lastRecordAt.ms > cutoffMs
    ) {
      addReason("newer_than_cutoff");
    }
  }

  let planIdSafe = true;
  try {
    assertSafePlanId(planId);
  } catch (error) {
    planIdSafe = false;
    addReason("unsafe_plan_id");
    addWarning(errorMessage(error));
  }

  let archive: GraphGcArchiveInventory = {
    directory: planIdSafe ? `.mini-agent/delegation/${planId}` : "",
    exists: false,
    files: [],
    fileCount: 0,
    bytes: 0,
  };
  let transcriptIndex: GraphGcTranscriptIndexInventory = {
    path: "",
    exists: false,
  };
  const privateRefs: string[] = [];
  let worktrees: GraphGcWorktreeInventory[] = [];
  let rollbacks: GraphGcRollbackManifest[] = [];
  let rollbackAudit: ReconstructedRollback[] = [];

  if (planIdSafe) {
    const archiveTree = await inspectSafeTree(workspaceRoot, archive.directory);
    if (archiveTree.unsafe) {
      addReason("unsafe_archive_path");
      addWarning(
        `Archive path .mini-agent/delegation/${planId} is not safe to inspect.`,
      );
    }
    for (const warning of archiveTree.warnings) {
      addWarning(warning);
    }
    archive = {
      directory: archive.directory,
      exists: archiveTree.exists,
      files: archiveTree.files,
      fileCount: archiveTree.files.length,
      bytes: archiveTree.bytes,
    };
    const indexPath = transcriptIndexArtifactPath(planId);
    const indexFile = archiveTree.files.find((file) => file.path === indexPath);
    transcriptIndex = indexFile
      ? { path: indexPath, exists: true, bytes: indexFile.bytes }
      : { path: indexPath, exists: false };

    const refPrefix = `${PRIVATE_DELEGATION_REF_PREFIX}${planId}/`;
    for (const ref of input.allRefs) {
      if (!ref.startsWith(refPrefix)) {
        continue;
      }
      if (!isSafePrivateDelegationRef(ref)) {
        addWarning(`Ignoring unsafe private ref name: ${ref}`);
        continue;
      }
      privateRefs.push(ref);
    }
    privateRefs.sort(compareText);

    const worktreeResult = await inspectWorktrees(
      workspaceRoot,
      planId,
      graph,
      includeWorktrees,
    );
    worktrees = worktreeResult.worktrees;
    for (const reason of worktreeResult.reasons) {
      addReason(reason);
    }
    for (const warning of worktreeResult.warnings) {
      addWarning(warning);
    }

    const rollbackResult = await inspectRollbackManifests(
      workspaceRoot,
      planId,
    );
    rollbacks = rollbackResult.manifests;
    for (const reason of rollbackResult.reasons) {
      addReason(reason);
    }
    for (const warning of rollbackResult.warnings) {
      addWarning(warning);
    }
    rollbackAudit = [...(graph.rollbacks ?? [])];
  }

  const eligible = reasons.length === 0 && graph.status !== "none";
  if (eligible && !includeWorktrees) {
    worktrees = worktrees.map((worktree) => {
      if (!worktree.exists) {
        return worktree;
      }
      const warning =
        worktree.dirty === true
          ? `Preserved worktree ${worktree.path} contains uncommitted changes and is retained by default; pass --include-worktrees with --apply to discard it.`
          : `Preserved worktree ${worktree.path} is retained by default; pass --include-worktrees with --apply to discard it.`;
      addWarning(warning);
      return { ...worktree, retained: true, warning };
    });
  }
  if (includeWorktrees && eligible) {
    worktrees = worktrees.map((worktree) => {
      if (!worktree.exists) {
        return worktree;
      }
      const warning =
        worktree.dirty === true
          ? `Preserved worktree ${worktree.path} contains uncommitted changes that will be discarded by --include-worktrees.`
          : `Preserved worktree ${worktree.path} may contain unapplied changes that will be discarded by --include-worktrees.`;
      addWarning(warning);
      return { ...worktree, reclaimable: true, warning };
    });
  }
  const worktreeBytes = worktrees.reduce(
    (sum, worktree) => sum + (worktree.bytes ?? 0),
    0,
  );
  const bytes = archive.bytes + worktreeBytes;

  return {
    planId,
    status: graph.status,
    graphAttempt: graph.graphAttempt,
    sessionPath: reconstruction.sessionPath,
    lastRecordAt: reconstruction.lastRecordAt?.at ?? null,
    eligible,
    reasons,
    warnings: planWarnings,
    archive,
    transcriptIndex,
    privateRefs,
    worktrees,
    rollbacks,
    rollbackAudit,
    bytes,
  };
}

async function inspectWorktrees(
  workspaceRoot: string,
  planId: string,
  graph: ReconstructedGraph,
  includeWorktrees: boolean,
): Promise<{
  worktrees: GraphGcWorktreeInventory[];
  reasons: string[];
  warnings: string[];
}> {
  const worktrees: GraphGcWorktreeInventory[] = [];
  const reasons: string[] = [];
  const warnings: string[] = [];
  const identities = worktreeIdentities(graph);
  for (const identity of identities) {
    let relative: string;
    try {
      relative = worktreeRelativePath(
        planId,
        identity.nodeId,
        identity.attempt,
      );
    } catch (error) {
      addUnique(reasons, "unsafe_worktree_path");
      addUnique(
        warnings,
        `Could not derive worktree path for ${identity.nodeId} attempt ${identity.attempt}: ${errorMessage(error)}`,
      );
      continue;
    }
    const resolved = await resolveSafePath(workspaceRoot, relative);
    if (resolved.status === "missing") {
      continue;
    }
    if (resolved.status === "unsafe") {
      addUnique(reasons, "unsafe_worktree_path");
      const warning = `Preserved worktree path ${relative} is not safe to inspect: ${resolved.message}`;
      addUnique(warnings, warning);
      worktrees.push({
        nodeId: identity.nodeId,
        attempt: identity.attempt,
        path: relative,
        exists: false,
        retained: true,
        warning,
      });
      continue;
    }
    if (!resolved.stats.isDirectory()) {
      addUnique(reasons, "unsafe_worktree_path");
      const warning = `Preserved worktree path ${relative} is not a directory.`;
      addUnique(warnings, warning);
      worktrees.push({
        nodeId: identity.nodeId,
        attempt: identity.attempt,
        path: relative,
        exists: false,
        retained: true,
        warning,
      });
      continue;
    }
    const tree = await inspectSafeTree(workspaceRoot, relative);
    for (const warning of tree.warnings) {
      addUnique(warnings, warning);
    }
    if (!tree.exists) {
      if (tree.unsafe) {
        addUnique(reasons, "unsafe_worktree_path");
      }
      continue;
    }
    const dirty = includeWorktrees
      ? await detectWorktreeDirty(resolved.absolute)
      : undefined;
    worktrees.push({
      nodeId: identity.nodeId,
      attempt: identity.attempt,
      path: relative,
      exists: true,
      retained: true,
      ...(dirty !== undefined ? { dirty } : {}),
      bytes: tree.bytes,
    });
  }
  return { worktrees, reasons, warnings };
}

/**
 * Best-effort dirty check for an existing managed worktree. Agent state under
 * `.mini-agent/` is ignored because it is never captured or applied.
 */
async function detectWorktreeDirty(
  absolutePath: string,
): Promise<boolean | undefined> {
  try {
    const output = await runGit(
      [
        "status",
        "--porcelain",
        "--untracked-files=all",
        "--ignore-submodules=all",
      ],
      {
        cwd: absolutePath,
        env: { GIT_OPTIONAL_LOCKS: "0" },
      },
    );
    return output.split(/\r?\n/).some((line) => {
      if (line.trim() === "") {
        return false;
      }
      const pathPart = line.slice(3);
      const unquoted =
        pathPart.startsWith('"') && pathPart.endsWith('"')
          ? pathPart.slice(1, -1)
          : pathPart;
      return (
        unquoted !== ".mini-agent" &&
        !unquoted.startsWith(".mini-agent/") &&
        !unquoted.includes(" -> .mini-agent/")
      );
    });
  } catch {
    return undefined;
  }
}

function worktreeIdentities(graph: ReconstructedGraph): WorktreeIdentity[] {
  const identities: WorktreeIdentity[] = [];
  const seen = new Set<string>();
  const add = (nodeId: string, attempt: number): void => {
    const key = `${nodeId}\u0000${attempt}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    identities.push({ nodeId, attempt });
  };
  if (graph.attempts !== undefined) {
    for (const attempt of graph.attempts) {
      if (attempt.type === "implementer") {
        add(attempt.nodeId, attempt.attempt);
      }
    }
    return identities;
  }
  for (const node of graph.nodes ?? []) {
    if (node.type === "implementer" && node.attempt !== null) {
      add(node.id, node.attempt);
    }
  }
  return identities;
}

async function inspectRollbackManifests(
  workspaceRoot: string,
  planId: string,
): Promise<RollbackInspection> {
  const manifests: GraphGcRollbackManifest[] = [];
  const reasons: string[] = [];
  const warnings: string[] = [];
  const rollbackRoot = `.mini-agent/delegation/${planId}/rollback`;
  const listing = await listSafeDirectory(workspaceRoot, rollbackRoot);
  for (const warning of listing.warnings) {
    addUnique(warnings, warning);
  }
  if (listing.unsafe) {
    addUnique(reasons, "rollback_manifest_ambiguous");
    return { manifests, reasons, warnings };
  }
  if (!listing.exists) {
    return { manifests, reasons, warnings };
  }

  for (const entry of listing.entries) {
    const manifestPath = `${rollbackRoot}/${entry.name}/rollback-manifest.json`;
    const ambiguous = (warning: string): void => {
      addUnique(reasons, "rollback_manifest_ambiguous");
      addUnique(warnings, warning);
      manifests.push({
        rollbackId: entry.name,
        manifestPath,
        status: "unknown",
        settled: false,
        warning,
      });
    };

    const entryRelative = `${rollbackRoot}/${entry.name}`;
    const entryResolved = await resolveSafePath(workspaceRoot, entryRelative);
    if (entryResolved.status !== "ok" || !entryResolved.stats.isDirectory()) {
      ambiguous(
        `Rollback entry ${entryRelative} is not a safe directory; manifest state is ambiguous.`,
      );
      continue;
    }
    if (!ROLLBACK_ID_PATTERN.test(entry.name)) {
      ambiguous(
        `Rollback directory ${entry.name} has an invalid rollback id; manifest state is ambiguous.`,
      );
      continue;
    }
    let artifactPaths: ReturnType<typeof rollbackArtifactPaths>;
    try {
      artifactPaths = rollbackArtifactPaths(planId, entry.name);
    } catch (error) {
      ambiguous(
        `Rollback manifest path for ${entry.name} is invalid: ${errorMessage(error)}`,
      );
      continue;
    }
    const read = await readSafeFile(workspaceRoot, artifactPaths.manifest);
    if (read.status !== "ok" || read.content === undefined) {
      ambiguous(
        read.warning ??
          `Rollback manifest ${artifactPaths.manifest} could not be read.`,
      );
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.content);
    } catch (error) {
      ambiguous(
        `Rollback manifest ${artifactPaths.manifest} is malformed: ${errorMessage(error)}`,
      );
      continue;
    }
    const status = parseRollbackManifestStatus(parsed, planId, entry.name);
    if (status === undefined) {
      ambiguous(
        `Rollback manifest ${artifactPaths.manifest} is malformed or inconsistent; refusing to guess.`,
      );
      continue;
    }
    if (status === "in_progress") {
      addUnique(reasons, "rollback_manifest_incomplete");
      const warning = `Rollback ${entry.name} is in progress; settle rollback before Graph GC.`;
      addUnique(warnings, warning);
      manifests.push({
        rollbackId: entry.name,
        manifestPath: artifactPaths.manifest,
        status,
        settled: false,
        warning,
      });
      continue;
    }
    manifests.push({
      rollbackId: entry.name,
      manifestPath: artifactPaths.manifest,
      status,
      settled: true,
    });
  }
  return { manifests, reasons, warnings };
}

function parseRollbackManifestStatus(
  value: unknown,
  planId: string,
  rollbackId: string,
): "in_progress" | "rolled_back" | "conflict" | "discarded" | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record.version !== 1 ||
    record.policy !== "delegation-rollback-v1" ||
    record.rollbackId !== rollbackId ||
    record.planId !== planId ||
    typeof record.startedAt !== "string" ||
    record.startedAt === "" ||
    !isBaselineFingerprint(record.initialFingerprint) ||
    !isBaselineFingerprint(record.finalFingerprint) ||
    !isSequenceRange(record.applySequenceRange) ||
    !Array.isArray(record.steps) ||
    record.steps.length === 0 ||
    !record.steps.every(isRollbackManifestStep)
  ) {
    return undefined;
  }
  if (
    record.status === "in_progress" ||
    record.status === "rolled_back" ||
    record.status === "conflict" ||
    record.status === "discarded"
  ) {
    return record.status;
  }
  return undefined;
}

function isSequenceRange(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    isPositiveInteger(value[0]) &&
    isPositiveInteger(value[1]) &&
    value[0] <= value[1]
  );
}

function isRollbackManifestStep(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const step = value as Record<string, unknown>;
  return (
    typeof step.nodeId === "string" &&
    step.nodeId !== "" &&
    typeof step.applyId === "string" &&
    step.applyId !== "" &&
    isPositiveInteger(step.applySequence) &&
    isPositiveInteger(step.attempt) &&
    (step.status === "pending" ||
      step.status === "in_progress" ||
      step.status === "rolled_back" ||
      step.status === "conflict" ||
      step.status === "restored") &&
    isGitObjectId(step.preTree) &&
    isGitObjectId(step.postTree) &&
    isBaselineFingerprint(step.preFingerprint) &&
    isBaselineFingerprint(step.postFingerprint)
  );
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

async function collectOrphanWarnings(
  workspaceRoot: string,
  knownPlanIds: ReadonlySet<string>,
  warnings: string[],
  refInventory: RefInventory,
): Promise<void> {
  const delegationListing = await listSafeDirectory(
    workspaceRoot,
    ".mini-agent/delegation",
  );
  warnings.push(...delegationListing.warnings);
  if (delegationListing.exists) {
    for (const entry of delegationListing.entries) {
      if (!knownPlanIds.has(entry.name)) {
        warnings.push(
          `Unrecorded orphan delegation artifact entry: .mini-agent/delegation/${entry.name}; not deleted.`,
        );
      }
    }
  }
  const worktreeListing = await listSafeDirectory(
    workspaceRoot,
    ".mini-agent/worktrees",
  );
  warnings.push(...worktreeListing.warnings);
  if (worktreeListing.exists) {
    for (const entry of worktreeListing.entries) {
      if (!knownPlanIds.has(entry.name)) {
        warnings.push(
          `Unrecorded orphan worktree entry: .mini-agent/worktrees/${entry.name}; not deleted.`,
        );
      }
    }
  }
  for (const ref of refInventory.refs) {
    const rest = ref.slice(PRIVATE_DELEGATION_REF_PREFIX.length);
    const planId = rest.split("/")[0];
    if (planId === undefined || planId === "" || !knownPlanIds.has(planId)) {
      warnings.push(`Unrecorded orphan private ref: ${ref}; not deleted.`);
    }
  }
}

/** Resolves a workspace-relative Graph GC path without following symlinks. */
export async function resolveGraphGcPath(
  workspaceRoot: string,
  relativePosix: string,
): Promise<GraphGcPathResolution> {
  const resolved = await resolveSafePath(workspaceRoot, relativePosix);
  if (resolved.status === "ok") {
    return {
      status: "ok",
      absolute: resolved.absolute,
      isDirectory: resolved.stats.isDirectory(),
      isFile: resolved.stats.isFile(),
    };
  }
  if (resolved.status === "unsafe") {
    return {
      status: "unsafe",
      absolute: resolved.absolute,
      message: resolved.message,
    };
  }
  return { status: "missing", absolute: resolved.absolute };
}

/** Lists safe private refs under one plan's namespace for Graph GC deletion. */
export async function listGraphGcPlanPrivateRefs(
  workspaceRoot: string,
  planId: string,
): Promise<GraphGcPrivateRefListing> {
  assertSafePlanId(planId);
  const prefix = `${PRIVATE_DELEGATION_REF_PREFIX}${planId}/`;
  try {
    const output = await runGit(
      ["for-each-ref", "--format=%(refname)", prefix],
      {
        cwd: workspaceRoot,
        env: { GIT_OPTIONAL_LOCKS: "0" },
      },
    );
    const matching = output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith(prefix));
    const refs = matching
      .filter((line) => isSafePrivateDelegationRef(line))
      .sort(compareText);
    const ignoredRefs = matching
      .filter((line) => !isSafePrivateDelegationRef(line))
      .sort(compareText);
    return {
      refs,
      ...(ignoredRefs.length > 0 ? { ignoredRefs } : {}),
    };
  } catch (error) {
    if (error instanceof GitCommandError) {
      if (error.spawnCode === "ENOENT") {
        return {
          refs: [],
          warning: "Git is unavailable; private refs were not inspected.",
        };
      }
      if (/not a git repository/i.test(error.stderr)) {
        return { refs: [] };
      }
    }
    return {
      refs: [],
      warning: `Could not inspect private delegation refs for ${planId}: ${errorMessage(error)}`,
    };
  }
}

async function listPrivateDelegationRefs(
  workspaceRoot: string,
): Promise<RefInventory> {
  try {
    const output = await runGit(
      ["for-each-ref", "--format=%(refname)", PRIVATE_DELEGATION_REF_PREFIX],
      {
        cwd: workspaceRoot,
        env: { GIT_OPTIONAL_LOCKS: "0" },
      },
    );
    const refs = output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .sort(compareText);
    return { refs };
  } catch (error) {
    if (error instanceof GitCommandError) {
      if (error.spawnCode === "ENOENT") {
        return {
          refs: [],
          warning: "Git is unavailable; private refs were not inspected.",
        };
      }
      if (/not a git repository/i.test(error.stderr)) {
        return { refs: [] };
      }
    }
    return {
      refs: [],
      warning: `Could not inspect private delegation refs: ${errorMessage(error)}`,
    };
  }
}

async function inspectSafeTree(
  workspaceRoot: string,
  relativePosix: string,
): Promise<SafeTreeInventory> {
  const files: GraphGcArtifactFile[] = [];
  const warnings: string[] = [];
  let bytes = 0;
  const resolved = await resolveSafePath(workspaceRoot, relativePosix);
  if (resolved.status === "missing") {
    return { exists: false, unsafe: false, files, bytes, warnings };
  }
  if (resolved.status === "unsafe") {
    return {
      exists: false,
      unsafe: true,
      files,
      bytes,
      warnings: [resolved.message],
    };
  }
  if (!resolved.stats.isDirectory()) {
    return {
      exists: false,
      unsafe: true,
      files,
      bytes,
      warnings: [`Path ${relativePosix} is not a directory.`],
    };
  }

  const walk = async (directoryRelative: string): Promise<void> => {
    const listing = await listSafeDirectory(workspaceRoot, directoryRelative);
    for (const warning of listing.warnings) {
      addUnique(warnings, warning);
    }
    if (!listing.exists || listing.unsafe) {
      return;
    }
    for (const entry of listing.entries) {
      const childRelative = `${directoryRelative}/${entry.name}`;
      const childAbsolute = path.join(
        workspaceRoot,
        ...childRelative.split("/"),
      );
      let info: Stats;
      try {
        info = await lstat(childAbsolute);
      } catch (error) {
        addUnique(
          warnings,
          `Could not inspect ${childRelative}: ${errorMessage(error)}`,
        );
        continue;
      }
      if (info.isSymbolicLink()) {
        addUnique(
          warnings,
          `Skipped symlinked artifact path without following it: ${childRelative}`,
        );
        continue;
      }
      if (info.isDirectory()) {
        await walk(childRelative);
        continue;
      }
      if (info.isFile()) {
        files.push({ path: childRelative, bytes: info.size });
        bytes += info.size;
        continue;
      }
      addUnique(
        warnings,
        `Skipped unsupported filesystem entry: ${childRelative}`,
      );
    }
  };
  await walk(relativePosix);
  files.sort((left, right) => compareText(left.path, right.path));
  return { exists: true, unsafe: false, files, bytes, warnings };
}

async function listSafeDirectory(
  workspaceRoot: string,
  relativePosix: string,
): Promise<SafeDirectoryListing> {
  const resolved = await resolveSafePath(workspaceRoot, relativePosix);
  if (resolved.status === "missing") {
    return { exists: false, unsafe: false, entries: [], warnings: [] };
  }
  if (resolved.status === "unsafe") {
    return {
      exists: false,
      unsafe: true,
      entries: [],
      warnings: [resolved.message],
    };
  }
  if (!resolved.stats.isDirectory()) {
    return {
      exists: false,
      unsafe: true,
      entries: [],
      warnings: [`Path ${relativePosix} is not a directory.`],
    };
  }
  try {
    const entries = await readdir(resolved.absolute, { withFileTypes: true });
    entries.sort((left, right) => compareText(left.name, right.name));
    return { exists: true, unsafe: false, entries, warnings: [] };
  } catch (error) {
    return {
      exists: false,
      unsafe: true,
      entries: [],
      warnings: [
        `Could not read directory ${relativePosix}: ${errorMessage(error)}`,
      ],
    };
  }
}

async function resolveSafePath(
  workspaceRoot: string,
  relativePosix: string,
): Promise<SafePathResult> {
  if (
    !isSafeRelativePosixPath(relativePosix, {
      maxLength: MAX_GC_PATH_LENGTH,
    })
  ) {
    return {
      status: "unsafe",
      absolute: workspaceRoot,
      message: `Path is not a safe workspace-relative path: ${JSON.stringify(relativePosix)}.`,
    };
  }
  const segments = relativePosix.split("/");
  let current = workspaceRoot;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === undefined || segment === "") {
      return {
        status: "unsafe",
        absolute: current,
        message: `Path contains an empty segment: ${relativePosix}.`,
      };
    }
    current = path.join(current, segment);
    let info: Stats;
    try {
      info = await lstat(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return { status: "missing", absolute: current };
      }
      return {
        status: "unsafe",
        absolute: current,
        message: `Could not inspect path ${relativePosix}: ${errorMessage(error)}`,
      };
    }
    if (info.isSymbolicLink()) {
      return {
        status: "unsafe",
        absolute: current,
        message: `Refusing symlinked path: ${relativePosix}.`,
      };
    }
    if (index < segments.length - 1 && !info.isDirectory()) {
      return {
        status: "unsafe",
        absolute: current,
        message: `Path component is not a directory: ${relativePosix}.`,
      };
    }
    if (index === segments.length - 1) {
      let canonical: string;
      try {
        canonical = await realpath(current);
      } catch (error) {
        return {
          status: "unsafe",
          absolute: current,
          message: `Could not canonicalize path ${relativePosix}: ${errorMessage(error)}`,
        };
      }
      if (!sameFilesystemPath(canonical, current)) {
        return {
          status: "unsafe",
          absolute: current,
          message: `Refusing path that resolves through a link or reparse point: ${relativePosix}.`,
        };
      }
      return { status: "ok", absolute: current, stats: info };
    }
  }
  return { status: "missing", absolute: current };
}

async function readSafeFile(
  workspaceRoot: string,
  relativePosix: string,
): Promise<SafeFileRead> {
  const resolved = await resolveSafePath(workspaceRoot, relativePosix);
  if (resolved.status === "missing") {
    return {
      status: "missing",
      warning: `File is missing: ${relativePosix}.`,
    };
  }
  if (resolved.status === "unsafe") {
    return { status: "unsafe", warning: resolved.message };
  }
  if (!resolved.stats.isFile()) {
    return {
      status: "unsafe",
      warning: `Path is not a file: ${relativePosix}.`,
    };
  }
  try {
    return {
      status: "ok",
      content: await readFile(resolved.absolute, "utf8"),
    };
  } catch (error) {
    return {
      status: "unsafe",
      warning: `Could not read file ${relativePosix}: ${errorMessage(error)}`,
    };
  }
}

function lastDurableRecordAt(
  records: readonly ScannedDelegationRecord[],
  planId: string,
): { at: string; ms: number } | undefined {
  let best: { at: string; ms: number } | undefined;
  for (const record of records) {
    if (record.planId !== planId) {
      continue;
    }
    if (!("at" in record) || typeof record.at !== "string") {
      continue;
    }
    const ms = Date.parse(record.at);
    if (!Number.isFinite(ms)) {
      continue;
    }
    if (best === undefined || ms >= best.ms) {
      best = { at: record.at, ms };
    }
  }
  return best;
}

function calculateTotals(
  plans: readonly GraphGcPlanInventory[],
): GraphGcTotals {
  let eligiblePlans = 0;
  let archiveFiles = 0;
  let archiveBytes = 0;
  let worktrees = 0;
  let worktreeBytes = 0;
  let privateRefs = 0;
  for (const plan of plans) {
    if (plan.eligible) {
      eligiblePlans += 1;
    }
    archiveFiles += plan.archive.fileCount;
    archiveBytes += plan.archive.bytes;
    privateRefs += plan.privateRefs.length;
    for (const worktree of plan.worktrees) {
      if (worktree.exists) {
        worktrees += 1;
        worktreeBytes += worktree.bytes ?? 0;
      }
    }
  }
  return {
    plans: plans.length,
    eligiblePlans,
    archiveFiles,
    archiveBytes,
    worktrees,
    worktreeBytes,
    privateRefs,
    bytes: archiveBytes + worktreeBytes,
  };
}

function addUnique(values: string[], value: string): void {
  if (!values.includes(value)) {
    values.push(value);
  }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
