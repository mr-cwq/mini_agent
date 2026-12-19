import type { GraphGcPlanInventory, GraphGcReport } from "@mini-agent/core";
import {
  type GraphLiveRunHint,
  renderGraphLiveRunLine,
} from "./graph-show-text.js";

/** Renders one read-only Graph GC report as deterministic text. */
export function renderGraphGcText(
  report: GraphGcReport,
  liveRun?: GraphLiveRunHint,
): string {
  const lines = [
    `Delegation Graph GC: ${report.applied ? "applied" : "dry-run"} (gcVersion=${report.gcVersion})`,
  ];
  const filterParts: string[] = [];
  if (report.filters.session !== undefined) {
    filterParts.push(`session=${report.filters.session}`);
  }
  if (report.filters.planId !== undefined) {
    filterParts.push(`plan=${report.filters.planId}`);
  }
  if (report.filters.olderThanDays !== undefined) {
    filterParts.push(`olderThanDays=${report.filters.olderThanDays}`);
  }
  if (report.filters.cutoff !== undefined) {
    filterParts.push(`cutoff=${report.filters.cutoff}`);
  }
  if (report.filters.includeWorktrees === true) {
    filterParts.push("includeWorktrees=yes");
  }
  if (filterParts.length > 0) {
    lines.push(`Filters: ${filterParts.join(" ")}`);
  }
  if (report.plans.length === 0) {
    lines.push("No delegation plans found.");
  } else {
    for (const plan of report.plans) {
      lines.push(...renderPlanLines(plan));
    }
  }
  const totals = report.totals;
  lines.push(
    `Totals: plans=${totals.plans} eligible=${totals.eligiblePlans} archiveFiles=${totals.archiveFiles} archiveBytes=${totals.archiveBytes} worktrees=${totals.worktrees} worktreeBytes=${totals.worktreeBytes} privateRefs=${totals.privateRefs} bytes=${totals.bytes}`,
  );
  if (report.deleted !== undefined) {
    const worktrees =
      report.deleted.worktrees !== undefined
        ? ` worktrees=${report.deleted.worktrees.length}`
        : "";
    lines.push(
      `Deleted: plans=${report.deleted.plans.length} archiveDirectories=${report.deleted.archiveDirectories.length} privateRefs=${report.deleted.privateRefs.length}${worktrees}`,
    );
  }
  if (report.warnings.length > 0) {
    lines.push("Warnings:");
    for (const warning of report.warnings) {
      lines.push(`- ${warning}`);
    }
  }
  if (report.errors !== undefined && report.errors.length > 0) {
    lines.push("Errors:");
    for (const error of report.errors) {
      lines.push(`- ${error}`);
    }
  }
  if (liveRun?.live) {
    lines.push(renderGraphLiveRunLine(liveRun).trimEnd());
  }
  return `${lines.join("\n")}\n`;
}

function renderPlanLines(plan: GraphGcPlanInventory): string[] {
  const reasons =
    plan.reasons.length > 0 ? ` reasons=${plan.reasons.join(",")}` : "";
  const lines = [
    `Plan ${plan.planId}: status=${plan.status} attempt=${plan.graphAttempt} eligible=${plan.eligible ? "yes" : "no"}${reasons} session=${plan.sessionPath}`,
    `  Last record: ${plan.lastRecordAt ?? "unknown"}`,
    `  Archive: ${plan.archive.exists ? `${plan.archive.fileCount} files, ${plan.archive.bytes} bytes` : "missing"} (${plan.archive.directory})`,
    `  Transcript index: ${plan.transcriptIndex.path || "(unavailable)"} (${plan.transcriptIndex.exists ? `${plan.transcriptIndex.bytes ?? 0} bytes` : "missing"})`,
    `  Private refs: ${plan.privateRefs.length}`,
  ];
  for (const ref of plan.privateRefs) {
    lines.push(`    - ${ref}`);
  }
  const retainedCount = plan.worktrees.filter(
    (worktree) => worktree.retained,
  ).length;
  const reclaimableCount = plan.worktrees.filter(
    (worktree) => worktree.reclaimable === true,
  ).length;
  const removedCount = plan.worktrees.filter(
    (worktree) => worktree.removed === true,
  ).length;
  lines.push(
    `  Worktrees: ${plan.worktrees.length} total, retained=${retainedCount}, reclaimable=${reclaimableCount}, removed=${removedCount}`,
  );
  for (const worktree of plan.worktrees) {
    const warning =
      worktree.warning !== undefined ? ` warning=${worktree.warning}` : "";
    const flags = [
      `node=${worktree.nodeId}`,
      `attempt=${worktree.attempt}`,
      `path=${worktree.path}`,
      `exists=${worktree.exists ? "yes" : "no"}`,
      `retained=${worktree.retained ? "yes" : "no"}`,
      ...(worktree.reclaimable === true ? ["reclaimable=yes"] : []),
      ...(worktree.removed === true ? ["removed=yes"] : []),
      ...(worktree.dirty !== undefined
        ? [`dirty=${worktree.dirty ? "yes" : "no"}`]
        : []),
      `bytes=${worktree.bytes ?? 0}`,
    ];
    lines.push(`    - ${flags.join(" ")}${warning}`);
  }
  lines.push(`  Rollbacks: ${plan.rollbacks.length}`);
  for (const rollback of plan.rollbacks) {
    const warning =
      rollback.warning !== undefined ? ` warning=${rollback.warning}` : "";
    lines.push(
      `    - ${rollback.rollbackId} status=${rollback.status} settled=${rollback.settled ? "yes" : "no"} manifest=${rollback.manifestPath}${warning}`,
    );
  }
  lines.push(`  Rollback audit: ${plan.rollbackAudit.length}`);
  for (const audit of plan.rollbackAudit) {
    lines.push(
      `    - ${audit.rollbackId} node=${audit.nodeId} status=${audit.status} range=${audit.applySequenceRange[0]}-${audit.applySequenceRange[1]} reason=${audit.reason}`,
    );
  }
  if (plan.warnings.length > 0) {
    lines.push("  Warnings:");
    for (const warning of plan.warnings) {
      lines.push(`  - ${warning}`);
    }
  }
  return lines;
}
