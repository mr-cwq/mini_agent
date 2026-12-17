import {
  access,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureBaseline } from "./baseline.js";
import {
  createGitRepo,
  git,
  gitAvailable,
  writeFiles,
} from "./git-test-support.js";
import { worktreeRelativePath } from "./isolation-paths.js";
import type { NodeExecutor } from "./node-executor.js";
import { reconstructGraph, scanDelegationRecords } from "./reconstruct.js";
import type { GraphRecord } from "./records.js";
import {
  type GraphResumeError,
  pendingImplementerNodes,
  resumeGraph,
  validateResumeIsolation,
} from "./resume.js";
import { openGate, TEST_PLAN_ID } from "./test-support.js";

const SYNTHETIC_BASELINE = {
  tree: "b".repeat(40),
  fingerprint: `bl1-${"c".repeat(64)}`,
};

let root: string | undefined;

beforeEach(() => {
  root = undefined;
});

afterEach(async () => {
  if (root !== undefined) {
    await rm(root, { recursive: true, force: true });
    root = undefined;
  }
});

function at(seconds: number): string {
  return new Date(Date.UTC(2026, 11, 15, 0, 0, seconds)).toISOString();
}

function base(seq: number) {
  return {
    recordVersion: 1 as const,
    planId: TEST_PLAN_ID,
    graphAttempt: 1,
    graphSeq: seq,
    at: at(seq),
  };
}

function worktreeFacts(nodeId: string, attempt: number) {
  return {
    path: worktreeRelativePath(TEST_PLAN_ID, nodeId, attempt),
    nodeBaselineTree: SYNTHETIC_BASELINE.tree,
    baselineFingerprint: SYNTHETIC_BASELINE.fingerprint,
  };
}

function reconstruct(records: readonly GraphRecord[]) {
  const content = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
  const scan = scanDelegationRecords(content);
  return {
    scan,
    reconstructed: reconstructGraph(scan.records, TEST_PLAN_ID, {
      warnings: scan.warnings,
    }),
  };
}

function planStarted(
  nodes: Array<{
    id: string;
    type: "implementer" | "explore";
    dependsOn?: string[];
    prompt?: string;
  }>,
  baseline = SYNTHETIC_BASELINE,
): GraphRecord {
  return {
    ...base(1),
    type: "plan_started",
    protocolVersion: 1,
    permissionMode: "ask",
    isolationMode: "worktree",
    baseline,
    budgets: { tokens: 500_000, timeMs: 1_800_000 },
    nodes: nodes.map((node) => ({
      id: node.id,
      type: node.type,
      dependsOn: node.dependsOn ?? [],
      prompt: node.prompt ?? "Work.",
    })),
  };
}

