import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import v8 from "node:v8";
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { DelegationScheduler } from "../delegation-scheduler.js";
import type { AgentEvent } from "../events.js";
import { SubagentTranscript } from "../subagent.js";
import type { Message, Usage } from "../types.js";
import { createApplyId } from "./apply-paths.js";
import { WorktreeApplyService } from "./apply-service.js";
import { captureBaseline } from "./baseline.js";
import {
  createGitRepo,
  git,
  gitAvailable,
  writeFiles,
} from "./git-test-support.js";
import { runGraph } from "./graph-engine.js";
import { type AcceptedPlan, createAcceptedPlan } from "./graph-state.js";
import type { NodeExecutor } from "./node-executor.js";
import {
  DEFAULT_APPLY_MAX_PATCH_BYTES,
  DEFAULT_APPLY_MAX_PATCH_FILES,
  generateTreePatch,
  PatchError,
} from "./patch.js";
import { PROTOCOL_VERSION } from "./protocol.js";
import type { GraphRecord } from "./records.js";
import { jsonByteLength } from "./text.js";
import { validatePlan } from "./validate.js";
import { createWorktree } from "./worktree.js";

/**
 * Stage 7 PERF conformance: large-graph wall clock, large patch handling, and
 * transcript-volume boundedness. Budgets are intentionally generous for CI
 * class hardware; measurements on the Stage 7 gate are recorded in evaluation
 * docs, and any adjustment must keep evidence there.
 *
 * Local baseline (Windows 11, Node 26.15, 2026-12-19, MINI_AGENT_PERF_REPORT=1):
 * PERF-01 5 ms / 5,178-byte result; PERF-02 5,000 files 766 ms (104,218
 * compressed), 5,000-file >10 MiB rejection 1,245 ms (12,822,203 compressed),
 * apply cap 1,469 ms; PERF-03 234 ms with ~64 MiB transcripts, 21,350-byte
 * result, 1.0 MiB retained heap. Set MINI_AGENT_PERF_REPORT=1 to print
 * per-scenario measurements while running the suite.
 */
const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const SESSION_ID = "session_perf";
const NODE_COUNT = 8;
const PROMPT_CODE_POINTS = 4_000; // 8 nodes x 4,000 = 32,000 plan prompt cap
const GRAPH_WALL_CLOCK_BUDGET_MS = 5_000;
const PATCH_WALL_CLOCK_BUDGET_MS = 30_000;
const TRANSCRIPT_WALL_CLOCK_BUDGET_MS = 30_000;
const MAX_MEMORY_GROWTH_BYTES = 256 * 1024 * 1024;
const MAX_GRAPH_RESULT_BYTES = 48 * 1024;
const MAX_LIFECYCLE_EVENT_BYTES = 32 * 1024;
const PROMPT_MARKER = "PERF-PROMPT-MARKER-NEVER-IN-EVENTS";
const TRANSCRIPT_MARKER = "PERF-TRANSCRIPT-CONTENT-NEVER-IN-EVENTS";
const USAGE: Usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const tinyTextFiles = 5_000;
const oversizedFileCount = 5_001;
const binaryPatchFileBytes = 2_400;
const transcriptMessagesPerNode = 8;
const transcriptMessageChars = 1024 * 1024;
const transcriptNodeCount = NODE_COUNT;
const transcriptExpectedMinBytes =
  transcriptNodeCount * transcriptMessagesPerNode * transcriptMessageChars;
const reportPerformance = process.env.MINI_AGENT_PERF_REPORT === "1";

function reportMeasurement(
  label: string,
  fields: Record<string, number | string | boolean>,
): void {
  if (reportPerformance) {
    console.info(`${label} ${JSON.stringify(fields)}`);
  }
}

const tempRoots: string[] = [];

afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

interface MemoryMeasurement<T> {
  value: T;
  elapsedMs: number;
  retainedHeapGrowthBytes: number;
  peakHeapGrowthBytes: number;
  rssGrowthBytes: number;
}

