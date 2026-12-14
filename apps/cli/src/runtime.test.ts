import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentEvent,
  ApprovalRuleStore,
  CheckpointManager,
  createPermissionPolicy,
  type MiniAgentConfig,
  type ModelProfile,
} from "@mini-agent/core";
import { FakeProvider } from "@mini-agent/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Runtime, runWithRuntime } from "./runtime.js";

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-runtime-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

describe("runWithRuntime", () => {
  it("runs the shared agent wiring against a runtime", async () => {
    const config: MiniAgentConfig = {
      models: {},
      roles: {},
      maxSteps: 5,
      permissions: "ask",
    };
    const profile: ModelProfile = {
      provider: "openai-compatible",
      baseURL: "https://example.com/v1",
      model: "test-model",
      apiKeyEnv: "TEST_KEY",
    };
    const events: AgentEvent[] = [];

    const runtime: Runtime = {
      cwd: workspace,
      config,
      profileName: "main",
      profile,
      provider: new FakeProvider([
        {
          toolCalls: [
            {
              id: "call_1",
              name: "write_file",
              arguments: { path: "wired.txt", content: "ok" },
            },
          ],
        },
        { text: "done" },
      ]),
      permissions: createPermissionPolicy("ask"),
      system: "test",
      approvalRules: await ApprovalRuleStore.load(
        path.join(workspace, ".mini-agent", "permissions.json"),
      ),
      checkpoints: new CheckpointManager({ workspaceRoot: workspace }),
      warnings: [],
    };

    const result = await runWithRuntime(runtime, "write", {
      signal: new AbortController().signal,
      approver: {
        async request() {
          return { scope: "once" };
        },
      },
      onEvent: (event) => events.push(event),
    });

    expect(result.reason).toBe("completed");
    await expect(
      readFile(path.join(workspace, "wired.txt"), "utf8"),
    ).resolves.toBe("ok");
    expect(
      events.some(
        (event) => event.type === "text_delta" && event.text === "done",
      ),
    ).toBe(true);
  });
});
