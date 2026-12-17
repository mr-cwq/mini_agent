import { readFile, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type archiveGraphNodeTranscript,
  SubagentTranscript,
} from "../subagent.js";
import { captureBaseline, computeBaselineFingerprint } from "./baseline.js";
import {
  createGitRepo,
  git,
  gitAvailable,
  hasGitRef,
  pathExists,
  writeFiles,
} from "./git-test-support.js";
import { WorktreeIsolation } from "./isolation.js";
import { nodeBaselineRefName } from "./isolation-paths.js";
import type {
  DelegationExecutionFacts,
  NodeExecutionInput,
} from "./node-executor.js";
import { randomSource, TEST_PLAN_ID } from "./test-support.js";

const BASELINE_CASES = 4;
const WORKTREE_CASES = 8;
const BASELINE_SEED = 0x15_0100;
const WORKTREE_SEED = 0x15_0107;

function graphNodeInput(nodeId: string): NodeExecutionInput {
  return {
    planId: TEST_PLAN_ID,
    nodeId,
    type: "implementer",
    prompt: "Do it.",
    attempt: 1,
    sessionId: "session_1",
    signal: new AbortController().signal,
  };
}

async function createLiveTranscript(
  worktreeRoot: string,
  nodeId: string,
): Promise<string> {
  const transcript = await SubagentTranscript.createForGraphNode({
    workspaceRoot: worktreeRoot,
    sessionId: "session_1",
    planId: TEST_PLAN_ID,
    nodeId,
    attempt: 1,
    subagentType: "implementer",
    prompt: "Do it.",
  });
  await transcript.recordResult({
    status: "completed",
    summary: "done",
    findings: [],
  });
  await transcript.flush();
  return transcript.relativePath;
}

function factsFor(
  outcome: "completed" | "failed" | "budget_exceeded" | "cancelled",
  transcriptPath: string | undefined,
): DelegationExecutionFacts {
  const envelope =
    outcome === "completed"
      ? { status: "completed" as const, summary: "done", findings: [] }
      : outcome === "failed"
        ? { status: "error" as const, error: "boom" }
        : outcome === "budget_exceeded"
          ? {
              status: "budget_exceeded" as const,
              summary: "partial",
              findings: [],
            }
          : { status: "cancelled" as const, error: "stopped" };
  return {
    envelope,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    ...(transcriptPath !== undefined ? { transcriptPath } : {}),
    ...(outcome === "failed"
      ? { failure: { code: "subagent_error", message: "boom" } }
      : {}),
    ...(outcome === "budget_exceeded"
      ? { budgetExceededBy: "tokens" as const }
      : {}),
  };
}