let collectGarbageFn: (() => void) | undefined;

function collectGarbage(): void {
  if (collectGarbageFn === undefined) {
    const existing = (globalThis as { gc?: () => void }).gc;
    if (typeof existing === "function") {
      collectGarbageFn = existing;
    } else {
      v8.setFlagsFromString("--expose-gc");
      const candidate = vm.runInNewContext("gc") as unknown;
      if (typeof candidate !== "function") {
        throw new Error("Could not enable test-process GC for memory checks.");
      }
      collectGarbageFn = candidate as () => void;
    }
  }
  collectGarbageFn();
}

/**
 * Measures one workload with a forced-GC baseline and a sampled peak. The
 * reported growth is relative to the pre-workload baseline so earlier tests
 * in the same worker cannot mask a regression.
 */
async function measureMemory<T>(
  work: () => Promise<T>,
): Promise<MemoryMeasurement<T>> {
  collectGarbage();
  const baseline = process.memoryUsage();
  let peakHeap = baseline.heapUsed;
  let peakRss = baseline.rss;
  const sample = (): void => {
    const current = process.memoryUsage();
    if (current.heapUsed > peakHeap) {
      peakHeap = current.heapUsed;
    }
    if (current.rss > peakRss) {
      peakRss = current.rss;
    }
  };
  const timer = setInterval(sample, 10);
  timer.unref();
  const started = performance.now();
  try {
    const value = await work();
    const elapsedMs = performance.now() - started;
    sample();
    const beforeGc = process.memoryUsage();
    collectGarbage();
    const afterGc = process.memoryUsage();
    return {
      value,
      elapsedMs,
      retainedHeapGrowthBytes: Math.max(
        0,
        afterGc.heapUsed - baseline.heapUsed,
      ),
      peakHeapGrowthBytes: Math.max(
        0,
        Math.max(peakHeap, beforeGc.heapUsed, afterGc.heapUsed) -
          baseline.heapUsed,
      ),
      rssGrowthBytes: Math.max(
        0,
        Math.max(peakRss, beforeGc.rss, afterGc.rss) - baseline.rss,
      ),
    };
  } finally {
    clearInterval(timer);
  }
}

function expectMemoryWithinBudget(measurement: {
  peakHeapGrowthBytes: number;
  rssGrowthBytes: number;
}): void {
  expect(measurement.peakHeapGrowthBytes).toBeLessThanOrEqual(
    MAX_MEMORY_GROWTH_BYTES,
  );
  expect(measurement.rssGrowthBytes).toBeLessThanOrEqual(
    MAX_MEMORY_GROWTH_BYTES,
  );
}

function maxPromptPlan(): AcceptedPlan {
  const ids = Array.from(
    { length: NODE_COUNT },
    (_, index) => `node-${index + 1}`,
  );
  return createAcceptedPlan({
    planId: PLAN_ID,
    nodes: ids.map((id, index) => {
      const prefix = `${PROMPT_MARKER}${id}:`;
      return {
        id,
        type: "explore" as const,
        prompt: `${prefix}${"p".repeat(PROMPT_CODE_POINTS - prefix.length)}`,
        dependsOn: index === ids.length - 1 ? ids.slice(0, -1) : [],
      };
    }),
  });
}

function completedFacts(nodeId: string): {
  envelope: {
    status: "completed";
    summary: string;
    findings: string[];
    files_touched: string[];
  };
  usage: Usage;
  transcriptPath: string;
} {
  return {
    envelope: {
      status: "completed",
      summary: `${nodeId} completed`,
      findings: [`${nodeId} finding`],
      files_touched: [`${nodeId}.ts`],
    },
    usage: USAGE,
    transcriptPath: `.mini-agent/subagents/${SESSION_ID}/${PLAN_ID}/${nodeId}/attempt-1.jsonl`,
  };
}

function scriptedExecutor(): NodeExecutor {
  return {
    async execute(input) {
      return completedFacts(input.nodeId);
    },
  };
}

