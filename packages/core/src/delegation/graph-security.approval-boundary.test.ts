import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FakeProvider } from "@mini-agent/providers";
import { runDelegation } from "@mini-agent/tools";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  ApprovalRequest,
  ApprovalResolution,
  Approver,
} from "../approval.js";
import { ApprovalRuleStore } from "../approval-rules.js";
import type { RunExecutionContext } from "../execution-context.js";
import { createPermissionPolicy } from "../permissions.js";
import type {
  ApplyExecuteInput,
  ApplyExecutionResult,
  ApplyPreparedInfo,
  ApplyPrepareInput,
  ApplyPreStartRecordInput,
  ApplyService,
} from "./apply-service.js";
import { runGraph } from "./graph-engine.js";
import { createAcceptedPlan } from "./graph-state.js";
import type {
  DelegationExecutionFacts,
  NodeExecutor,
  NodeIsolation,
} from "./node-executor.js";
import type { GraphRecord } from "./records.js";
import { DelegationRuntime } from "./runtime.js";
import { openGate } from "./test-support.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const TREE = "b".repeat(40);
const POST_TREE = "c".repeat(40);
const FINGERPRINT = `bl1-${"a".repeat(64)}`;
const POST_FINGERPRINT = `bl1-${"d".repeat(64)}`;
const PATCH_HASH = `sha256-${"e".repeat(64)}`;
const USAGE = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-approval-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

async function exists(target: string): Promise<boolean> {
  try {
    await readFile(target);
    return true;
  } catch {
    return false;
  }
}

function normalize(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

describe("graph-security.approval-boundary", () => {
  it("requires explicit worktree approval despite matching parent rules and attributes plan/node", async () => {
    const executionRoot = path.join(workspace, "worktree");
    await mkdir(path.join(workspace, "src"), { recursive: true });
    await mkdir(path.join(executionRoot, "src"), { recursive: true });
    await writeFile(
      path.join(executionRoot, "src", "a.ts"),
      "export const a = 1;\n",
      "utf8",
    );
    const rulesPath = path.join(workspace, ".mini-agent", "permissions.json");
    const rules = await ApprovalRuleStore.load(rulesPath);
    rules.addSessionRule({ match: "path", value: "src/b.ts" });
    rules.addSessionRule({ match: "tool", value: "write_file" });
    await rules.addWorkspaceRule({ match: "path", value: "src/b.ts" });
    await rules.addWorkspaceRule({ match: "tool", value: "write_file" });
    const rulesBefore = await readFile(rulesPath, "utf8");
    const requests: ApprovalRequest[] = [];
    const resolutions: ApprovalResolution[] = [];
    const approver: Approver = {
      async request(request) {
        requests.push(request);
        return { scope: "workspace" };
      },
    };
    const child = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_write",
            name: "write_file",
            arguments: { path: "src/b.ts", content: "export const b = 2;\n" },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call_submit",
            name: "submit_result",
            arguments: { summary: "Wrote src/b.ts.", findings: ["src/b.ts"] },
          },
        ],
      },
    ]);
    const execution: RunExecutionContext = {
      provider: child,
      model: "test-model",
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      approvalRules: rules,
      approver,
    };
    const envelope = await runDelegation(
      {
        type: "implementer",
        prompt: "Write src/b.ts.",
        sessionId: "session_1",
        toolCallId: "call_plan",
        graphNode: { planId: PLAN_ID, nodeId: "change", attempt: 1 },
        executionRoot,
      },
      {
        execution,
        signal: new AbortController().signal,
        runtime: new DelegationRuntime(),
        emit: () => undefined,
        onApprovalResolved: (resolution) => resolutions.push(resolution),
      },
    );

    expect(envelope.status).toBe("completed");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      toolName: "write_file",
      preview: { kind: "file", path: "src/b.ts" },
      subagent: {
        type: "implementer",
        taskCallId: "call_plan",
        nodeId: "change",
        planId: PLAN_ID,
      },
    });
    expect(rules.matches(requests[0] as ApprovalRequest)).toBe(true);
    expect(resolutions).toHaveLength(1);
    expect(resolutions[0]).toMatchObject({ outcome: "allowed", scope: "once" });
    await expect(readFile(rulesPath, "utf8")).resolves.toBe(rulesBefore);
    await expect(
      readFile(path.join(executionRoot, "src", "b.ts"), "utf8").then(normalize),
    ).resolves.toBe("export const b = 2;\n");
    expect(await exists(path.join(workspace, "src", "b.ts"))).toBe(false);
    expect(
      await exists(path.join(executionRoot, ".mini-agent", "permissions.json")),
    ).toBe(false);
  });

  it("requests apply approval with full attribution and downgrades scope", async () => {
    const requests: ApprovalRequest[] = [];
    const resolutions: ApprovalResolution[] = [];
    const approver: Approver = {
      async request(request) {
        requests.push(request);
        return { scope: "workspace" };
      },
    };
    const result = await runEngineApply({ approver, resolutions, records: [] });

    expect(result.status).toBe("completed");
    expect(requests).toHaveLength(1);
    const request = requests[0];
    expect(request).toMatchObject({
      toolName: "apply",
      preview: {
        kind: "apply",
        planId: PLAN_ID,
        nodeId: "change",
        applySequence: 1,
        patchRef: `.mini-agent/delegation/${PLAN_ID}/node-change/attempt-1/apply-1/change.patch`,
        filesChanged: 1,
        insertions: 1,
        deletions: 0,
        warnings: [],
        baselineFingerprint: FINGERPRINT,
      },
      subagent: {
        type: "implementer",
        taskCallId: "call_plan",
        nodeId: "change",
        planId: PLAN_ID,
        applySequence: 1,
        applyId: expect.stringMatching(/^apply_[0-9A-HJKMNP-TV-Z]{26}$/),
      },
    });
    const applyId =
      request?.preview.kind === "apply" ? request.preview.applyId : undefined;
    expect(request?.callId).toBe(applyId);
    expect(resolutions).toEqual([
      { request, outcome: "allowed", scope: "once" },
    ]);
  });

  it("denies apply approval, preserves the worktree, and blocks dependents", async () => {
    const requests: ApprovalRequest[] = [];
    const resolutions: ApprovalResolution[] = [];
    const records: GraphRecord[] = [];
    const approver: Approver = {
      async request(request) {
        requests.push(request);
        return { scope: "deny" };
      },
    };
    const result = await runEngineApply({ approver, resolutions, records });

    expect(result.status).toBe("partial");
    expect(result.nodes[0]).toMatchObject({
      id: "change",
      status: "completed",
      apply: {
        status: "skipped",
        reason: "approval_denied",
        error: { code: "apply_approval_denied" },
      },
      worktree: { status: "preserved" },
    });
    expect(result.nodes[1]).toMatchObject({
      id: "review",
      status: "blocked",
      blockedBy: ["change"],
    });
    expect(requests).toHaveLength(1);
    expect(resolutions).toHaveLength(1);
    expect(resolutions[0]).toMatchObject({ outcome: "denied" });
    expect(
      records.find(
        (record) =>
          record.type === "apply_finished" && record.nodeId === "change",
      ),
    ).toMatchObject({
      status: "skipped",
      reason: "approval_denied",
      approval: { required: true, outcome: "denied" },
      worktreePreserved: true,
    });
  });
});