describe.skipIf(!gitAvailable)(
  "baseline fingerprint stability (property)",
  () => {
    it("stays stable for identical workspace state and changes when included content changes", async () => {
      const random = randomSource(BASELINE_SEED);

      for (let index = 0; index < BASELINE_CASES; index += 1) {
        const trackedCount = 2 + Math.floor(random() * 3);
        const tracked = [
          "README.md",
          ...Array.from(
            { length: trackedCount - 1 },
            (_, fileIndex) => `src/f${fileIndex}.txt`,
          ),
        ];
        const repo = await createGitRepo("mini-agent-prop-baseline-", [
          ...tracked.map((filePath, fileIndex) => ({
            path: filePath,
            content: `v0-${fileIndex}\n`,
          })),
          { path: ".gitignore", content: "ignored-*\n" },
        ]);
        try {
          const modified =
            tracked[Math.floor(random() * tracked.length)] ?? "README.md";
          await writeFiles(repo, [
            { path: modified, content: `dirty-${index}\n` },
          ]);
          let deleted: string | undefined;
          if (tracked.length > 2) {
            const candidate = tracked[tracked.length - 1] ?? "README.md";
            if (candidate !== modified) {
              deleted = candidate;
              await unlink(path.join(repo, ...deleted.split("/")));
            }
          }
          const untracked = Array.from(
            { length: 1 + Math.floor(random() * 2) },
            (_, fileIndex) => `new/u${fileIndex}.txt`,
          );
          await writeFiles(
            repo,
            untracked.map((filePath, fileIndex) => ({
              path: filePath,
              content: `untracked-${fileIndex}\n`,
            })),
          );
          const secret = `secret-${index}.pem`;
          await writeFiles(repo, [{ path: secret, content: "secret\n" }]);
          const ignored = `ignored-${index}.txt`;
          await writeFile(path.join(repo, ignored), "ignored\n", "utf8");

          const first = await captureBaseline({ workspaceRoot: repo });
          const second = await captureBaseline({ workspaceRoot: repo });

          expect(second, `case ${index} repeat capture`).toEqual(first);
          expect(first.fingerprint).toBe(
            computeBaselineFingerprint({
              head: first.head,
              tree: first.tree,
              ...first.manifest.repository,
            }),
          );
          const expectedIncluded = [
            ".gitignore",
            ...tracked.filter((file) => file !== deleted),
            ...untracked,
          ].sort();
          expect(
            first.manifest.included.map((file) => file.path),
            `case ${index} included`,
          ).toEqual(expectedIncluded);
          expect(
            first.manifest.excluded.find((entry) => entry.path === secret)
              ?.reason,
            `case ${index} secret exclude`,
          ).toBe("secret-like");
          expect(
            first.manifest.excluded.some((entry) => entry.path === ignored),
            `case ${index} ignored`,
          ).toBe(false);
          const treePaths = git(repo, [
            "ls-tree",
            "-r",
            "--name-only",
            "-z",
            first.tree,
          ])
            .split("\0")
            .filter(Boolean)
            .sort();
          expect(treePaths, `case ${index} tree`).toEqual(expectedIncluded);

          await writeFiles(repo, [
            { path: `extra-${index}.key`, content: "key\n" },
          ]);
          await writeFile(
            path.join(repo, `ignored-extra-${index}.txt`),
            "ignored\n",
            "utf8",
          );
          const withMoreExcluded = await captureBaseline({
            workspaceRoot: repo,
          });
          expect(withMoreExcluded.tree, `case ${index} excluded tree`).toBe(
            first.tree,
          );
          expect(
            withMoreExcluded.fingerprint,
            `case ${index} excluded fingerprint`,
          ).toBe(first.fingerprint);

          const includedPath =
            tracked.find((file) => file !== deleted) ?? "README.md";
          await writeFiles(repo, [
            { path: includedPath, content: `changed-${index}\n` },
          ]);
          const changed = await captureBaseline({ workspaceRoot: repo });
          expect(changed.tree, `case ${index} changed tree`).not.toBe(
            first.tree,
          );
          expect(
            changed.fingerprint,
            `case ${index} changed fingerprint`,
          ).not.toBe(first.fingerprint);
        } finally {
          await rm(repo, { recursive: true, force: true });
        }
      }
    }, 60_000);
  },
);

type Outcome = "completed" | "failed" | "budget_exceeded" | "cancelled";
type TranscriptMode = "present" | "missing" | "archive-failure";

