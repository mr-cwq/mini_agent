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
  Compaction,
  type CompactionEvent,
  ConfigError,
  composeCompactedSystem,
  createPermissionPolicy,
  DEFAULT_CONTEXT_WINDOW,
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
  resolveCompactionProfile,
  resolveModelProfile,
  resolveSubagentProfile,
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
  subagentProvider?: LLMProvider;
  subagentModel?: string;
  permissions: PermissionPolicy;
  /** Base system prompt built from workspace instructions and permission mode. */
  system: string;
  /** System prompt for the first resumed run, including any compaction summary. */
  initialSystem?: string;
  approvalRules: ApprovalRuleStore;
  checkpoints: CheckpointManager;
  sessionStore?: SessionStore;
  initialMessages?: Message[];
  compaction?: Compaction;
  warnings: string[];
}

export interface RunHooks {
  signal: AbortSignal;
  initialMessages?: Message[];
  system?: string;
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

  const compactProfile = resolveCompactionProfile(config, profileName);
  const compactProvider =
    compactProfile.profileName === profileName
      ? provider
      : new OpenAICompatibleProvider({
          baseURL: compactProfile.profile.baseURL,
          apiKey: resolveApiKey(compactProfile.profile, process.env),
          ...(compactProfile.profile.headers
            ? { headers: compactProfile.profile.headers }
            : {}),
        });
  const subagentProfile = resolveSubagentProfile(config, profileName);
  const subagentProvider =
    subagentProfile.profileName === profileName
      ? provider
      : new OpenAICompatibleProvider({
          baseURL: subagentProfile.profile.baseURL,
          apiKey: resolveApiKey(subagentProfile.profile, process.env),
          ...(subagentProfile.profile.headers
            ? { headers: subagentProfile.profile.headers }
            : {}),
        });

  const compaction = new Compaction({
    provider: compactProvider,
    model: compactProfile.profile.model,
    contextWindow: profile.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    threshold: config.compaction.threshold,
    keepMessages: config.compaction.keepMessages,
    ...(compactProfile.profile.temperature !== undefined
      ? { temperature: compactProfile.profile.temperature }
      : {}),
    ...(compactProfile.profile.maxOutputTokens !== undefined
      ? { maxOutputTokens: compactProfile.profile.maxOutputTokens }
      : {}),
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
  let initialSystem = system;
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
    if (loaded.compactionSummary) {
      initialSystem = composeCompactedSystem(system, loaded.compactionSummary);
    }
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
    subagentProvider,
    subagentModel: subagentProfile.profile.model,
    permissions,
    system,
    initialSystem,
    approvalRules,
    checkpoints,
    sessionStore,
    initialMessages,
    compaction,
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
  const compactionWrites: Promise<void>[] = [];
  const onCompaction = (event: CompactionEvent): void => {
    if (!sessionStore) {
      return;
    }
    compactionWrites.push(
      sessionStore.recordCompaction(event).catch(() => undefined),
    );
  };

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
      system: hooks.system ?? runtime.initialSystem ?? runtime.system,
      tools: createBuiltinTools(),
      permissions: runtime.permissions,
      workspaceRoot: runtime.cwd,
      sessionId: sessionStore?.id,
      initialMessages: hooks.initialMessages,
      ...(runtime.subagentProvider
        ? {
            subagentProvider: runtime.subagentProvider,
            subagentModel: runtime.subagentModel,
          }
        : {}),
      signal: hooks.signal,
      maxSteps: runtime.config.maxSteps,
      subagentMaxTokens: runtime.config.subagents.maxTokens,
      subagentTimeoutMs: runtime.config.subagents.timeoutMs,
      approvalRules: runtime.approvalRules,
      checkpoint: runtime.checkpoints,
      ...(runtime.compaction ? { compaction: runtime.compaction } : {}),
      onCompaction,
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
    await Promise.all(compactionWrites);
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

  await Promise.all(compactionWrites);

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