function lifecycleEvents(
  events: readonly AgentEvent[],
): Exclude<AgentEvent, { type: "graph_result" }>[] {
  return events.filter(
    (event): event is Exclude<AgentEvent, { type: "graph_result" }> =>
      event.type !== "graph_result",
  );
}

function largeEnvelope(nodeId: string) {
  return {
    status: "completed" as const,
    summary: `${nodeId}:${"s".repeat(2_000 - nodeId.length - 1)}`,
    findings: Array.from(
      { length: 8 },
      (_, index) => `finding-${index}:${"f".repeat(490)}`,
    ),
    files_touched: Array.from(
      { length: 12 },
      (_, index) =>
        `src/${"d".repeat(100)}/file-${String(index).padStart(2, "0")}.ts`,
    ),
  };
}

function deterministicBytes(seed: number, length: number): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  let state = seed >>> 0;
  for (let index = 0; index < length; index += 1) {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    buffer[index] = state & 0xff;
  }
  return buffer;
}

interface FastImportFile {
  readonly path: string;
  readonly content: Buffer;
}

/**
 * Builds a commit/tree object with all blobs in one git fast-import process.
 * No files are materialized in the working tree, keeping 5,000-file fixtures
 * fast and cross-platform.
 */
function fastImportFiles(
  repo: string,
  files: readonly FastImportFile[],
  ref: string,
): string {
  const chunks: Buffer[] = [];
  for (const [index, file] of files.entries()) {
    const mark = index + 1;
    chunks.push(
      Buffer.from(`blob\nmark :${mark}\ndata ${file.content.length}\n`, "utf8"),
      file.content,
      Buffer.from("\n", "utf8"),
    );
  }
  const message = Buffer.from("performance fixture\n", "utf8");
  chunks.push(
    Buffer.from(
      `commit ${ref}\ncommitter Perf <perf@example.com> 1700000000 +0000\ndata ${message.length}\n`,
      "utf8",
    ),
    message,
  );
  for (const [index, file] of files.entries()) {
    chunks.push(Buffer.from(`M 100644 :${index + 1} ${file.path}\n`, "utf8"));
  }
  chunks.push(Buffer.from("\n", "utf8"));
  execFileSync("git", ["-C", repo, "fast-import", "--quiet"], {
    input: Buffer.concat(chunks),
    stdio: ["pipe", "ignore", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return git(repo, ["rev-parse", `${ref}^{tree}`]);
}

function tinyTextFixture(count: number): FastImportFile[] {
  return Array.from({ length: count }, (_, index) => ({
    path: `files/file-${String(index).padStart(5, "0")}.txt`,
    content: Buffer.from(
      `file ${index}\n${"text ".repeat(8)}${index}\n`,
      "utf8",
    ),
  }));
}

function incompressibleBinaryFixture(count: number): FastImportFile[] {
  return Array.from({ length: count }, (_, index) => ({
    path: `files/file-${String(index).padStart(5, "0")}.bin`,
    content: deterministicBytes(0x9e3779b1 ^ (index + 1), binaryPatchFileBytes),
  }));
}

async function createTempRepo(prefix: string): Promise<string> {
  const repo = await createGitRepo(prefix, [
    { path: "a.txt", content: "a\n" },
    { path: "b.txt", content: "b\n" },
  ]);
  tempRoots.push(repo);
  return repo;
}

function emptyTree(repo: string): string {
  return git(repo, ["mktree"], { input: "" });
}

describe.skipIf(!gitAvailable)(
  "delegation performance and scale (PERF-01..03)",
  () => {
    it("PERF-01 completes an 8-node max-prompt scripted graph within 5s with bounded events and memory", async () => {
      const plan = maxPromptPlan();
      expect(plan.nodes).toHaveLength(NODE_COUNT);
      for (const node of plan.nodes) {
        expect(Array.from(node.prompt).length).toBe(PROMPT_CODE_POINTS);
      }
      expect(
        plan.nodes.reduce(
          (total, node) => total + Array.from(node.prompt).length,
          0,
        ),
      ).toBe(32_000);
      const validation = validatePlan({
        protocolVersion: PROTOCOL_VERSION,
        nodes: plan.nodes.map((node) => ({
          id: node.id,
          type: node.type,
          prompt: node.prompt,
          dependsOn: [...node.dependsOn],
        })),
      });
      expect(validation).toEqual({ ok: true, errors: [] });

      const records: GraphRecord[] = [];
      const events: AgentEvent[] = [];
      const measurement = await measureMemory(() =>
        runGraph({
          plan,
          executor: scriptedExecutor(),
          signal: new AbortController().signal,
          permissionMode: "plan",
          isolationMode: "none",
          sessionId: SESSION_ID,
          gate: new DelegationScheduler(),
          recordSink: async (record) => {
            records.push(record);
          },
          emit: (event) => {
            events.push(event);
          },
        }),
      );
      const result = measurement.value;

      expect(measurement.elapsedMs).toBeLessThan(GRAPH_WALL_CLOCK_BUDGET_MS);
      expect(result.status).toBe("completed");
      expect(result.nodes).toHaveLength(NODE_COUNT);
      expect(result.nodes.map((node) => node.status)).toEqual(
        Array.from({ length: NODE_COUNT }, () => "completed"),
      );
      expect(
        result.nodes.every(
          (node) =>
            node.status === "completed" &&
            node.apply.status !== "failed" &&
            node.error === null,
        ),
      ).toBe(true);
      expect(result.nodes.map((node) => node.id)).toEqual(
        Array.from({ length: NODE_COUNT }, (_, index) => `node-${index + 1}`),
      );
      expect(jsonByteLength(result)).toBeLessThanOrEqual(
        MAX_GRAPH_RESULT_BYTES,
      );

      expect(records[0]?.type).toBe("plan_started");
      expect(records.at(-1)?.type).toBe("graph_finished");
      expect(records.map((record) => record.graphSeq)).toEqual(
        Array.from({ length: records.length }, (_, index) => index + 1),
      );
      expect(
        records.filter((record) => record.type === "node_started"),
      ).toHaveLength(NODE_COUNT);
      expect(
        records.filter((record) => record.type === "node_finished"),
      ).toHaveLength(NODE_COUNT);

      const payload = events.filter(
        (event): event is Extract<AgentEvent, { type: "graph_result" }> =>
          event.type === "graph_result",
      );
      expect(payload).toHaveLength(1);
      expect(events.at(-1)?.type).toBe("graph_result");
      expect(lifecycleEvents(events)).toHaveLength(records.length);
      for (const event of lifecycleEvents(events)) {
        expect(jsonByteLength(event)).toBeLessThanOrEqual(
          MAX_LIFECYCLE_EVENT_BYTES,
        );
      }
      expect(JSON.stringify(events)).not.toContain(PROMPT_MARKER);
      expect(JSON.stringify(result)).not.toContain(PROMPT_MARKER);
      expectMemoryWithinBudget(measurement);
      reportMeasurement("PERF-01", {
        elapsedMs: Math.round(measurement.elapsedMs),
        retainedHeapMiB: Number(
          (measurement.retainedHeapGrowthBytes / 1024 / 1024).toFixed(1),
        ),
        peakHeapMiB: Number(
          (measurement.peakHeapGrowthBytes / 1024 / 1024).toFixed(1),
        ),
        rssMiB: Number((measurement.rssGrowthBytes / 1024 / 1024).toFixed(1)),
        resultBytes: jsonByteLength(result),
        records: records.length,
        events: events.length,
      });
    }, 30_000);

    it("PERF-02 handles a 5,000-file patch cap, rejects oversized patches before apply, and stays within memory", async () => {
      expect(DEFAULT_APPLY_MAX_PATCH_BYTES).toBe(10 * 1024 * 1024);
      expect(DEFAULT_APPLY_MAX_PATCH_FILES).toBe(5_000);

      const repo = await createTempRepo("mini-agent-perf-patch-");
      const fromTree = emptyTree(repo);
      const headBefore = git(repo, ["rev-parse", "HEAD"]);
      const indexBefore = await readFile(path.join(repo, ".git", "index"));

      const atCapTree = fastImportFiles(
        repo,
        tinyTextFixture(tinyTextFiles),
        "refs/tmp/perf-at-cap",
      );
      const atCapMeasurement = await measureMemory(() =>
        generateTreePatch({ workspaceRoot: repo, fromTree, toTree: atCapTree }),
      );
      const atCap = atCapMeasurement.value;
      expect(atCapMeasurement.elapsedMs).toBeLessThan(
        PATCH_WALL_CLOCK_BUDGET_MS,
      );
      expect(atCap.empty).toBe(false);
      expect(atCap.summary.filesChanged).toBe(tinyTextFiles);
      expect(atCap.summary.files).toHaveLength(tinyTextFiles);
      expect(atCap.summary.files[0]?.path).toBe("files/file-00000.txt");
      expect(atCap.summary.files.at(-1)?.path).toBe("files/file-04999.txt");
      expect(atCap.compressedBytes).toBeLessThanOrEqual(10 * 1024 * 1024);
      expect(atCap.patchHash).toMatch(/^sha256-[0-9a-f]{64}$/);
      expectMemoryWithinBudget(atCapMeasurement);
      reportMeasurement("PERF-02-at-cap", {
        elapsedMs: Math.round(atCapMeasurement.elapsedMs),
        filesChanged: atCap.summary.filesChanged,
        patchBytes: atCap.patchBytes,
        compressedBytes: atCap.compressedBytes,
        peakHeapMiB: Number(
          (atCapMeasurement.peakHeapGrowthBytes / 1024 / 1024).toFixed(1),
        ),
        rssMiB: Number(
          (atCapMeasurement.rssGrowthBytes / 1024 / 1024).toFixed(1),
        ),
      });

      const overCountTree = fastImportFiles(
        repo,
        tinyTextFixture(oversizedFileCount),
        "refs/tmp/perf-over-count",
      );
      const countStart = performance.now();
      const countError = await generateTreePatch({
        workspaceRoot: repo,
        fromTree,
        toTree: overCountTree,
      }).catch((caught: unknown) => caught);
      expect(performance.now() - countStart).toBeLessThan(
        PATCH_WALL_CLOCK_BUDGET_MS,
      );
      expect(countError).toBeInstanceOf(PatchError);
      expect(countError).toMatchObject({ reason: "patch_too_large" });
      if (countError instanceof PatchError) {
        expect(countError.details).toMatchObject({
          limit: 5_000,
          observed: oversizedFileCount,
        });
      }

      const overBytesTree = fastImportFiles(
        repo,
        incompressibleBinaryFixture(tinyTextFiles),
        "refs/tmp/perf-over-bytes",
      );
      const byteMeasurement = await measureMemory(() =>
        generateTreePatch({
          workspaceRoot: repo,
          fromTree,
          toTree: overBytesTree,
        }).catch((caught: unknown) => caught),
      );
      const byteError = byteMeasurement.value;
      expect(byteMeasurement.elapsedMs).toBeLessThan(
        PATCH_WALL_CLOCK_BUDGET_MS,
      );
      expect(byteError).toBeInstanceOf(PatchError);
      expect(byteError).toMatchObject({ reason: "patch_too_large" });
      let byteObserved = 0;
      if (byteError instanceof PatchError) {
        expect(byteError.details).toMatchObject({
          limit: 10 * 1024 * 1024,
          filesChanged: tinyTextFiles,
        });
        const observed = byteError.details.observed;
        expect(typeof observed).toBe("number");
        byteObserved = Number(observed);
        expect(byteObserved).toBeGreaterThan(10 * 1024 * 1024);
      }
      expectMemoryWithinBudget(byteMeasurement);
      reportMeasurement("PERF-02-over-bytes", {
        elapsedMs: Math.round(byteMeasurement.elapsedMs),
        compressedBytes: byteObserved,
        peakHeapMiB: Number(
          (byteMeasurement.peakHeapGrowthBytes / 1024 / 1024).toFixed(1),
        ),
        rssMiB: Number(
          (byteMeasurement.rssGrowthBytes / 1024 / 1024).toFixed(1),
        ),
      });

      expect(git(repo, ["rev-parse", "HEAD"])).toBe(headBefore);
      expect(await readFile(path.join(repo, ".git", "index"))).toEqual(
        indexBefore,
      );
      expect(git(repo, ["status", "--porcelain"])).toBe("");
    }, 120_000);

    it("PERF-02 rejects a patch over the apply cap before touching the parent workspace", async () => {
      const repo = await createTempRepo("mini-agent-perf-apply-cap-");
      const baseline = await captureBaseline({ workspaceRoot: repo });
      const worktree = await createWorktree({
        workspaceRoot: repo,
        planId: PLAN_ID,
        nodeId: "impl",
        attempt: 1,
        baseline: {
          tree: baseline.tree,
          fingerprint: baseline.fingerprint,
        },
      });
      await writeFiles(worktree.path, [
        { path: "a.txt", content: "changed a\n" },
        { path: "c.txt", content: "added c\n" },
      ]);
      const parentBefore = await readFile(path.join(repo, "a.txt"), "utf8");
      const service = new WorktreeApplyService({ maxPatchFiles: 1 });
      const identity = {
        planId: PLAN_ID,
        nodeId: "impl",
        attempt: 1,
        applyAttempt: 1,
        applyId: createApplyId(),
      };
      const measurement = await measureMemory(() =>
        service.prepare({
          workspaceRoot: repo,
          identity,
          worktree: {
            path: worktree.relativePath,
            nodeBaselineTree: worktree.baselineTree,
            baselineFingerprint: worktree.baselineFingerprint,
          },
        }),
      );
      expect(measurement.value).toMatchObject({
        kind: "conflict",
        reason: "patch_too_large",
        errorCode: "apply_conflict",
      });
      expect(await readFile(path.join(repo, "a.txt"), "utf8")).toBe(
        parentBefore,
      );
      expectMemoryWithinBudget(measurement);
    }, 30_000);

    it("PERF-03 keeps Graph results and events bounded for large transcripts and does not retain transcript bytes", async () => {
      const workspace = await mkdtemp(
        path.join(tmpdir(), "mini-agent-perf-transcript-"),
      );
      tempRoots.push(workspace);
      const plan = createAcceptedPlan({
        planId: PLAN_ID,
        nodes: Array.from({ length: transcriptNodeCount }, (_, index) => ({
          id: `node-${index + 1}`,
          type: "explore" as const,
          prompt: `Generate verbose transcript for node-${index + 1}.`,
          dependsOn: [],
        })),
      });
      const chunk = `${TRANSCRIPT_MARKER}${"t".repeat(
        transcriptMessageChars - TRANSCRIPT_MARKER.length,
      )}`;
      const transcriptPathPrefix = `.mini-agent/subagents/${SESSION_ID}/${PLAN_ID}`;

      const executor: NodeExecutor = {
        async execute(input) {
          const transcript = await SubagentTranscript.createForGraphNode({
            workspaceRoot: workspace,
            sessionId: SESSION_ID,
            planId: PLAN_ID,
            nodeId: input.nodeId,
            attempt: input.attempt,
            subagentType: input.type,
            prompt: input.prompt,
          });
          const message: Message = {
            role: "assistant",
            parts: [{ type: "text", text: chunk }],
          };
          for (let index = 0; index < transcriptMessagesPerNode; index += 1) {
            await transcript.recordMessage(message);
          }
          await transcript.recordResult({
            status: "completed",
            summary: `${input.nodeId} done`,
            findings: [],
          });
          await transcript.flush();
          return {
            envelope: largeEnvelope(input.nodeId),
            usage: USAGE,
            transcriptPath: transcript.relativePath,
          };
        },
      };
      const records: GraphRecord[] = [];
      const events: AgentEvent[] = [];
      const measurement = await measureMemory(() =>
        runGraph({
          plan,
          executor,
          signal: new AbortController().signal,
          permissionMode: "plan",
          isolationMode: "none",
          sessionId: SESSION_ID,
          gate: new DelegationScheduler(),
          recordSink: async (record) => {
            records.push(record);
          },
          emit: (event) => {
            events.push(event);
          },
        }),
      );
      const result = measurement.value;

      expect(measurement.elapsedMs).toBeLessThan(
        TRANSCRIPT_WALL_CLOCK_BUDGET_MS,
      );
      expect(result.status).toBe("completed");
      expect(result.nodes).toHaveLength(transcriptNodeCount);
      expect(result.nodes.map((node) => node.status)).toEqual(
        Array.from({ length: transcriptNodeCount }, () => "completed"),
      );
      expect(result.truncation?.applied).toBe(true);
      expect(jsonByteLength(result)).toBeLessThanOrEqual(
        MAX_GRAPH_RESULT_BYTES,
      );

      const transcriptSizes: number[] = [];
      for (const node of result.nodes) {
        expect(node.transcriptPath).not.toBeNull();
        const transcriptPath = node.transcriptPath;
        if (transcriptPath === null) {
          throw new Error(`Expected a transcript pointer for ${node.id}.`);
        }
        expect(transcriptPath.startsWith(`${transcriptPathPrefix}/`)).toBe(
          true,
        );
        const info = await stat(
          path.join(workspace, ...transcriptPath.split("/")),
        );
        transcriptSizes.push(info.size);
      }
      const totalTranscriptBytes = transcriptSizes.reduce(
        (total, size) => total + size,
        0,
      );
      expect(transcriptSizes).toHaveLength(transcriptNodeCount);
      expect(transcriptSizes.every((size) => size > 0)).toBe(true);
      expect(totalTranscriptBytes).toBeGreaterThanOrEqual(
        transcriptExpectedMinBytes,
      );

      for (const event of lifecycleEvents(events)) {
        expect(jsonByteLength(event)).toBeLessThanOrEqual(
          MAX_LIFECYCLE_EVENT_BYTES,
        );
      }
      const serialized = JSON.stringify({
        result,
        records,
        events,
      });
      expect(serialized).not.toContain(TRANSCRIPT_MARKER);
      expect(Buffer.byteLength(serialized, "utf8")).toBeLessThan(
        totalTranscriptBytes,
      );
      expect(measurement.retainedHeapGrowthBytes).toBeLessThan(
        totalTranscriptBytes,
      );
      expectMemoryWithinBudget(measurement);

      const payload = events.filter(
        (event): event is Extract<AgentEvent, { type: "graph_result" }> =>
          event.type === "graph_result",
      );
      expect(payload).toHaveLength(1);
      expect(payload[0]?.result.truncation?.applied).toBe(true);
      expect(lifecycleEvents(events)).toHaveLength(records.length);
      expect(records.at(-1)?.type).toBe("graph_finished");
      reportMeasurement("PERF-03", {
        elapsedMs: Math.round(measurement.elapsedMs),
        transcriptBytes: totalTranscriptBytes,
        resultBytes: jsonByteLength(result),
        retainedHeapMiB: Number(
          (measurement.retainedHeapGrowthBytes / 1024 / 1024).toFixed(1),
        ),
        peakHeapMiB: Number(
          (measurement.peakHeapGrowthBytes / 1024 / 1024).toFixed(1),
        ),
        rssMiB: Number((measurement.rssGrowthBytes / 1024 / 1024).toFixed(1)),
      });
    }, 90_000);
  },
);
