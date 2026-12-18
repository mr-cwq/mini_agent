import assert from "node:assert/strict";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import {
  type AgentEvent,
  type ApprovalRequest,
  type ApprovalResolution,
  type Approver,
  createPermissionPolicy,
  type GraphRecord,
  reconstructGraph,
  runAgent,
  SessionStore,
  scanDelegationRecords,
} from "@mini-agent/core";
import { createBuiltinTools } from "@mini-agent/tools";
import { expectRecordTypes, readSessionRecords } from "../assertions.ts";
import { fileText, git } from "../git.ts";
import { graphResult } from "../graph-view.ts";
import { PlanNodeRouter } from "../plan-router.ts";
import { scriptedProvider, textTurn, toolTurn } from "../provider.ts";
import type { EvalScenario } from "../scenario.ts";

const SESSION_ID = "delegation-apply";
const CHANGE_PROMPT = "Update the greeting.";
const VERIFY_PROMPT = "Verify the landed greeting.";
const GREETING = 'export const greeting = "hello from apply";\n';

/**
 * Stage 5 conformance: runs an ask-mode graph in a real git fixture with one
 * implementer and a dependent reviewer. The implementer's change is gated by
 * apply approval, lands in the parent workspace, archives its apply evidence,
 * unblocks the dependent to observe the landed file, and reconstructs from the
 * session records.
 */