function implementerStarted(
  seq: number,
  worktree: {
    path: string;
    nodeBaselineTree: string;
    baselineFingerprint: string;
  } = worktreeFacts("build", 1),
): GraphRecord {
  return {
    ...base(seq),
    type: "node_started",
    nodeId: "build",
    attempt: 1,
    subagentType: "implementer",
    kind: "implementer",
    resumed: false,
    startedAt: at(seq),
    worktree,
  };
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

describe("resume isolation validation", () => {
  it("skips validation when no implementer is pending", async () => {
    const { reconstructed } = reconstruct([
      planStarted([
        { id: "build", type: "implementer" },
        { id: "review", type: "explore", dependsOn: ["build"] },
      ]),
      implementerStarted(2),
      {
        ...base(3),
        type: "node_finished",
        nodeId: "build",
        attempt: 1,
        status: "completed",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        startedAt: at(2),
        finishedAt: at(3),
        durationMs: 1_000,
        transcriptPath: `.mini-agent/delegation/${TEST_PLAN_ID}/node-build/attempt-1/transcript.jsonl`,
        worktreePreserved: true,
        envelope: { status: "completed", summary: "built" },
      },
    ]);

    expect(pendingImplementerNodes(reconstructed)).toEqual([]);
    const probe = vi.fn(async () => {
      throw new Error("probe must not run");
    });
    const outcome = await validateResumeIsolation({
      reconstruction: reconstructed,
      workspaceRoot: path.join(root ?? "", "missing"),
      policy: "reject",
      probe,
    });

    expect(outcome).toEqual({ ok: true, required: false, warnings: [] });
    expect(probe).not.toHaveBeenCalled();
  });

  it("requires a worktree isolation service to resume pending implementers", async () => {
    const { reconstructed } = reconstruct([
      planStarted([{ id: "build", type: "implementer" }]),
      implementerStarted(2),
    ]);
    const executor: NodeExecutor = {
      execute: async () => {
        throw new Error("executor must not run");
      },
    };

    await expect(
      resumeGraph({
        reconstruction: reconstructed,
        executor,
        signal: new AbortController().signal,
        gate: openGate(),
      }),
    ).rejects.toMatchObject({
      name: "GraphResumeError",
      code: "graph_not_resumable",
      message: expect.stringMatching(/worktree isolation is required/i),
    } satisfies Partial<GraphResumeError>);
  });

  it.skipIf(!gitAvailable)(
    "warns about a missing old worktree without blocking validation",
    async () => {
      root = await createGitRepo();
      const baseline = await captureBaseline({ workspaceRoot: root });
      const { reconstructed } = reconstruct([
        planStarted([{ id: "build", type: "implementer" }], {
          tree: baseline.tree,
          fingerprint: baseline.fingerprint,
        }),
        {
          ...implementerStarted(2, {
            path: worktreeRelativePath(TEST_PLAN_ID, "build", 1),
            nodeBaselineTree: baseline.tree,
            baselineFingerprint: baseline.fingerprint,
          }),
        },
      ]);

      const outcome = await validateResumeIsolation({
        reconstruction: reconstructed,
        workspaceRoot: root,
        policy: "reject",
      });

      expect(outcome).toMatchObject({ ok: true, required: true });
      if (!outcome.ok) {
        return;
      }
      expect(outcome.warnings).toHaveLength(1);
      expect(outcome.warnings[0]).toMatch(/missing/i);
      expect(outcome.warnings[0]).toContain(
        worktreeRelativePath(TEST_PLAN_ID, "build", 1),
      );
      expect(
        await exists(
          path.join(
            root,
            ".mini-agent",
            "delegation",
            TEST_PLAN_ID,
            "baseline.json",
          ),
        ),
      ).toBe(false);
    },
  );

  it.skipIf(!gitAvailable)(
    "rejects an unsafe or occupied next worktree path before starting",
    async () => {
      root = await createGitRepo();
      await mkdir(path.join(root, ".mini-agent"), { recursive: true });
      await writeFile(path.join(root, ".mini-agent", "worktrees"), "blocked");
      const baseline = await captureBaseline({ workspaceRoot: root });
      const { reconstructed } = reconstruct([
        planStarted([{ id: "build", type: "implementer" }], {
          tree: baseline.tree,
          fingerprint: baseline.fingerprint,
        }),
        implementerStarted(2, {
          path: worktreeRelativePath(TEST_PLAN_ID, "build", 1),
          nodeBaselineTree: baseline.tree,
          baselineFingerprint: baseline.fingerprint,
        }),
      ]);

      const outcome = await validateResumeIsolation({
        reconstruction: reconstructed,
        workspaceRoot: root,
        policy: "reject",
      });

      expect(outcome).toMatchObject({
        ok: false,
        reason: "worktree_unavailable",
        details: { cause: "worktree_path_unsafe", nodeId: "build", attempt: 2 },
      });

      await rm(path.join(root, ".mini-agent", "worktrees"));
      const occupied = path.join(
        root,
        ...worktreeRelativePath(TEST_PLAN_ID, "build", 2).split("/"),
      );
      await mkdir(occupied, { recursive: true });
      const occupiedOutcome = await validateResumeIsolation({
        reconstruction: reconstructed,
        workspaceRoot: root,
        policy: "reject",
      });
      expect(occupiedOutcome).toMatchObject({
        ok: false,
        reason: "worktree_unavailable",
        details: { cause: "path_exists", nodeId: "build", attempt: 2 },
      });
    },
  );

  it.skipIf(!gitAvailable)(
    "rejects changed baseline repository metadata with baseline_unsupported",
    async () => {
      root = await createGitRepo();
      const baseline = await captureBaseline({ workspaceRoot: root });
      const manifestDirectory = path.join(
        root,
        ".mini-agent",
        "delegation",
        TEST_PLAN_ID,
      );
      await mkdir(manifestDirectory, { recursive: true });
      await writeFile(
        path.join(manifestDirectory, "baseline.json"),
        JSON.stringify(baseline.manifest),
        "utf8",
      );
      let currentAutocrlf: string | undefined;
      try {
        currentAutocrlf = git(root, [
          "config",
          "--get",
          "core.autocrlf",
        ]).trim();
      } catch {
        currentAutocrlf = undefined;
      }
      git(root, [
        "config",
        "core.autocrlf",
        currentAutocrlf === "true" ? "false" : "true",
      ]);
      const { reconstructed } = reconstruct([
        planStarted([{ id: "build", type: "implementer" }], {
          tree: baseline.tree,
          fingerprint: baseline.fingerprint,
        }),
        implementerStarted(2, {
          path: worktreeRelativePath(TEST_PLAN_ID, "build", 1),
          nodeBaselineTree: baseline.tree,
          baselineFingerprint: baseline.fingerprint,
        }),
      ]);

      const outcome = await validateResumeIsolation({
        reconstruction: reconstructed,
        workspaceRoot: root,
        policy: "reject",
      });

      expect(outcome).toMatchObject({
        ok: false,
        reason: "baseline_unsupported",
        details: {
          cause: "baseline_metadata_mismatch",
          fields: ["coreAutocrlf"],
        },
      });
      expect(
        await readFile(path.join(manifestDirectory, "baseline.json"), "utf8"),
      ).toBe(JSON.stringify(baseline.manifest));
    },
  );

  it.skipIf(!gitAvailable)(
    "reports a baseline capture failure reason without persisting artifacts",
    async () => {
      root = await createGitRepo("mini-agent-resume-baseline-", [
        { path: "README.md", content: "root\n" },
        { path: ".env", content: "TOKEN=old\n" },
      ]);
      const baseline = await captureBaseline({ workspaceRoot: root });
      await writeFiles(root, [{ path: ".env", content: "TOKEN=new\n" }]);
      const { reconstructed } = reconstruct([
        planStarted([{ id: "build", type: "implementer" }], {
          tree: baseline.tree,
          fingerprint: baseline.fingerprint,
        }),
        {
          ...implementerStarted(2, {
            path: worktreeRelativePath(TEST_PLAN_ID, "build", 1),
            nodeBaselineTree: baseline.tree,
            baselineFingerprint: baseline.fingerprint,
          }),
        },
      ]);

      const outcome = await validateResumeIsolation({
        reconstruction: reconstructed,
        workspaceRoot: root,
        policy: "reject",
      });

      expect(outcome).toMatchObject({
        ok: false,
        reason: "baseline_incomplete",
        details: { cause: "excluded_path_changed", paths: [".env"] },
      });
      if (outcome.ok) {
        return;
      }
      expect(outcome.message).toMatch(/baseline_incomplete/);
      expect(
        await exists(
          path.join(
            root,
            ".mini-agent",
            "delegation",
            TEST_PLAN_ID,
            "baseline.json",
          ),
        ),
      ).toBe(false);
      expect(await readdir(path.join(root, ".mini-agent", "tmp"))).toEqual([]);
    },
  );
});
