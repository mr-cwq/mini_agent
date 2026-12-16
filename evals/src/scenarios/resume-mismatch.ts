import assert from "node:assert/strict";
import path from "node:path";
import { SessionStore } from "@mini-agent/core";
import type { EvalScenario } from "../scenario.ts";

/**
 * Proves resume refuses a different workspace or model while `force` accepts
 * the session and records why the resume was forced.
 */
export const resumeMismatchScenario: EvalScenario = {
  name: "resume-mismatch",
  fixture: "session-project",
  async run({ workspace }) {
    const sessions = path.join(workspace, ".mini-agent", "sessions");
    const store = await SessionStore.create(sessions, {
      model: "session-model",
      profile: "main",
      permissionMode: "ask",
      workspaceRoot: workspace,
      cwd: workspace,
    });
    await store.recordMessage({
      role: "user",
      parts: [{ type: "text", text: "resume this conversation" }],
    });

    const otherWorkspace = path.join(workspace, "other-workspace");

    const workspaceError = await loadFailure(sessions, store.id, {
      workspaceRoot: otherWorkspace,
    });
    assert.match(workspaceError.message, /runtime mismatch/i);
    assert.match(workspaceError.message, /workspace .* does not match/i);

    const modelError = await loadFailure(sessions, store.id, {
      model: "different-model",
    });
    assert.match(modelError.message, /runtime mismatch/i);
    assert.match(modelError.message, /model .* does not match/i);

    const accepted = await SessionStore.load(sessions, store.id, {
      workspaceRoot: workspace,
      model: "session-model",
      profile: "main",
    });
    assert.equal(accepted.messages.length, 1);
    assert.deepEqual(accepted.warnings, []);

    const forced = await SessionStore.load(sessions, store.id, {
      workspaceRoot: otherWorkspace,
      model: "different-model",
      force: true,
    });
    assert.equal(forced.messages.length, 1);
    const warnings = forced.warnings.join("\n");
    assert.match(warnings, /despite mismatch/i);
    assert.match(warnings, /workspace .* does not match/i);
    assert.match(warnings, /model .* does not match/i);
  },
};

async function loadFailure(
  sessions: string,
  reference: string,
  options: Parameters<typeof SessionStore.load>[2],
): Promise<Error> {
  try {
    await SessionStore.load(sessions, reference, options);
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  throw new Error(`Expected loading "${reference}" to fail.`);
}