export const delegationApplyScenario: EvalScenario = {
  name: "delegation-apply",
  fixture: "delegation-apply",
  async run({ workspace }) {
    try {
      git(workspace, ["init", "-q"]);
    } catch (error) {
      throw new Error(
        `delegation-apply requires git on PATH: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    git(workspace, ["config", "user.email", "eval@example.com"]);
    git(workspace, ["config", "user.name", "Eval User"]);
    git(workspace, ["add", "-A"]);
    git(workspace, ["commit", "-qm", "initial"]);

    const sessions = path.join(workspace, ".mini-agent", "sessions");
    const store = await SessionStore.create(sessions, {
      model: "parent-model",
      profile: "main",
      permissionMode: "ask",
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
              prompt: CHANGE_PROMPT,
              dependsOn: [],
            },
            {
              id: "verify",
              type: "reviewer",
              prompt: VERIFY_PROMPT,
              dependsOn: ["change"],
            },
          ],
        },
        "call_plan",
      ),
      textTurn("The apply plan completed."),
    );
    const implementer = scriptedProvider(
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
    const reviewer = scriptedProvider(
      toolTurn("read_file", { path: "src/greeting.ts" }, "call_read_greeting"),
      toolTurn(
        "submit_result",
        {
          summary: "Verified the landed greeting.",
          findings: ["The parent workspace contains the applied greeting."],
          files_touched: ["src/greeting.ts"],
        },
        "call_submit_verify",
      ),
    );
    const subagent = new PlanNodeRouter([
      { marker: CHANGE_PROMPT, provider: implementer },
      { marker: VERIFY_PROMPT, provider: reviewer },
    ]);

    const requests: ApprovalRequest[] = [];
    const resolutions: ApprovalResolution[] = [];
    let greetingExistedDuringApplyApproval: boolean | undefined;
    const approver: Approver = {
      async request(request) {
        requests.push(request);
        if (request.preview.kind === "apply") {
          greetingExistedDuringApplyApproval = await readFile(
            path.join(workspace, "src", "greeting.ts"),
            "utf8",
          ).then(
            () => true,
            () => false,
          );
        }
        return { scope: "once" };
      },
    };
    let checkpointCalls = 0;
    const events: AgentEvent[] = [];
    const records: GraphRecord[] = [];
    const run = await runAgent("run the apply plan", {
      execution: {
        provider: parent,
        model: "parent-model",
        subagentProvider: subagent,
        subagentModel: "subagent-model",
        permissions: createPermissionPolicy("ask"),
        workspaceRoot: workspace,
        approver,
        checkpoint: {
          async createCheckpoint() {
            checkpointCalls += 1;
            return {
              checkpointId: "cp_eval_apply",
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
      onApprovalResolved: (resolution) => resolutions.push(resolution),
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
    assert.deepEqual(
      graph.nodes.map((node) => [node.id, node.status, node.apply.status]),
      [
        ["change", "completed", "applied"],
        ["verify", "completed", "not_applicable"],
      ],
    );
    const changeNode = graph.nodes[0];
    const verifyNode = graph.nodes[1];
    assert.ok(changeNode && verifyNode);
    assert.equal(changeNode.apply.error, null);
    assert.equal(changeNode.apply.conflictRef, null);
    const worktreePath = `.mini-agent/worktrees/${graph.planId}/node-change/attempt-1`;
    const archivePath = `.mini-agent/delegation/${graph.planId}/node-change/attempt-1/transcript.jsonl`;
    assert.equal(changeNode.worktree?.path, worktreePath);
    assert.equal(changeNode.worktree?.status, "removed");
    assert.equal(changeNode.transcriptPath, archivePath);
    assert.match(
      changeNode.worktree?.baselineFingerprint ?? "",
      /^bl1-[0-9a-f]{64}$/,
    );
    assert.ok(verifyNode.transcriptPath);

    // Approval gate: the implementer's write and the apply each asked once;
    // the parent file did not exist when apply approval was requested.
    assert.equal(requests.length, 2);
    const fileRequest = requests[0];
    const applyRequest = requests[1];
    assert.ok(fileRequest && applyRequest);
    assert.equal(fileRequest.toolName, "write_file");
    assert.equal(fileRequest.preview.kind, "file");
    assert.equal(applyRequest.toolName, "apply");
    assert.equal(applyRequest.preview.kind, "apply");
    assert.equal(greetingExistedDuringApplyApproval, false);
    assert.deepEqual(
      resolutions.map((resolution) => ({
        outcome: resolution.outcome,
        toolName: resolution.request.toolName,
        previewKind: resolution.request.preview.kind,
      })),
      [
        { outcome: "allowed", toolName: "write_file", previewKind: "file" },
        { outcome: "allowed", toolName: "apply", previewKind: "apply" },
      ],
    );
    assert.equal(checkpointCalls, 1);

    // Records and approval attribution.
    assert.deepEqual(
      records.map((record) => record.type),
      [
        "plan_started",
        "node_ready",
        "node_started",
        "node_finished",
        "apply_started",
        "apply_prepared",
        "apply_finished",
        "node_ready",
        "node_started",
        "node_finished",
        "graph_finished",
      ],
    );
    const planStarted = records[0];
    assert.equal(planStarted?.type, "plan_started");
    assert.ok(planStarted && planStarted.type === "plan_started");
    assert.equal(planStarted.applyMode, "pending");
    assert.equal(planStarted.taskCallId, "call_plan");
    const baseline = planStarted.baseline;
    assert.ok(baseline);
    assert.equal(
      changeNode.worktree?.baselineFingerprint,
      baseline.fingerprint,
    );
    const applyStarted = records.find(
      (record) => record.type === "apply_started",
    );
    assert.ok(applyStarted && applyStarted.type === "apply_started");
    assert.equal(applyStarted.applySequence, 1);
    assert.equal(applyStarted.safetyCheckpointId, "cp_eval_apply");
    assert.equal(applyStarted.approval.required, true);
    assert.ok(applyStarted.approval.required);
    assert.equal(applyStarted.approval.outcome, "allowed");
    assert.equal(
      applyStarted.approval.attributedTo,
      `subagent implementer · call_plan · node change · plan ${graph.planId} · apply ${applyStarted.applyId} #1`,
    );
    assert.deepEqual(applyRequest.preview, {
      kind: "apply",
      planId: graph.planId,
      nodeId: "change",
      applyId: applyStarted.applyId,
      applySequence: 1,
      patchRef: `.mini-agent/delegation/${graph.planId}/node-change/attempt-1/apply-1/change.patch`,
      filesChanged: 1,
      insertions: 1,
      deletions: 0,
      warnings: [],
      baselineFingerprint: baseline.fingerprint,
    });
    assert.deepEqual(applyRequest.subagent, {
      type: "implementer",
      taskCallId: "call_plan",
      nodeId: "change",
      planId: graph.planId,
      applyId: applyStarted.applyId,
      applySequence: 1,
    });
    const applyPrepared = records.find(
      (record) => record.type === "apply_prepared",
    );
    assert.ok(applyPrepared && applyPrepared.type === "apply_prepared");
    assert.equal(applyPrepared.applySequence, 1);
    assert.equal(applyPrepared.preFingerprint, baseline.fingerprint);
    assert.equal(applyPrepared.filesChanged, 1);
    const applyFinished = records.find(
      (record) => record.type === "apply_finished",
    );
    assert.ok(applyFinished && applyFinished.type === "apply_finished");
    assert.equal(applyFinished.status, "applied");
    assert.equal(applyFinished.applySequence, 1);
    assert.equal(applyFinished.error, null);
    assert.equal(applyFinished.conflictRef, null);
    assert.equal(applyFinished.worktreePreserved, false);
    assert.equal(applyFinished.checkpointId, "cp_eval_apply");
    assert.equal(applyFinished.approval.required, true);
    assert.ok(applyFinished.approval.required);
    assert.equal(applyFinished.approval.outcome, "allowed");

    // The dependent started only after the apply settled.
    const verifyStarted = records.find(
      (record) => record.type === "node_started" && record.nodeId === "verify",
    );
    assert.ok(verifyStarted);
    assert.ok(applyFinished.graphSeq < verifyStarted.graphSeq);

    // The parent workspace landed the greeting; the worktree is gone; the
    // dependent observed the landed content through its read_file tool.
    assert.equal(
      await fileText(path.join(workspace, "src", "greeting.ts")),
      GREETING,
    );
    const canonicalWorkspace = await realpath(workspace);
    const worktreeRoot = path.join(
      canonicalWorkspace,
      ...worktreePath.split("/"),
    );
    await assert.rejects(
      readFile(path.join(worktreeRoot, "src", "greeting.ts"), "utf8"),
      { code: "ENOENT" },
    );
    assert.ok(verifyNode.transcriptPath);
    const verifyArchive = await readFile(
      path.join(workspace, ...verifyNode.transcriptPath.split("/")),
      "utf8",
    );
    assert.match(verifyArchive, /hello from apply/);

    // Apply evidence is archived with artifacts, private pre/post refs, and no
    // conflict pointer.
    const applyDir = path.join(
      workspace,
      ".mini-agent",
      "delegation",
      graph.planId,
      "node-change",
      "attempt-1",
      "apply-1",
    );
    const patchText = await readFile(
      path.join(applyDir, "change.patch"),
      "utf8",
    );
    assert.match(patchText, /src\/greeting\.ts/);
    assert.match(patchText, /hello from apply/);
    const applyLog = await readFile(path.join(applyDir, "apply.log"), "utf8");
    assert.match(applyLog, /apply --cached --3way/);
    assert.match(applyLog, /applied/);
    await assert.rejects(
      readFile(path.join(applyDir, "conflict.json"), "utf8"),
      { code: "ENOENT" },
    );
    const applyManifest = JSON.parse(
      await readFile(path.join(applyDir, "apply-manifest.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(applyManifest.status, "applied");
    assert.equal(applyManifest.applyId, applyStarted.applyId);
    assert.equal(applyManifest.filesChanged, 1);
    assert.equal(applyManifest.preTree, applyPrepared.preTree);
    assert.equal(applyManifest.postTree, applyPrepared.mergedTree);
    assert.equal(applyManifest.preFingerprint, applyPrepared.preFingerprint);
    assert.equal(applyManifest.postFingerprint, applyPrepared.postFingerprint);
    assert.equal(
      git(workspace, [
        "rev-parse",
        `refs/mini-agent/delegation/${graph.planId}/apply-1/pre`,
      ]),
      applyPrepared.preTree,
    );
    assert.equal(
      git(workspace, [
        "rev-parse",
        `refs/mini-agent/delegation/${graph.planId}/apply-1/post`,
      ]),
      applyPrepared.mergedTree,
    );
    const archived = await readFile(
      path.join(workspace, ...archivePath.split("/")),
      "utf8",
    );
    assert.match(archived, /subagent_start/);
    assert.match(archived, /subagent_result/);

    // Session records reconstruct the completed graph, applied outcome, and
    // archived evidence.
    const sessionRecords = await readSessionRecords(store.path);
    assert.equal(sessionRecords.malformedLines, 0);
    expectRecordTypes(sessionRecords.records, [
      "session_start",
      "plan_started",
      "node_ready",
      "node_started",
      "node_finished",
      "apply_started",
      "apply_prepared",
      "apply_finished",
      "node_ready",
      "node_started",
      "node_finished",
      "graph_finished",
    ]);
    const scan = scanDelegationRecords(await readFile(store.path, "utf8"));
    assert.deepEqual(scan.warnings, []);
    const reconstructed = reconstructGraph(scan.records, graph.planId, {
      warnings: scan.warnings,
    });
    assert.equal(reconstructed.status, "completed");
    assert.equal(reconstructed.resumable, false);
    assert.equal(reconstructed.nextGraphSeq, 12);
    const rebuiltChange = reconstructed.nodes?.[0];
    const rebuiltVerify = reconstructed.nodes?.[1];
    assert.ok(rebuiltChange && rebuiltVerify);
    assert.equal(rebuiltChange.status, "completed");
    assert.equal(rebuiltChange.apply?.status, "applied");
    assert.equal(rebuiltChange.apply?.error, null);
    assert.equal(rebuiltChange.apply?.conflictRef, null);
    assert.equal(rebuiltChange.transcriptPath, archivePath);
    assert.equal(rebuiltChange.worktree?.path, worktreePath);
    assert.equal(rebuiltChange.worktree?.status, "removed");
    const { durationMs: applyDurationMs, ...applyEvidence } =
      rebuiltChange.applyEvidence ?? {};
    assert.equal(typeof applyDurationMs, "number");
    assert.ok((applyDurationMs ?? -1) >= 0);
    assert.deepEqual(applyEvidence, {
      applyAttempt: 1,
      applyId: applyStarted.applyId,
      applySequence: 1,
      status: "applied",
      state: "terminal",
      error: null,
      conflictRef: null,
      worktreePreserved: false,
      preTree: applyPrepared.preTree,
      postTree: applyPrepared.mergedTree,
      preFingerprint: applyPrepared.preFingerprint,
      postFingerprint: applyPrepared.postFingerprint,
      patchHash: applyPrepared.patchHash,
      patchRef: applyStarted.patchRef,
      filesChanged: 1,
      safetyCheckpointId: "cp_eval_apply",
      checkpointId: "cp_eval_apply",
      approval: applyStarted.approval,
    });
    assert.equal(rebuiltVerify.status, "completed");
    assert.equal(rebuiltVerify.apply?.status, "not_applicable");
    const rebuilt = reconstructed.result;
    if (!("nodes" in rebuilt)) {
      throw new Error("Expected a reconstructed Graph result.");
    }
    assert.equal(rebuilt.counts.apply.applied, 1);
    assert.equal(rebuilt.counts.apply.not_applicable, 1);
    assert.equal(rebuilt.nodes[0]?.apply.status, "applied");
    assert.equal(rebuilt.nodes[1]?.apply.status, "not_applicable");
  },
};
