import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { SessionStore } from "@mini-agent/core";
import { loadRuntime } from "../cli-runtime.ts";
import type { EvalScenario } from "../scenario.ts";

/**
 * Drives resume through the headless CLI runtime. A session recorded for a
 * different workspace and model is refused, then accepted with `force`, and
 * the runtime records why the resume was forced.
 */
export const resumeMismatchScenario: EvalScenario = {
  name: "resume-mismatch",
  fixture: "session-project",
  async run({ workspace }) {
    const previousKey = process.env.EVAL_KEY;
    process.env.EVAL_KEY = "test-key";

    try {
      await writeConfig(workspace);
      const sessions = path.join(workspace, ".mini-agent", "sessions");
      const store = await SessionStore.create(sessions, {
        model: "session-model",
        profile: "main",
        permissionMode: "ask",
        workspaceRoot: path.join(workspace, "other-workspace"),
        cwd: path.join(workspace, "other-workspace"),
      });
      await store.recordMessage({
        role: "user",
        parts: [{ type: "text", text: "resume this conversation" }],
      });

      const refused = await loadFailure(
        loadRuntime({
          cwd: workspace,
          resume: store.id,
          persistSession: true,
        }),
      );
      assert.match(refused.message, /runtime mismatch/i);
      assert.match(refused.message, /workspace .* does not match/i);
      assert.match(refused.message, /model .* does not match/i);

      const forced = await loadRuntime({
        cwd: workspace,
        resume: store.id,
        persistSession: true,
        force: true,
      });

      assert.equal(forced.sessionStore?.id, store.id);
      assert.equal(forced.initialMessages?.length, 1);
      const warnings = forced.warnings.join("\n");
      assert.match(warnings, /despite mismatch/i);
      assert.match(warnings, /workspace .* does not match/i);
      assert.match(warnings, /model .* does not match/i);
    } finally {
      if (previousKey === undefined) {
        delete process.env.EVAL_KEY;
      } else {
        process.env.EVAL_KEY = previousKey;
      }
    }
  },
};

async function writeConfig(workspace: string): Promise<void> {
  const directory = path.join(workspace, ".mini-agent");
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "config.json"),
    `${JSON.stringify(
      {
        models: {
          main: {
            provider: "openai-compatible",
            baseURL: "https://example.test/v1",
            model: "eval-model",
            apiKeyEnv: "EVAL_KEY",
          },
        },
        roles: { orchestrator: "main" },
        permissions: "plan",
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

async function loadFailure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  throw new Error("Expected the CLI runtime to refuse the resume.");
}
