import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FakeProvider } from "@mini-agent/providers";
import { shellTool } from "@mini-agent/tools";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApprovalRequest, Approver } from "./approval.js";
import { ApprovalRuleStore } from "./approval-rules.js";
import type {
  RunCheckpoint,
  RunExecutionContext,
} from "./execution-context.js";
import { type AgentOptions, runAgent as runAgentCore } from "./loop.js";
import { createPermissionPolicy } from "./permissions.js";

type FlatAgentOptions = RunExecutionContext & Omit<AgentOptions, "execution">;

/** Lets each case keep one flat options literal. */
function runAgent(
  prompt: string,
  options: FlatAgentOptions,
): ReturnType<typeof runAgentCore> {
  const {
    tools,
    sessionId,
    initialMessages,
    system,
    signal,
    onEvent,
    onMessage,
    onUsage,
    onTodoUpdated,
    approvalAttribution,
    onApprovalResolved,
    onCheckpointCreated,
    onCompaction,
    ...execution
  } = options;
  return runAgentCore(prompt, {
    execution,
    tools,
    sessionId,
    initialMessages,
    system,
    signal,
    onEvent,
    onMessage,
    onUsage,
    onTodoUpdated,
    approvalAttribution,
    onApprovalResolved,
    onCheckpointCreated,
    onCompaction,
  });
}

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-shell-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

async function runShell(
  command: string,
  options: {
    approver?: Approver;
    rules?: ApprovalRuleStore;
    timeoutMs?: number;
    cwd?: string;
    signal?: AbortSignal;
    mode?: "ask" | "auto";
    checkpoint?: RunCheckpoint;
  } = {},
): Promise<{ content: string; isError: boolean }> {
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "call_1",
          name: "shell",
          arguments: {
            command,
            ...(options.timeoutMs !== undefined
              ? { timeoutMs: options.timeoutMs }
              : {}),
            ...(options.cwd ? { cwd: options.cwd } : {}),
          },
        },
      ],
    },
    { text: "done" },
  ]);

  const result = await runAgent("run", {
    provider,
    model: "test-model",
    tools: [shellTool],
    permissions: createPermissionPolicy(options.mode ?? "ask"),
    workspaceRoot: workspace,
    sessionId: "test-session",
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.checkpoint ? { checkpoint: options.checkpoint } : {}),
    approver: options.approver ?? {
      async request() {
        return { scope: "once" };
      },
    },
    ...(options.rules ? { approvalRules: options.rules } : {}),
  });

  const part = result.messages.find((message) => message.role === "tool")
    ?.parts[0] as { content: string; isError: boolean } | undefined;

  return { content: part?.content ?? "", isError: part?.isError ?? false };
}

