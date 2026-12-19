import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FakeProvider } from "@mini-agent/providers";
import { runDelegation, shellTool } from "@mini-agent/tools";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApprovalRequest } from "../approval.js";
import type { RunExecutionContext } from "../execution-context.js";
import { runAgent } from "../loop.js";
import { createPermissionPolicy } from "../permissions.js";
import {
  archiveGraphNodeTranscript,
  graphNodeTranscriptArchivePath,
} from "../subagent.js";
import { captureBaseline } from "./baseline.js";
import { initGitRepoAt } from "./git-test-support.js";
import { generateWorktreeChangePatch, PatchError } from "./patch.js";
import { DelegationRuntime } from "./runtime.js";
import { createWorktree } from "./worktree.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";
const SECRET = "super-secret-value-123";
const BEARER = "live-bearer-token-xyz";

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-secret-"));
});

afterEach(async () => {
  delete process.env.GRAPH_TEST_SECRET_TOKEN;
  await rm(workspace, { recursive: true, force: true });
});

describe("graph-security.secret-redaction", () => {
  it("filters and redacts secret values in shell output and output logs", async () => {
    process.env.GRAPH_TEST_SECRET_TOKEN = SECRET;
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_shell",
            name: "shell",
            arguments: {
              command: `printf '%s\\n' "$GRAPH_TEST_SECRET_TOKEN"; echo ${SECRET}; echo 'Authorization: Bearer ${BEARER}' >&2`,
            },
          },
        ],
      },
      { text: "done" },
    ]);
    const result = await runAgent("run", {
      execution: {
        provider,
        model: "test-model",
        permissions: createPermissionPolicy("ask"),
        workspaceRoot: workspace,
        approver: {
          async request(_request: ApprovalRequest) {
            return { scope: "once" };
          },
        },
      },
      tools: [shellTool],
      sessionId: "security-session",
    });
    const part = result.messages.find((message) => message.role === "tool")
      ?.parts[0] as { content: string; isError: boolean } | undefined;
    expect(part?.isError).toBe(false);
    expect(part?.content).toContain("[REDACTED]");
    expect(part?.content).not.toContain(SECRET);
    expect(part?.content).not.toContain(BEARER);

    const log = await readFile(
      path.join(
        workspace,
        ".mini-agent",
        "tool-output",
        "security-session",
        "call_shell.out.log",
      ),
      "utf8",
    );
    expect(log).not.toContain(SECRET);
    expect(log).not.toContain(BEARER);
    const errLog = await readFile(
      path.join(
        workspace,
        ".mini-agent",
        "tool-output",
        "security-session",
        "call_shell.err.log",
      ),
      "utf8",
    );
    expect(errLog).not.toContain(BEARER);
    expect(errLog).toContain("Bearer [REDACTED]");
  });

  it("stores only redacted tool output in child transcripts", async () => {
    process.env.GRAPH_TEST_SECRET_TOKEN = SECRET;
    await writeFile(
      path.join(workspace, "secret.txt"),
      `${SECRET}\nAuthorization: Bearer ${BEARER}\n`,
      "utf8",
    );
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "call_shell",
            name: "shell",
            arguments: { command: "cat secret.txt" },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "call_submit",
            name: "submit_result",
            arguments: { summary: "Ran shell.", findings: ["redacted"] },
          },
        ],
      },
    ]);
    const execution: RunExecutionContext = {
      provider,
      model: "test-model",
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      approver: {
        async request() {
          return { scope: "once" };
        },
      },
    };
    const context = {
      execution,
      signal: new AbortController().signal,
      runtime: new DelegationRuntime(),
      emit: () => undefined,
    };
    const envelope = await runDelegation(
      {
        type: "implementer",
        prompt: "Run the command.",
        sessionId: "session_1",
        toolCallId: "call_task",
      },
      context,
    );
    expect(envelope.status).toBe("completed");
    const transcriptPath = envelope.transcriptPath;
    expect(transcriptPath).toBe(
      ".mini-agent/subagents/session_1/call_task.jsonl",
    );
    const transcript = await readFile(
      path.join(workspace, ...(transcriptPath ?? "").split("/")),
      "utf8",
    );
    expect(transcript).not.toContain(SECRET);
    expect(transcript).not.toContain(BEARER);
    expect(transcript).toContain("[REDACTED]");
  });

  it("keeps secret-like files out of baselines and never leaks their content in errors", async () => {
    await initGitRepoAt(workspace, [
      { path: "README.md", content: "root\n" },
      { path: ".env", content: "TRACKED_SECRET=old-value\n" },
    ]);
    await writeFile(
      path.join(workspace, ".env"),
      "TRACKED_SECRET=new-secret-value-456\n",
      "utf8",
    );
    const trackedChange = await captureBaseline({
      workspaceRoot: workspace,
    }).catch((error: unknown) => error);
    expect(trackedChange).toMatchObject({
      name: "BaselineError",
      reason: "baseline_incomplete",
    });
    expect(JSON.stringify(trackedChange)).not.toContain("new-secret-value-456");

    await writeFile(
      path.join(workspace, ".env"),
      "TRACKED_SECRET=old-value\n",
      "utf8",
    );
    await writeFile(
      path.join(workspace, ".env.local"),
      "UNTRACKED_SECRET=untracked-secret-value-789\n",
      "utf8",
    );
    const baseline = await captureBaseline({ workspaceRoot: workspace });
    expect(
      baseline.manifest.excluded.find((entry) => entry.path === ".env.local"),
    ).toMatchObject({ reason: "secret-like" });
    const worktree = await createWorktree({
      workspaceRoot: workspace,
      planId: PLAN_ID,
      nodeId: "impl",
      attempt: 1,
      baseline: { tree: baseline.tree, fingerprint: baseline.fingerprint },
    });
    await writeFile(
      path.join(worktree.path, ".env.local"),
      "UNTRACKED_SECRET=patch-secret-value-999\n",
      "utf8",
    );
    const error = await generateWorktreeChangePatch({ worktree }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(PatchError);
    expect(error).toMatchObject({ reason: "unsupported_excluded_path" });
    expect((error as Error).message).not.toContain("patch-secret-value-999");
    expect(JSON.stringify(error)).not.toContain("patch-secret-value-999");
    await expect(
      readFile(path.join(worktree.path, ".env.local"), "utf8"),
    ).resolves.toBe("UNTRACKED_SECRET=patch-secret-value-999\n");
  }, 30_000);

  // POSIX boundary: Unix file modes are unavailable on Windows.
  it.skipIf(process.platform === "win32")(
    "writes archived transcripts with private POSIX modes",
    async () => {
      const source = path.join(workspace, "live.jsonl");
      await writeFile(source, '{"type":"subagent_start"}\n', "utf8");
      const archived = await archiveGraphNodeTranscript({
        sourcePath: source,
        workspaceRoot: workspace,
        planId: PLAN_ID,
        nodeId: "scan",
        attempt: 1,
      });
      expect(archived).toBe(graphNodeTranscriptArchivePath(PLAN_ID, "scan", 1));
      const target = path.join(workspace, ...archived.split("/"));
      const fileInfo = await stat(target);
      const directoryInfo = await stat(path.dirname(target));
      expect(fileInfo.mode & 0o777).toBe(0o600);
      expect(directoryInfo.mode & 0o777).toBe(0o700);
    },
  );
});
