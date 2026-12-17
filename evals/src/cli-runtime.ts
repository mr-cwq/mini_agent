import path from "node:path";
import {
  ApprovalRuleStore,
  CheckpointManager,
  createPermissionPolicy,
  DEFAULT_APPLY_MAX_PATCH_BYTES,
  DEFAULT_APPLY_MAX_PATCH_FILES,
  DEFAULT_GRAPH_MAX_TOKENS,
  DEFAULT_GRAPH_TIMEOUT_MS,
  type LLMProvider,
  type MiniAgentConfig,
  type ModelProfile,
  type PermissionMode,
  SessionStore,
} from "@mini-agent/core";
import {
  createRunSession,
  type RunSession,
  type Runtime,
} from "../../apps/cli/src/runtime.ts";

export { loadRuntime } from "../../apps/cli/src/runtime.ts";

export interface EvalRuntimeOptions {
  workspace: string;
  provider: LLMProvider;
  mode: PermissionMode;
  maxSteps?: number;
  persistSession?: boolean;
}

export interface EvalRuntime {
  runtime: Runtime;
  runSession: RunSession;
}

/**
 * Builds the CLI runtime with a scripted provider so eval scenarios can use
 * the same Run recording and approval path as the headless CLI.
 */
export async function createEvalRuntime(
  options: EvalRuntimeOptions,
): Promise<EvalRuntime> {
  const mode = options.mode;
  const sessionDirectory = path.join(
    options.workspace,
    ".mini-agent",
    "sessions",
  );
  const store =
    options.persistSession === false
      ? undefined
      : await SessionStore.create(sessionDirectory, {
          model: "eval-model",
          profile: "main",
          permissionMode: mode,
          workspaceRoot: options.workspace,
          cwd: options.workspace,
        });

  const profile: ModelProfile = {
    provider: "openai-compatible",
    baseURL: "https://example.test/v1",
    model: "eval-model",
    apiKeyEnv: "EVAL_KEY",
  };
  const config: MiniAgentConfig = {
    models: { main: profile },
    roles: { orchestrator: "main" },
    maxSteps: options.maxSteps ?? 5,
    permissions: mode,
    compaction: { threshold: 0.8, keepMessages: 6 },
    subagents: { maxTokens: 100_000, timeoutMs: 600_000 },
    delegation: {
      nonGitImplementers: "reject",
      graphMaxTokens: DEFAULT_GRAPH_MAX_TOKENS,
      graphTimeoutMs: DEFAULT_GRAPH_TIMEOUT_MS,
      applyMaxPatchBytes: DEFAULT_APPLY_MAX_PATCH_BYTES,
      applyMaxPatchFiles: DEFAULT_APPLY_MAX_PATCH_FILES,
    },
  };

  const runtime: Runtime = {
    cwd: options.workspace,
    config,
    profileName: "main",
    profile,
    provider: options.provider,
    permissions: createPermissionPolicy(mode),
    system: "eval system",
    approvalRules: await ApprovalRuleStore.load(),
    checkpoints: new CheckpointManager({ workspaceRoot: options.workspace }),
    sessionDirectory,
    ...(store ? { sessionStore: store } : {}),
    warnings: [],
  };

  return { runtime, runSession: createRunSession(runtime) };
}