describe("shell", () => {
  it("runs a command and writes full output logs", async () => {
    const result = await runShell("echo hello");

    expect(result.isError).toBe(false);
    expect(result.content).toContain("hello");

    const log = await readFile(
      path.join(
        workspace,
        ".mini-agent",
        "tool-output",
        "test-session",
        "call_1.out.log",
      ),
      "utf8",
    );
    expect(log).toContain("hello");
  });

  it("reports a non-zero exit as an error with the code", async () => {
    const result = await runShell("exit 3");

    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/exit code: 3/);
  });

  it("reports a missing bash executable with an actionable message", async () => {
    const previous = process.env.BASH;
    process.env.BASH = "mini-agent-missing-bash";

    try {
      const result = await runShell("echo hello");

      expect(result.isError).toBe(true);
      expect(result.content).toMatch(/bash was not found/i);
      expect(result.content).toContain("BASH");
    } finally {
      if (previous === undefined) {
        delete process.env.BASH;
      } else {
        process.env.BASH = previous;
      }
    }
  });

  it("blocks deny-listed commands without prompting or checkpointing", async () => {
    let requests = 0;
    let checkpoints = 0;

    const result = await runShell("sudo ls", {
      approver: {
        async request() {
          requests += 1;
          return { scope: "once" };
        },
      },
      checkpoint: {
        async createCheckpoint() {
          checkpoints += 1;
          return {
            checkpointId: "cp_test",
            complete: true,
            fileCount: 0,
            bytes: 0,
          };
        },
      },
    });

    expect(requests).toBe(0);
    expect(checkpoints).toBe(0);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/deny list/i);
  });

  it("blocks canonical root deletion and nested privilege escalation", async () => {
    for (const command of [
      "rm -rf --no-preserve-root /",
      "rm -rf -- /",
      "bash -c 'sudo ls'",
      "echo $(pkexec ls)",
    ]) {
      const result = await runShell(command, {
        approver: {
          async request() {
            throw new Error("should not prompt");
          },
        },
      });
      expect(result.isError).toBe(true);
      expect(result.content).toMatch(/deny list/i);
    }
  });

  it("filters sensitive environment variables and redacts their values", async () => {
    process.env.TEST_SECRET_TOKEN = "supersecret";
    try {
      const filtered = await runShell('printf "%s" "$TEST_SECRET_TOKEN"');
      expect(filtered.content).not.toContain("supersecret");

      const echoed = await runShell("echo supersecret");
      expect(echoed.content).toContain("[REDACTED]");
      expect(echoed.content).not.toContain("supersecret");

      const log = await readFile(
        path.join(
          workspace,
          ".mini-agent",
          "tool-output",
          "test-session",
          "call_1.out.log",
        ),
        "utf8",
      );
      expect(log).toContain("[REDACTED]");
      expect(log).not.toContain("supersecret");
    } finally {
      delete process.env.TEST_SECRET_TOKEN;
    }
  });

  it("redacts short secret values", async () => {
    process.env.TEST_TOKEN = "abc";
    try {
      const result = await runShell("echo abc");
      expect(result.content).not.toContain("abc");
      expect(result.content).toContain("[REDACTED]");
    } finally {
      delete process.env.TEST_TOKEN;
    }
  });

  it("logs output before a cancellation", async () => {
    const controller = new AbortController();
    const run = runShell("printf before; sleep 5", {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 200);
    await run;

    const log = await readFile(
      path.join(
        workspace,
        ".mini-agent",
        "tool-output",
        "test-session",
        "call_1.out.log",
      ),
      "utf8",
    );
    expect(log).toContain("before");
  });

  it("times out and kills the command", async () => {
    const started = Date.now();
    const result = await runShell("sleep 5", { timeoutMs: 100 });

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/timed out/i);
  });

  it("rejects a cwd outside the workspace without prompting", async () => {
    let requests = 0;
    const result = await runShell("pwd", {
      cwd: "../",
      approver: {
        async request() {
          requests += 1;
          return { scope: "once" };
        },
      },
    });

    expect(requests).toBe(0);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/escapes the workspace/i);
  });

  it("executes exactly the command, cwd, and timeout that were approved", async () => {
    await mkdir(path.join(workspace, "sub"));
    const requests: ApprovalRequest[] = [];

    const result = await runShell("pwd > where.txt", {
      cwd: "sub",
      timeoutMs: 30_000,
      approver: {
        async request(request) {
          requests.push(request);
          return { scope: "once" };
        },
      },
    });

    expect(result.isError).toBe(false);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.preview).toMatchObject({
      kind: "command",
      command: "pwd > where.txt",
      cwd: "sub",
      timeoutMs: 30_000,
    });
    await expect(
      readFile(path.join(workspace, "sub", "where.txt"), "utf8"),
    ).resolves.toContain("sub");
  });

  it("runs the prepared command in auto mode after a checkpoint", async () => {
    let checkpoints = 0;

    const result = await runShell("echo auto prepared", {
      mode: "auto",
      checkpoint: {
        async createCheckpoint() {
          checkpoints += 1;
          return {
            checkpointId: "cp_test",
            complete: true,
            fileCount: 0,
            bytes: 0,
          };
        },
      },
    });

    expect(result.isError).toBe(false);
    expect(result.content).toContain("auto prepared");
    expect(checkpoints).toBe(1);
  });

  it("suppresses the prompt for an exact command rule", async () => {
    const rules = await ApprovalRuleStore.load(
      path.join(workspace, ".mini-agent", "permissions.json"),
    );
    await rules.addWorkspaceRule({
      match: "command",
      value: "echo ruled",
    });
    let requests = 0;

    const result = await runShell("echo ruled", {
      rules,
      approver: {
        async request() {
          requests += 1;
          return { scope: "deny" };
        },
      },
    });

    expect(requests).toBe(0);
    expect(result.isError).toBe(false);
    expect(result.content).toContain("ruled");
  });
});