describe.skipIf(!gitAvailable)(
  "worktree preserve and clean rules (property)",
  () => {
    it("always preserves at finalize and removes only through cleanupApplied", async () => {
      const repo = await createGitRepo("mini-agent-prop-worktree-");
      try {
        const random = randomSource(WORKTREE_SEED);
        const outcomes: readonly Outcome[] = [
          "completed",
          "failed",
          "budget_exceeded",
          "cancelled",
        ];
        const cases: Array<{
          outcome: Outcome;
          dirty: boolean;
          transcript: TranscriptMode;
        }> = [
          { outcome: "completed", dirty: false, transcript: "present" },
          { outcome: "completed", dirty: true, transcript: "present" },
        ];
        for (let index = 2; index < WORKTREE_CASES; index += 1) {
          const outcome =
            outcomes[Math.floor(random() * outcomes.length)] ?? "completed";
          const dirty = random() < 0.5;
          const roll = random();
          const transcript: TranscriptMode =
            roll < 0.5
              ? "present"
              : roll < 0.75
                ? "missing"
                : "archive-failure";
          cases.push({ outcome, dirty, transcript });
        }

        for (let index = 0; index < cases.length; index += 1) {
          const testCase = cases[index];
          if (!testCase) {
            continue;
          }
          const nodeId = `impl-${index}`;
          const input = graphNodeInput(nodeId);
          const isolation = new WorktreeIsolation({
            workspaceRoot: repo,
            ...(testCase.transcript === "archive-failure"
              ? {
                  archiveTranscript: (async () => {
                    throw new Error("archive failed");
                  }) as typeof archiveGraphNodeTranscript,
                }
              : {}),
          });
          const prepared = await isolation.prepare(input);
          const worktreeRoot = prepared?.executionRoot;
          if (!prepared || !worktreeRoot) {
            throw new Error(`case ${index}: expected worktree preparation`);
          }
          if (testCase.dirty) {
            await writeFiles(worktreeRoot, [
              { path: `dirty-${index}.txt`, content: "dirty\n" },
            ]);
          }
          let liveRelative: string | undefined;
          if (testCase.transcript !== "missing") {
            liveRelative = await createLiveTranscript(worktreeRoot, nodeId);
          }
          const finish = await isolation.finalize({
            input,
            facts: factsFor(testCase.outcome, liveRelative),
            worktree: prepared.worktree,
          });

          const archived = testCase.transcript === "present";
          const label = `case ${index} (${testCase.outcome}, dirty=${testCase.dirty}, transcript=${testCase.transcript})`;
          expect(finish.worktreePreserved, label).toBe(true);
          expect(await pathExists(worktreeRoot), label).toBe(true);
          expect(
            hasGitRef(repo, nodeBaselineRefName(TEST_PLAN_ID, nodeId, 1)),
            label,
          ).toBe(true);

          const archiveRelative = `.mini-agent/delegation/${TEST_PLAN_ID}/node-${nodeId}/attempt-1/transcript.jsonl`;
          if (archived) {
            expect(finish.transcriptPath, label).toBe(archiveRelative);
            await expect(
              readFile(path.join(repo, ...archiveRelative.split("/")), "utf8"),
              label,
            ).resolves.toContain("subagent_start");
            expect(finish.liveTranscriptPath, label).toBe(
              `${prepared.worktree.path}/${liveRelative}`,
            );
            expect(finish.warnings, label).toBeUndefined();
          } else if (testCase.transcript === "archive-failure") {
            const liveWorkspacePath = `${prepared.worktree.path}/${liveRelative}`;
            expect(finish.transcriptPath, label).toBe(liveWorkspacePath);
            expect(finish.liveTranscriptPath, label).toBe(liveWorkspacePath);
            expect(finish.warnings?.join(" "), label).toMatch(/archive/i);
          } else {
            expect(finish.transcriptPath, label).toBeUndefined();
            expect(finish.liveTranscriptPath, label).toBeUndefined();
            expect(finish.warnings, label).toBeUndefined();
          }

          const cleanup = await isolation.cleanupApplied({
            input,
            worktree: prepared.worktree,
          });
          expect(cleanup.worktreePreserved, label).toBe(!archived);
          expect(await pathExists(worktreeRoot), label).toBe(!archived);
          expect(
            hasGitRef(repo, nodeBaselineRefName(TEST_PLAN_ID, nodeId, 1)),
            label,
          ).toBe(!archived);
        }
      } finally {
        await rm(repo, { recursive: true, force: true });
      }
    }, 60_000);
  },
);