function worktreePath(input: Parameters<NodeIsolation["prepare"]>[0]): string {
  return `.mini-agent/worktrees/${input.planId}/node-${input.nodeId}/attempt-${input.attempt}`;
}

function readyInfo(input: ApplyPrepareInput): ApplyPreparedInfo {
  return {
    patchRef: `.mini-agent/delegation/${input.identity.planId}/node-${input.identity.nodeId}/attempt-${input.identity.attempt}/apply-${input.identity.applyAttempt}/change.patch`,
    patchHash: PATCH_HASH,
    filesChanged: 1,
    insertions: 1,
    deletions: 0,
    warnings: [],
    baselineFingerprint: input.worktree.baselineFingerprint,
  };
}

async function runEngineApply(options: {
  approver: Approver;
  resolutions: ApprovalResolution[];
  records: GraphRecord[];
}) {
  const plan = createAcceptedPlan({
    planId: PLAN_ID,
    nodes: [
      {
        id: "change",
        type: "implementer",
        prompt: "Change it.",
        dependsOn: [],
      },
      {
        id: "review",
        type: "reviewer",
        prompt: "Review it.",
        dependsOn: ["change"],
      },
    ],
  });
  const executor: NodeExecutor = {
    async execute(input): Promise<DelegationExecutionFacts> {
      return {
        envelope: {
          status: "completed",
          summary: `${input.nodeId} done`,
          findings: [],
        },
        usage: USAGE,
      };
    },
  };
  const isolation: NodeIsolation = {
    async prepare(input) {
      if (input.type !== "implementer") {
        return undefined;
      }
      return {
        worktree: {
          path: worktreePath(input),
          nodeBaselineTree: TREE,
          baselineFingerprint: FINGERPRINT,
        },
        executionRoot: `/wt/${input.nodeId}`,
      };
    },
    async finalize(input) {
      return {
        worktreePreserved: true,
        transcriptPath: `.mini-agent/delegation/${input.input.planId}/node-${input.input.nodeId}/attempt-${input.input.attempt}/transcript.jsonl`,
      };
    },
    async cleanupApplied() {
      return { worktreePreserved: false };
    },
  };
  const prepared = new Map<string, ApplyPreparedInfo>();
  const apply: ApplyService = {
    async prepare(input) {
      const info = readyInfo(input);
      prepared.set(input.identity.applyId, info);
      return { kind: "ready", info };
    },
    async execute(input: ApplyExecuteInput): Promise<ApplyExecutionResult> {
      const info = prepared.get(input.identity.applyId);
      if (info === undefined) {
        throw new Error("missing prepared apply");
      }
      await input.onPrepared({
        preTree: TREE,
        preFingerprint: FINGERPRINT,
        postTree: POST_TREE,
        postFingerprint: POST_FINGERPRINT,
        patchHash: info.patchHash,
        filesChanged: info.filesChanged,
        patchRef: info.patchRef,
        manifestRef: "manifest",
        logRef: "log",
      });
      return {
        status: "applied",
        preTree: TREE,
        preFingerprint: FINGERPRINT,
        postTree: POST_TREE,
        postFingerprint: POST_FINGERPRINT,
        filesChanged: 1,
        patchRef: info.patchRef,
        manifestRef: "manifest",
        logRef: "log",
        warnings: [],
      };
    },
    async recordPreStart(_input: ApplyPreStartRecordInput) {
      return { conflictRef: null };
    },
  };
  return runGraph({
    plan,
    executor,
    signal: new AbortController().signal,
    permissionMode: "ask",
    isolationMode: "worktree",
    applyMode: "pending",
    workspaceRoot: "/workspace",
    taskCallId: "call_plan",
    gate: openGate(),
    isolation,
    apply,
    recordSink: async (record) => {
      options.records.push(record);
    },
    applyRuntime: {
      approver: options.approver,
      onApprovalResolved: (resolution) => options.resolutions.push(resolution),
      taskCallId: "call_plan",
    },
  });
}
