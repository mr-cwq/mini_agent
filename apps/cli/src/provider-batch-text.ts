import {
  type ProviderBatchJob,
  type ProviderBatchJobError,
  type ProviderBatchJobRequestCounts,
  type ProviderBatchListResponse,
  type RedactionOptions,
  redactSecrets,
} from "@mini-agent/core";
import type { ProviderBatchDownloadData } from "./provider-batch.js";

export interface ProviderBatchTextOptions {
  readonly knownSecrets?: readonly string[];
}

function redactionOptions(
  options: ProviderBatchTextOptions | undefined,
): RedactionOptions {
  return options?.knownSecrets !== undefined
    ? { knownSecrets: options.knownSecrets }
    : {};
}

function safeText(
  value: string,
  options: ProviderBatchTextOptions | undefined,
): string {
  return redactSecrets(value, redactionOptions(options));
}

function formatTimestamp(value: number): string {
  if (!Number.isFinite(value)) {
    return "invalid";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "invalid";
  }
  try {
    return date.toISOString();
  } catch {
    return "invalid";
  }
}

function formatCount(value: number): string {
  return Number.isFinite(value) ? String(value) : "invalid";
}

function renderCounts(counts: ProviderBatchJobRequestCounts): string {
  const parts = [
    `total=${formatCount(counts.total)}`,
    `completed=${formatCount(counts.completed)}`,
    `failed=${formatCount(counts.failed)}`,
  ];
  if (counts.processing !== undefined) {
    parts.push(`processing=${formatCount(counts.processing)}`);
  }
  if (counts.cancelled !== undefined) {
    parts.push(`cancelled=${formatCount(counts.cancelled)}`);
  }
  if (counts.expired !== undefined) {
    parts.push(`expired=${formatCount(counts.expired)}`);
  }
  return parts.join(" ");
}

function renderTimestamps(job: ProviderBatchJob): string | undefined {
  const entries: Array<readonly [string, number | undefined]> = [
    ["createdAt", job.createdAt],
    ["completedAt", job.completedAt],
    ["expiresAt", job.expiresAt],
    ["cancellingAt", job.cancellingAt],
    ["failedAt", job.failedAt],
  ];
  const parts: string[] = [];
  for (const [label, value] of entries) {
    if (value !== undefined) {
      parts.push(`${label}=${formatTimestamp(value)}`);
    }
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function renderError(
  error: ProviderBatchJobError,
  options: ProviderBatchTextOptions | undefined,
): string {
  const parts: string[] = [];
  if (error.code !== undefined) {
    parts.push(`code=${JSON.stringify(safeText(error.code, options))}`);
  }
  if (error.message !== undefined) {
    parts.push(`message=${JSON.stringify(safeText(error.message, options))}`);
  }
  return parts.length > 0 ? parts.join(" ") : "unknown";
}

function renderJobCompact(
  job: ProviderBatchJob,
  options: ProviderBatchTextOptions | undefined,
): string {
  const parts = [`status=${safeText(job.status, options)}`];
  if (job.requestCounts !== undefined) {
    parts.push(`counts=[${renderCounts(job.requestCounts)}]`);
  }
  const timestamps = renderTimestamps(job);
  if (timestamps !== undefined) {
    parts.push(`times=[${timestamps}]`);
  }
  if (job.error !== undefined) {
    parts.push(`error=[${renderError(job.error, options)}]`);
  }
  return `${safeText(job.id, options)}: ${parts.join(" ")}`;
}

export function renderProviderBatchJobText(
  job: ProviderBatchJob,
  options: ProviderBatchTextOptions = {},
): string {
  const lines = [
    `batch ${safeText(job.id, options)}: status=${safeText(job.status, options)}`,
  ];
  if (job.requestCounts !== undefined) {
    lines.push(`  counts: ${renderCounts(job.requestCounts)}`);
  }
  const timestamps = renderTimestamps(job);
  if (timestamps !== undefined) {
    lines.push(`  times: ${timestamps}`);
  }
  if (job.error !== undefined) {
    lines.push(`  error: ${renderError(job.error, options)}`);
  }
  return `${lines.join("\n")}\n`;
}

function renderOptionalField(
  value: string | undefined,
  options: ProviderBatchTextOptions,
): string {
  return value === undefined ? "-" : safeText(value, options);
}

export function renderProviderBatchListText(
  response: ProviderBatchListResponse,
  options: ProviderBatchTextOptions = {},
): string {
  const lines = [`batch list: ${response.jobs.length} job(s)`];
  if (response.jobs.length === 0) {
    lines.push("  (none)");
  }
  for (const job of response.jobs) {
    lines.push(`  ${renderJobCompact(job, options)}`);
  }
  lines.push(
    `paging: hasMore=${
      response.hasMore === undefined ? "-" : String(response.hasMore)
    } firstId=${renderOptionalField(response.firstId, options)} lastId=${renderOptionalField(
      response.lastId,
      options,
    )} nextCursor=${renderOptionalField(response.nextCursor, options)}`,
  );
  return `${lines.join("\n")}\n`;
}

export function renderProviderBatchDownloadText(
  data: ProviderBatchDownloadData,
  options: ProviderBatchTextOptions = {},
): string {
  const { manifest } = data;
  const total = manifest.resultCounts.success + manifest.resultCounts.error;
  const lines = [
    `batch download: profile=${safeText(manifest.profile, options)} adapter=${safeText(manifest.adapter, options)} ref=${safeText(manifest.resultRef.kind, options)}:${safeText(manifest.resultRef.id, options)}`,
    `results: total=${formatCount(total)} success=${formatCount(manifest.resultCounts.success)} error=${formatCount(manifest.resultCounts.error)} bytes=${formatCount(manifest.bytes)}`,
    `manifest: ${safeText(data.manifestPath, options)}`,
    `results file: ${safeText(data.resultsPath, options)}`,
  ];
  return `${lines.join("\n")}\n`;
}
