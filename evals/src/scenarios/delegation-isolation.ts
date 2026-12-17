import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type AgentEvent,
  type BaselineManifest,
  createPermissionPolicy,
  type GraphRecord,
  reconstructGraph,
  runAgent,
  SessionStore,
  scanDelegationRecords,
} from "@mini-agent/core";
import { createBuiltinTools } from "@mini-agent/tools";
import { expectRecordTypes, readSessionRecords } from "../assertions.ts";
import { graphResult } from "../graph-view.ts";
import { scriptedProvider, textTurn, toolTurn } from "../provider.ts";
import type { EvalScenario } from "../scenario.ts";

const SESSION_ID = "delegation-isolation";
const PROMPT = "Update the greeting.";
const GREETING = 'export const greeting = "hello from the worktree";\n';
const DIRTY_APP = 'export const app = "dirty baseline";\n';
const UNTRACKED = "untracked baseline\n";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trimEnd();
}

function normalize(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

async function fileText(filePath: string): Promise<string> {
  return normalize(await readFile(filePath, "utf8"));
}

/**
 * Stage 5 conformance: runs one implementer in a real git fixture workspace
 * and verifies the dirty/untracked graph baseline, worktree apply with
 * evidence, cleanup after landing, archived transcript, and reconstructed
 * apply state.
 */
export const delegationIsolationScenario: EvalScenario = {
  name: "delegation-isolation",
  fixture: "delegation-isolation",
  async run({ workspace }) {
    try {
      git(workspace, ["init", "-q"]);
    } catch (error) {
      throw new Error(
        `delegation-isolation requires git on PATH: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    git(workspace, ["config", "user.email", "eval@example.com"]);
    git(workspace, ["config", "user.name", "Eval User"]);
    git(workspace, ["add", "-A"]);
    git(workspace, ["commit", "-qm", "initial"]);

    const canonicalWorkspace = await realpath(workspace);
    await writeFile(path.join(workspace, "src", "app.ts"), DIRTY_APP, "utf8");
    await mkdir(path.join(workspace, "notes"), { recursive: true });
    await writeFile(
      path.join(workspace, "notes", "dirty.txt"),
      UNTRACKED,
      "utf8",
    );
    await writeFile(path.join(workspace, ".env"), "SECRET=fixture\n", "utf8");
    await writeFile(path.join(workspace, "ignored.txt"), "ignored\n", "utf8");

    const sessions = path.join(workspace, ".mini-agent", "sessions");
    const store = await SessionStore.create(sessions, {
      model: "parent-model",
      profile: "main",
      permissionMode: "auto",
      workspaceRoot: workspace,
      cwd: workspace,
    });
    const parent = scriptedProvider(
      toolTurn(
        "task_plan",
        {
          protocolVersion: 1,
          nodes: [
            {
              id: "change",
              type: "implementer",
              prompt: PROMPT,
              dependsOn: [],
            },
          ],
        },
        "call_plan",
      ),
      textTurn("The isolated plan completed."),
    );
    const subagent = scriptedProvider(
      toolTurn(
        "write_file",
        { path: "src/greeting.ts", content: GREETING },
        "call_write_greeting",
      ),
      toolTurn(
        "submit_result",
        {
          summary: "Updated the greeting.",
          findings: ["Wrote src/greeting.ts in the worktree."],
          files_touched: ["src/greeting.ts"],
        },
        "call_submit_change",
      ),
    );

    const events: AgentEvent[] = [];
    const records: GraphRecord[] = [];
    const run = await runAgent("run the isolated plan", {
      execution: {
        provider: parent,
        model: "parent-model",
        subagentProvider: subagent,
        subagentModel: "subagent-model",
        permissions: createPermissionPolicy("auto"),
        workspaceRoot: workspace,
        checkpoint: {
          async createCheckpoint() {
            return {
              checkpointId: "cp_eval_isolation",
              complete: true,
              fileCount: 0,
              bytes: 0,
            };
          },
        },
      },
      tools: createBuiltinTools(),
      system: "parent system",
      sessionId: SESSION_ID,
      onEvent: (event) => events.push(event),
      onDelegationRecord: async (record) => {
        const graphRecord = record as GraphRecord;
        records.push(graphRecord);
        await store.recordDelegation(graphRecord);
      },
    });

    assert.equal(run.reason, "completed");
    const graph = graphResult(events, "call_plan");
    assert.match(graph.planId, /^plan_[0-9A-HJKMNP-TV-Z]{26}$/);
    assert.equal(graph.status, "completed");
    const node = graph.nodes[0];
    assert.ok(node, "Expected the implementer node in the Graph result.");
    assert.equal(node.id, "change");
    assert.equal(node.status, "completed");
    assert.equal(node.envelope?.summary, "Updated the greeting.");
    assert.equal(node.apply.status, "applied");
    assert.equal(node.apply.error, null);
    assert.equal(node.apply.conflictRef, null);
    const worktreePath = `.mini-agent/worktrees/${graph.planId}/node-change/attempt-1`;
    const archivePath = `.mini-agent/delegation/${graph.planId}/node-change/attempt-1/transcript.jsonl`;
    assert.equal(node.worktree?.path, worktreePath);
    assert.equal(node.worktree?.status, "removed");
    assert.match(
      node.worktree?.baselineFingerprint ?? "",
      /^bl1-[0-9a-f]{64}$/,
    );
    assert.equal(node.transcriptPath, archivePath);

    // Records: baseline captured from dirty/untracked state, worktree facts
    // around the isolated execution, and a preserved dirty outcome.
    const planStarted = records[0];
    assert.equal(planStarted?.type, "plan_started");
    assert.ok(planStarted && planStarted.type === "plan_started");
    assert.equal(planStarted.isolationMode, "worktree");
    assert.equal(planStarted.applyMode, "pending");
    assert.equal(planStarted.taskCallId, "call_plan");
    const baseline = planStarted.baseline;
    assert.ok(baseline, "Expected plan_started baseline facts.");
    assert.match(baseline.tree, /^[0-9a-f]{40,64}$/);
    assert.match(baseline.fingerprint, /^bl1-[0-9a-f]{64}$/);
    const started = records.find((record) => record.type === "node_started");
    assert.ok(started && started.type === "node_started");
    assert.deepEqual(started.worktree, {
      path: worktreePath,
      nodeBaselineTree: baseline.tree,
      baselineFingerprint: baseline.fingerprint,
    });
    const finished = records.find((record) => record.type === "node_finished");
    assert.ok(finished && finished.type === "node_finished");
    assert.equal(finished.status, "completed");
    assert.equal(finished.worktreePreserved, true);
    assert.equal(finished.applyStatus, "pending");
    assert.equal(finished.transcriptPath, archivePath);
    assert.equal(
      finished.liveTranscriptPath,
      `${worktreePath}/.mini-agent/subagents/${SESSION_ID}/${graph.planId}/change/attempt-1.jsonl`,
    );
    const applyStarted = records.find(
      (record) => record.type === "apply_started",
    );
    assert.ok(applyStarted && applyStarted.type === "apply_started");
    assert.equal(applyStarted.applySequence, 1);
    assert.equal(applyStarted.safetyCheckpointId, "cp_eval_isolation");
    assert.deepEqual(applyStarted.approval, { required: false });
    const applyPrepared = records.find(
      (record) => record.type === "apply_prepared",
    );
    assert.ok(applyPrepared && applyPrepared.type === "apply_prepared");
    assert.equal(applyPrepared.applySequence, 1);
    assert.equal(applyPrepared.filesChanged, 1);
    const applyFinished = records.find(
      (record) => record.type === "apply_finished",
    );
    assert.ok(applyFinished && applyFinished.type === "apply_finished");
    assert.equal(applyFinished.status, "applied");
    assert.equal(applyFinished.applySequence, 1);
    assert.equal(applyFinished.worktreePreserved, false);
    assert.equal(applyFinished.error, null);
    assert.equal(applyFinished.conflictRef, null);
    assert.equal(applyFinished.checkpointId, "cp_eval_isolation");

    const manifestPath = path.join(
      workspace,
      ".mini-agent",
      "delegation",
      graph.planId,
      "baseline.json",
    );
    const manifest = JSON.parse(
      await readFile(manifestPath, "utf8"),
    ) as BaselineManifest;
    assert.equal(manifest.tree, baseline.tree);
    assert.equal(manifest.fingerprint, baseline.fingerprint);
    assert.equal(
      manifest.included.find((entry) => entry.path === "src/app.ts")?.source,
      "modified",
    );
    assert.equal(
      manifest.included.find((entry) => entry.path === "notes/dirty.txt")
        ?.source,
      "untracked",
    );
    assert.ok(
      manifest.excluded.some(
        (entry) => entry.path === ".env" && entry.reason === "secret-like",
      ),
    );
    assert.ok(!manifest.included.some((entry) => entry.path === "ignored.txt"));
    assert.equal(
      git(workspace, ["cat-file", "blob", `${baseline.tree}:src/app.ts`]),
      DIRTY_APP.trimEnd(),
    );
    assert.equal(
      git(workspace, ["cat-file", "blob", `${baseline.tree}:notes/dirty.txt`]),
      UNTRACKED.trimEnd(),
    );
    assert.equal(
      git(workspace, [
        "rev-parse",
        `refs/mini-agent/delegation/${graph.planId}/baseline`,
      ]),
      baseline.tree,
    );

    // The parent workspace landed the greeting while preserving dirty/untracked
    // baseline files and excluding untracked secrets.
    assert.equal(
      await fileText(path.join(workspace, "src", "greeting.ts")),
      GREETING,
    );
    assert.equal(
      await fileText(path.join(workspace, "src", "app.ts")),
      DIRTY_APP,
    );
    assert.equal(
      await fileText(path.join(workspace, "notes", "dirty.txt")),
      UNTRACKED,
    );
    assert.equal(
      await fileText(path.join(workspace, ".env")),
      "SECRET=fixture\n",
    );
    const worktreeRoot = path.join(
      canonicalWorkspace,
      ...worktreePath.split("/"),
    );
    await assert.rejects(
      readFile(path.join(worktreeRoot, "src", "greeting.ts"), "utf8"),
      {
        code: "ENOENT",
      },
    );
    const applyDir = path.join(
      workspace,
      ".mini-agent",
      "delegation",
      graph.planId,
      "node-change",
      "attempt-1",
      "apply-1",
    );
    for (const file of ["change.patch", "apply-manifest.json", "apply.log"]) {
      await readFile(path.join(applyDir, file), "utf8");
    }
    await assert.rejects(
      readFile(path.join(applyDir, "conflict.json"), "utf8"),
      { code: "ENOENT" },
    );
    const applyManifest = JSON.parse(
      await readFile(path.join(applyDir, "apply-manifest.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(applyManifest.status, "applied");
    assert.equal(applyManifest.filesChanged, 1);

    // The transcript is archived before worktree cleanup.
    const archive = await readFile(
      path.join(workspace, ...archivePath.split("/")),
      "utf8",
    );
    const archivedLines = archive
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(archivedLines[0]?.type, "subagent_start");
    assert.equal(archivedLines[0]?.planId, graph.planId);
    assert.equal(archivedLines[0]?.nodeId, "change");
    assert.equal(archivedLines[0]?.attempt, 1);
    assert.equal(archivedLines[0]?.prompt, PROMPT);
    const archivedResult = archivedLines.at(-1);
    assert.equal(archivedResult?.type, "subagent_result");
    assert.equal(
      (archivedResult?.result as { status?: unknown } | undefined)?.status,
      "completed",
    );
    assert.ok(finished.liveTranscriptPath);
    await assert.rejects(
      readFile(
        path.join(
          canonicalWorkspace,
          ...finished.liveTranscriptPath.split("/"),
        ),
        "utf8",
      ),
      { code: "ENOENT" },
    );

    // Records appended to the session file reconstruct the completed graph
    // with its applied status, removed worktree, and archived transcript.
    const sessionRecords = await readSessionRecords(store.path);
    assert.equal(sessionRecords.malformedLines, 0);
    expectRecordTypes(sessionRecords.records, [
      "session_start",
      "plan_started",
      "node_started",
      "node_finished",
      "apply_started",
      "apply_prepared",
      "apply_finished",
      "graph_finished",
    ]);
    const scan = scanDelegationRecords(await readFile(store.path, "utf8"));
    assert.deepEqual(scan.warnings, []);
    const reconstructed = reconstructGraph(scan.records, graph.planId, {
      warnings: scan.warnings,
    });
    assert.equal(reconstructed.status, "completed");
    assert.equal(reconstructed.resumable, false);
    const rebuilt = reconstructed.result;
    if (!("nodes" in rebuilt)) {
      throw new Error("Expected a reconstructed Graph result.");
    }
    const rebuiltNode = rebuilt.nodes[0];
    assert.equal(rebuiltNode?.id, "change");
    assert.equal(rebuiltNode?.status, "completed");
    assert.equal(rebuiltNode?.apply.status, "applied");
    assert.equal(rebuiltNode?.transcriptPath, archivePath);
    assert.equal(rebuiltNode?.worktree?.path, worktreePath);
    assert.equal(rebuiltNode?.worktree?.status, "removed");
    assert.equal(
      rebuiltNode?.worktree?.baselineFingerprint,
      baseline.fingerprint,
    );
  },
};
