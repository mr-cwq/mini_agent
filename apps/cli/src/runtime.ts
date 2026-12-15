import { randomUUID } from "node:crypto";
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
  ConfigError,
  createPermissionPolicy,
  ensurePrivateDirectory,
  errorMessage,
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
  SessionStore,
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
  resume?: string;
  force?: boolean;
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
  sessionStore?: SessionStore;
  initialMessages?: Message[];
  warnings: string[];
}

export interface RunHooks {
  signal: AbortSignal;
  initialMessages?: Message[];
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

  let sessionStore: SessionStore | undefined;
  let initialMessages: Message[] = [];
  const resumeWarnings: string[] = [];

  if (options.resume !== undefined) {
    if (!options.persistSession) {
      throw new ConfigError(
        "Cannot resume a session when session persistence is disabled.",
      );
    }

    const loaded = await SessionStore.load(sessionDirectory, options.resume, {
      cwd,
      workspaceRoot: cwd,
      model: profile.model,
      profile: profileName,
      ...(options.force ? { force: true } : {}),
    });
    sessionStore = loaded.store;
    initialMessages = loaded.messages;
    resumeWarnings.push(...loaded.warnings);
  } else if (options.persistSession) {
    sessionStore = await SessionStore.create(sessionDirectory, {
      model: profile.model,
      profile: profileName,
      permissionMode: config.permissions,
      workspaceRoot: cwd,
      cwd,
    });
  }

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
    sessionStore,
    initialMessages,
    warnings: [...approvalRules.warnings, ...resumeWarnings],
  };
}

export async function runWithRuntime(
  runtime: Runtime,
  prompt: string,
  hooks: RunHooks,
): Promise<AgentRunResult> {
  const runId = randomUUID();
  const sessionStore = runtime.sessionStore;

  await sessionStore?.recordRunStart({
    runId,
    startedAt: new Date().toISOString(),
    model: runtime.profile.model,
    profile: runtime.profileName,
    permissionMode: runtime.config.permissions,
  });

  let result: AgentRunResult;
  try {
    result = await runAgent(prompt, {
      provider: runtime.provider,
      model: runtime.profile.model,
      system: runtime.system,
      tools: createBuiltinTools(),
      permissions: runtime.permissions,
      workspaceRoot: runtime.cwd,
      sessionId: sessionStore?.id,
      initialMessages: hooks.initialMessages,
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
  } catch (error) {
    await sessionStore
      ?.recordRunEnd({
        runId,
        endedAt: new Date().toISOString(),
        reason: "error",
        error: errorMessage(error),
      })
      .catch(() => undefined);
    throw error;
  }

  // A best-effort run-end write must not turn a completed run into a failure.
  await sessionStore
    ?.recordRunEnd({
      runId,
      endedAt: new Date().toISOString(),
      reason: result.reason,
    })
    .catch(() => undefined);
  return result;
}
