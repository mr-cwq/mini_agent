import path from "node:path";
import process from "node:process";
import {
  type AgentEvent,
  type AgentRunResult,
  type ApprovalResolution,
  ApprovalRuleStore,
  type Approver,
  buildSystemPrompt,
  CheckpointManager,
  type CheckpointOutcome,
  createPermissionPolicy,
  ensurePrivateDirectory,
  type LLMProvider,
  loadConfig,
  type Message,
  type MiniAgentConfig,
  type ModelProfile,
  type PermissionMode,
  type PermissionPolicy,
  resolveApiKey,
  resolveModelProfile,
  runAgent,
  SessionRecorder,
  type TodoItem,
  type Usage,
} from "@mini-agent/core";
import { OpenAICompatibleProvider } from "@mini-agent/providers";
import { createBuiltinTools, pruneToolOutput } from "@mini-agent/tools";

export interface RuntimeOptions {
  cwd: string;
  permissionMode?: PermissionMode;
  maxSteps?: number;
  modelProfile?: string;
  sessionDir?: string;
  persistSession: boolean;
}

export interface Runtime {
  cwd: string;
  config: MiniAgentConfig;
  profileName: string;
  profile: ModelProfile;
  provider: LLMProvider;
  permissions: PermissionPolicy;
  system: string;
  approvalRules: ApprovalRuleStore;
  checkpoints: CheckpointManager;
  recorder?: SessionRecorder;
  warnings: string[];
}

export interface RunHooks {
  signal: AbortSignal;
  approver?: Approver;
  onEvent?: (event: AgentEvent) => void;
  onMessage?: (message: Message) => void;
  onUsage?: (usage: Usage) => void;
  onApprovalResolved?: (resolution: ApprovalResolution) => void;
  onTodoUpdated?: (todos: TodoItem[]) => void;
  onCheckpointCreated?: (outcome: CheckpointOutcome) => void;
}

export async function loadRuntime(options: RuntimeOptions): Promise<Runtime> {
  const cwd = options.cwd;
  await ensurePrivateDirectory(path.join(cwd, ".mini-agent"));
  await pruneToolOutput(cwd).catch(() => undefined);

  const { config } = await loadConfig({
    cwd,
    env: process.env,
    overrides: {
      ...(options.permissionMode
        ? { permissionMode: options.permissionMode }
        : {}),
      ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
    },
  });

  const { profileName, profile } = resolveModelProfile(
    config,
    options.modelProfile,
  );
  const apiKey = resolveApiKey(profile, process.env);

  const provider = new OpenAICompatibleProvider({
    baseURL: profile.baseURL,
    apiKey,
    ...(profile.headers ? { headers: profile.headers } : {}),
  });

  const permissions = createPermissionPolicy({
    mode: config.permissions,
  });
  const system = await buildSystemPrompt({
    workspaceRoot: cwd,
    permissionMode: config.permissions,
  });

  const sessionDirectory = options.sessionDir
    ? path.resolve(cwd, options.sessionDir)
    : path.join(cwd, ".mini-agent", "sessions");

  const recorder = options.persistSession
    ? await SessionRecorder.create(sessionDirectory, {
        model: profile.model,
        profile: profileName,
        permissionMode: config.permissions,
        workspaceRoot: cwd,
        cwd,
      })
    : undefined;

  const approvalRules = await ApprovalRuleStore.load(
    path.join(cwd, ".mini-agent", "permissions.json"),
  );

  const checkpoints = new CheckpointManager({ workspaceRoot: cwd });

  return {
    cwd,
    config,
    profileName,
    profile,
    provider,
    permissions,
    system,
    approvalRules,
    checkpoints,
    recorder,
    warnings: [...approvalRules.warnings],
  };
}

export async function runWithRuntime(
  runtime: Runtime,
  prompt: string,
  hooks: RunHooks,
): Promise<AgentRunResult> {
  return runAgent(prompt, {
    provider: runtime.provider,
    model: runtime.profile.model,
    system: runtime.system,
    tools: createBuiltinTools(),
    permissions: runtime.permissions,
    workspaceRoot: runtime.cwd,
    sessionId: runtime.recorder?.id,
    signal: hooks.signal,
    maxSteps: runtime.config.maxSteps,
    approvalRules: runtime.approvalRules,
    checkpoint: runtime.checkpoints,
    ...(hooks.approver ? { approver: hooks.approver } : {}),
    ...(runtime.profile.temperature !== undefined
      ? { temperature: runtime.profile.temperature }
      : {}),
    ...(runtime.profile.maxOutputTokens !== undefined
      ? { maxOutputTokens: runtime.profile.maxOutputTokens }
      : {}),
    ...(hooks.onEvent ? { onEvent: hooks.onEvent } : {}),
    ...(hooks.onMessage ? { onMessage: hooks.onMessage } : {}),
    ...(hooks.onUsage ? { onUsage: hooks.onUsage } : {}),
    ...(hooks.onApprovalResolved
      ? { onApprovalResolved: hooks.onApprovalResolved }
      : {}),
    ...(hooks.onTodoUpdated ? { onTodoUpdated: hooks.onTodoUpdated } : {}),
    ...(hooks.onCheckpointCreated
      ? { onCheckpointCreated: hooks.onCheckpointCreated }
      : {}),
  });
}
