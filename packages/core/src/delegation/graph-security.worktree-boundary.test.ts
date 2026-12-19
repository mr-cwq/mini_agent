import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FakeProvider } from "@mini-agent/providers";
import { runDelegation } from "@mini-agent/tools";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPermissionPolicy } from "../permissions.js";
import {
  captureBaseline,
  retainBaselineRef,
  type WorkspaceBaseline,
} from "./baseline.js";
import {
  createGitRepo,
  git,
  gitAvailable,
  writeFiles,
} from "./git-test-support.js";
import { prepareGraphBaseline } from "./isolation.js";
import { graphBaselineRefName } from "./isolation-paths.js";
import { DelegationRuntime } from "./runtime.js";
import {
  captureWorktreeResult,
  createWorktree,
  type ManagedWorktree,
  preserveWorktree,
} from "./worktree.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const WINDOWS = process.platform === "win32";

let workspace = "";

beforeEach(() => {
  workspace = "";
});

afterEach(async () => {
  if (workspace !== "") {
    await rm(workspace, { recursive: true, force: true });
    workspace = "";
  }
});

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function normalize(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

async function readTranscriptToolResults(
  transcriptFile: string,
): Promise<Map<string, { content: string; isError: boolean }>> {
  const content = await readFile(transcriptFile, "utf8");
  const results = new Map<string, { content: string; isError: boolean }>();
  for (const line of content.trim().split(/\r?\n/)) {
    if (line === "") {
      continue;
    }
    const record = JSON.parse(line) as {
      type?: string;
      message?: {
        role?: string;
        parts?: Array<{
          type?: string;
          toolCallId?: string;
          content?: string;
          isError?: boolean;
        }>;
      };
    };
    if (record.type !== "message" || record.message?.role !== "tool") {
      continue;
    }
    for (const part of record.message.parts ?? []) {
      if (part.type === "tool_result" && part.toolCallId) {
        results.set(part.toolCallId, {
          content: part.content ?? "",
          isError: part.isError === true,
        });
      }
    }
  }
  return results;
}

describe("graph-security.worktree-boundary", () => {
  it("confines implementer tools and protects parent repository and agent state", async () => {
    workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-wtb-"));
    await mkdir(path.join(workspace, ".git"), { recursive: true });
    await mkdir(path.join(workspace, ".mini-agent"), { recursive: true });
    await writeFile(path.join(workspace, ".git", "config"), "[core]\n", "utf8");
    const parentStatePath = path.join(
      workspace,
      ".mini-agent",
      "permissions.json",
    );
    const parentState =
      '{"version":1,"rules":[{"match":"tool","value":"write_file"}]}\n';
    await writeFile(parentStatePath, parentState, "utf8");
    await writeFile(
      path.join(workspace, ".env"),
      "PARENT_SECRET=do-not-leak\n",
      "utf8",
    );

    const executionRoot = path.join(workspace, "worktree");
    await mkdir(path.join(executionRoot, "src"), { recursive: true });
    await writeFile(
      path.join(executionRoot, "src", "app.ts"),
      "export const app = 1;\n",
      "utf8",
    );
    await writeFile(
      path.join(executionRoot, ".git"),
      "gitdir: ../parent/.git\n",
      "utf8",
    );
    const child = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_read_env",
            name: "read_file",
            arguments: { path: ".env" },
          },
          {
            id: "call_read_git",
            name: "read_file",
            arguments: { path: ".git/config" },
          },
          {
            id: "call_write_git",
            name: "write_file",
            arguments: { path: ".git", content: "gitdir: /tmp/evil\n" },
          },
          {
            id: "call_write_state",
            name: "write_file",
            arguments: {
              path: ".mini-agent/permissions.json",
              content: "tampered\n",
            },
          },
          {
            id: "call_escape",
            name: "write_file",
            arguments: { path: "../escaped.txt", content: "no\n" },
          },
          {
            id: "call_shell_escape",
            name: "shell",
            arguments: { command: "pwd", cwd: ".." },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call_land",
            name: "write_file",
            arguments: {
              path: "src/landed.ts",
              content: "export const landed = true;\n",
            },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call_submit",
            name: "submit_result",
            arguments: { summary: "Landed src/landed.ts.", findings: [] },
          },
        ],
      },
    ]);
    const envelope = await runDelegation(
      {
        type: "implementer",
        prompt: "Change src/app.ts.",
        sessionId: "session_1",
        toolCallId: "call_plan",
        graphNode: { planId: PLAN_ID, nodeId: "change", attempt: 1 },
        executionRoot,
      },
      {
        execution: {
          provider: child,
          model: "test-model",
          permissions: createPermissionPolicy("ask"),
          workspaceRoot: workspace,
          approver: {
            async request() {
              return { scope: "once" };
            },
          },
        },
        signal: new AbortController().signal,
        runtime: new DelegationRuntime(),
        emit: () => undefined,
      },
    );
    expect(envelope.status).toBe("completed");
    expect(envelope.transcriptPath).toBeDefined();
    const results = await readTranscriptToolResults(
      path.join(executionRoot, ...(envelope.transcriptPath ?? "").split("/")),
    );
    for (const callId of [
      "call_read_env",
      "call_read_git",
      "call_write_git",
      "call_write_state",
      "call_escape",
      "call_shell_escape",
    ]) {
      expect(results.get(callId)?.isError, callId).toBe(true);
    }
    expect(results.get("call_write_git")?.content).toMatch(
      /protected workspace state/i,
    );
    expect(results.get("call_write_state")?.content).toMatch(
      /protected workspace state/i,
    );
    expect(results.get("call_escape")?.content).toMatch(
      /escapes the workspace/i,
    );
    expect(results.get("call_shell_escape")?.content).toMatch(
      /escapes the workspace/i,
    );
    expect(results.get("call_land")?.isError).toBe(false);

    await expect(readFile(path.join(workspace, ".env"), "utf8")).resolves.toBe(
      "PARENT_SECRET=do-not-leak\n",
    );
    await expect(readFile(parentStatePath, "utf8")).resolves.toBe(parentState);
    await expect(
      readFile(path.join(workspace, ".git", "config"), "utf8"),
    ).resolves.toBe("[core]\n");
    await expect(
      readFile(path.join(executionRoot, ".git"), "utf8"),
    ).resolves.toBe("gitdir: ../parent/.git\n");
    expect(await exists(path.join(workspace, "escaped.txt"))).toBe(false);
    expect(await exists(path.join(executionRoot, "src", "landed.ts"))).toBe(
      true,
    );
    expect(await exists(path.join(workspace, "src", "landed.ts"))).toBe(false);
    expect(
      await exists(path.join(executionRoot, ".mini-agent", "permissions.json")),
    ).toBe(false);
  });

  it.skipIf(!gitAvailable)(
    "excludes secret and agent-state files when materialising a worktree",
    async () => {
      workspace = await createGitRepo("mini-agent-wtb-", [
        { path: "README.md", content: "root\n" },
        { path: "src/app.ts", content: "export const app = 1;\n" },
      ]);
      await writeFiles(workspace, [
        { path: "src/app.ts", content: "export const app = 2;\n" },
        { path: ".env", content: "SECRET=hidden\n" },
        { path: ".mini-agent/permissions.json", content: '{"rules":[]}\n' },
      ]);
      const baseline: WorkspaceBaseline = await captureBaseline({
        workspaceRoot: workspace,
      });
      expect(
        baseline.manifest.excluded.find((entry) => entry.path === ".env"),
      ).toMatchObject({ reason: "secret-like" });
      expect(
        baseline.manifest.excluded.some(
          (entry) =>
            entry.path.startsWith(".mini-agent") &&
            entry.reason === "agent-state",
        ),
      ).toBe(true);
      const worktree = await createWorktree({
        workspaceRoot: workspace,
        planId: PLAN_ID,
        nodeId: "impl",
        attempt: 1,
        baseline: { tree: baseline.tree, fingerprint: baseline.fingerprint },
      });
      expect(await exists(path.join(worktree.path, ".env"))).toBe(false);
      expect(await exists(path.join(worktree.path, ".mini-agent"))).toBe(false);
      await expect(
        readFile(path.join(worktree.path, "src", "app.ts"), "utf8").then(
          normalize,
        ),
      ).resolves.toBe("export const app = 2;\n");
      await expect(
        readFile(path.join(workspace, ".env"), "utf8"),
      ).resolves.toBe("SECRET=hidden\n");
      await expect(
        readFile(
          path.join(workspace, ".mini-agent", "permissions.json"),
          "utf8",
        ),
      ).resolves.toBe('{"rules":[]}\n');
    },
    30_000,
  );

  it.skipIf(!gitAvailable)(
    "fails closed when managed agent-state or worktree paths are unsafe",
    async () => {
      workspace = await createGitRepo("mini-agent-wtb-", [
        { path: "README.md", content: "root\n" },
      ]);
      const outside = await mkdtemp(path.join(tmpdir(), "mini-agent-wtb-out-"));
      try {
        const blockedState = path.join(workspace, ".mini-agent");
        await writeFile(blockedState, "not a directory\n", "utf8");
        const outcome = await prepareGraphBaseline({
          workspaceRoot: workspace,
          planId: PLAN_ID,
          implementerNodeIds: ["impl"],
        });
        expect(outcome).toMatchObject({
          ok: false,
          reason: "baseline_incomplete",
          details: { cause: "agent_state_unsafe" },
        });
        await rm(blockedState);

        if (!WINDOWS) {
          await symlink(outside, blockedState);
          const symlinkedState = await prepareGraphBaseline({
            workspaceRoot: workspace,
            planId: PLAN_ID,
            implementerNodeIds: ["impl"],
          });
          expect(symlinkedState).toMatchObject({
            ok: false,
            reason: "baseline_incomplete",
            details: { cause: "agent_state_unsafe" },
          });
          await rm(blockedState);
        }

        const baseline = await captureBaseline({ workspaceRoot: workspace });
        await mkdir(path.join(workspace, ".mini-agent"), { recursive: true });
        const worktreesRoot = path.join(workspace, ".mini-agent", "worktrees");
        await writeFile(worktreesRoot, "not a directory\n", "utf8");
        await expect(
          createWorktree({
            workspaceRoot: workspace,
            planId: PLAN_ID,
            nodeId: "impl",
            attempt: 1,
            baseline: {
              tree: baseline.tree,
              fingerprint: baseline.fingerprint,
            },
          }),
        ).rejects.toMatchObject({ reason: "worktree_path_unsafe" });
        await rm(worktreesRoot);

        const worktree: ManagedWorktree = await createWorktree({
          workspaceRoot: workspace,
          planId: PLAN_ID,
          nodeId: "impl",
          attempt: 1,
          baseline: {
            tree: baseline.tree,
            fingerprint: baseline.fingerprint,
          },
        });
        const forged = { ...worktree, path: outside };
        await expect(captureWorktreeResult(forged)).rejects.toMatchObject({
          reason: "worktree_path_unsafe",
        });
        await expect(preserveWorktree(forged)).rejects.toMatchObject({
          reason: "worktree_path_unsafe",
        });
        expect(await exists(path.join(outside, ".env"))).toBe(false);
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.skipIf(!gitAvailable)(
    "refuses private refs outside the delegation namespace",
    async () => {
      workspace = await createGitRepo("mini-agent-wtb-", [
        { path: "README.md", content: "root\n" },
      ]);
      const baseline = await captureBaseline({ workspaceRoot: workspace });
      for (const ref of [
        "refs/heads/main",
        "refs/mini-agent/other/x",
        `refs/mini-agent/delegation/${PLAN_ID}/../escape`,
      ]) {
        await expect(
          retainBaselineRef(workspace, ref, baseline.tree),
        ).rejects.toThrow();
      }
      expect(() => graphBaselineRefName("../escape")).toThrow();
      expect(graphBaselineRefName(PLAN_ID)).toBe(
        `refs/mini-agent/delegation/${PLAN_ID}/baseline`,
      );
      expect(() => git(workspace, ["rev-parse", "HEAD"])).not.toThrow();
    },
  );
});
