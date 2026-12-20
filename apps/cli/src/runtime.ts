import { randomUUID } from "node:crypto";
import path from "node:path";
import process from "node:process";
import {
  type AgentEvent,
  type AgentRunResult,
  ApprovalRuleStore,
  type Approver,
  buildSystemPrompt,
  CheckpointManager,
  Compaction,
  type CompactionRecord,
  ConfigError,
  composeCompactedSystem,
  createEmptyCapabilityDescriptor,
  createPermissionPolicy,
  createProviderIdentity,
  DEFAULT_CONTEXT_WINDOW,
  type DelegationGate,
  DelegationRuntime,
  ensurePrivateDirectory,
  errorMessage,
  type GraphRecord,
  type LLMProvider,
  loadConfig,
  type Message,
  type MiniAgentConfig,
  type ModelProfile,
  type NodeExecutor,
  type PermissionMode,
  type PermissionPolicy,
  type ProviderIdentity,
  type RunExecutionContext,
  resolveApiKey,
  resolveCompactionProfile,
  resolveModelProfile,
  resolveSubagentProfile,
  runAgent,
  SessionStore,
  WorktreeIsolation,
} from "@mini-agent/core";
import {
  createResilientProvider,
  OpenAICompatibleProvider,
  ProviderExecutionRuntime,
  type ResilientProvider,
} from "@mini-agent/providers";
import {
  createBuiltinTools,
  pruneToolOutput,
  runDelegationExecution,
} from "@mini-agent/tools";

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
  sessionDirectory: string;
  sessionStore?: SessionStore;
  initialMessages?: Message[];
  compaction?: Compaction;
  /** Shared provider execution pipeline; optional so test literals remain valid. */
  executionRuntime?: ProviderExecutionRuntime;
  warnings: string[];
}

export interface CreateProviderOptions {
  /** Shared execution pipeline state; omitted creates isolated state for direct calls. */
  executionRuntime?: ProviderExecutionRuntime;
  /** Connection key for execution state; defaults to the adapter name. */
  connection?: string;
}

/**
 * Builds the resilient provider for one model profile. Callers inside one
 * runtime share its execution runtime; direct callers without one get isolated
 * execution state. Slash commands reuse this to replace only the orchestrator
 * provider.
 */
export function createProviderForProfile(
  profile: ModelProfile,
  env: Record<string, string | undefined> = process.env,
  options: CreateProviderOptions = {},
): ResilientProvider {
  if (
    options.executionRuntime !== undefined &&
    (options.connection === undefined || options.connection.trim() === "")
  ) {
    throw new ConfigError(
      "A non-empty connection name is required when sharing a provider execution runtime.",
    );
  }
  const adapter = new OpenAICompatibleProvider({
    baseURL: profile.baseURL,
    apiKey: resolveApiKey(profile, env),
    ...(profile.headers ? { headers: profile.headers } : {}),
  });
  const executionRuntime =
    options.executionRuntime ?? new ProviderExecutionRuntime();
  return createResilientProvider(adapter, {
    runtime: executionRuntime,
    ...(options.connection !== undefined
      ? { connection: options.connection }
      : {}),
  });
}

/** Builds profiles for one runtime while sharing its execution pipeline. */
export function createRuntimeProviderFactory(
  runtime: Pick<Runtime, "executionRuntime">,
): (profile: ModelProfile, profileName: string) => LLMProvider {
  return (profile, profileName) =>
    createProviderForProfile(profile, process.env, {
      ...(runtime.executionRuntime !== undefined
        ? { executionRuntime: runtime.executionRuntime }
        : {}),
      connection: profileName,
    });
}

/**
 * Computes the persisted provider identity for a runtime provider. Legacy
 * config only has model profiles, so the profile name stands in for the named
 * connection until Stage 3 introduces canonical connections.
 */
export function providerIdentityForRuntime(
  provider: LLMProvider,
  connection: string,
  model: string,
): ProviderIdentity {
  return createProviderIdentity({
    connection,
    adapter: provider.name,
    model,
    capabilities: provider.capabilities ?? createEmptyCapabilityDescriptor(),
  });
}

/**
 * The view inputs for one run. Recording is not a view concern: the Run
 * interface owns every session write.
 */
export interface RunView {
  signal: AbortSignal;
  initialMessages?: Message[];
  system?: string;
  approver?: Approver;
  /** Observes agent events for rendering; never records them. */
  onEvent?: (event: AgentEvent) => void;
}

/**
 * The CLI Run interface. Executes prompts against a runtime and owns the
 * session record for run boundaries, messages, usage, approvals, todos,
 * checkpoints, compaction, and delegation graphs. Run facts are recorded
 * best-effort: a failed
 * write never fails a completed Run. `recordCompaction` reports its write
 * failure so the command can surface it. `flush` is the one wait point for
 * every pending write.
 */
export interface RunSession {
  /** Executes one prompt, recording its facts, and resolves after a flush. */
  run(prompt: string, view: RunView): Promise<AgentRunResult>;
  /** Records an out-of-run compaction, such as the `/compact` command. */
  recordCompaction(record: CompactionRecord): Promise<void>;
  /** Awaits every pending best-effort session write started by this session. */
  flush(): Promise<void>;
}

export function createRunSession(runtime: Runtime): RunSession {
  return new CliRunSession(runtime);
}

/**
 * Builds the shared execution context from the current runtime. The
 * orchestrator uses the runtime's permission policy; graph resume passes the
 * recorded plan's policy while keeping provider, model, allowance, approvals,
 * and checkpoints from the current runtime.
 */
export function createRunExecutionContext(
  runtime: Runtime,
  options: { permissions?: PermissionPolicy; approver?: Approver } = {},
): RunExecutionContext {
  return {
    provider: runtime.provider,
    model: runtime.profile.model,
    ...(runtime.subagentProvider
      ? {
          subagentProvider: runtime.subagentProvider,
          subagentModel: runtime.subagentModel,
        }
      : {}),
    permissions: options.permissions ?? runtime.permissions,
    workspaceRoot: runtime.cwd,
    delegationPolicy: {
      nonGitImplementers: runtime.config.delegation.nonGitImplementers,
      graphMaxTokens: runtime.config.delegation.graphMaxTokens,
      graphTimeoutMs: runtime.config.delegation.graphTimeoutMs,
      applyMaxPatchBytes: runtime.config.delegation.applyMaxPatchBytes,
      applyMaxPatchFiles: runtime.config.delegation.applyMaxPatchFiles,
    },
    maxSteps: runtime.config.maxSteps,
    subagentBudget: runtime.config.subagents,
    approvalRules: runtime.approvalRules,
    checkpoint: runtime.checkpoints,
    ...(runtime.compaction ? { compaction: runtime.compaction } : {}),
    ...(options.approver ? { approver: options.approver } : {}),
    ...(runtime.profile.temperature !== undefined
      ? { temperature: runtime.profile.temperature }
      : {}),
    ...(runtime.profile.maxOutputTokens !== undefined
      ? { maxOutputTokens: runtime.profile.maxOutputTokens }
      : {}),
  };
}

export interface GraphNodeExecutionOptions {
  approver?: Approver;
}

export interface GraphNodeExecution {
  executor: NodeExecutor;
  gate: DelegationGate;
}

/**
 * Builds the worktree isolation service for resumed worktree-mode graph
 * attempts against the current runtime workspace.
 */
export function createResumeIsolation(runtime: Runtime): WorktreeIsolation {
  return new WorktreeIsolation({ workspaceRoot: runtime.cwd });
}

/**
 * Builds the node executor and capacity gate for a resumed graph from the
 * current runtime. Each node runs the normal subagent execution path, so its
 * permission mode, approvals, and checkpoints follow the current runtime.
 */
export function createGraphNodeExecution(
  runtime: Runtime,
  options: GraphNodeExecutionOptions,
): GraphNodeExecution {
  const delegationRuntime = new DelegationRuntime({ depth: 0 });
  const execution = createRunExecutionContext(runtime, {
    ...(options.approver ? { approver: options.approver } : {}),
  });
  const executor: NodeExecutor = {
    execute: (input) =>
      runDelegationExecution(
        {
          type: input.type,
          prompt: input.prompt,
          ...(input.sessionId !== undefined
            ? { sessionId: input.sessionId }
            : {}),
          toolCallId: "graph_resume",
          graphNode: {
            planId: input.planId,
            nodeId: input.nodeId,
            attempt: input.attempt,
          },
          ...(input.executionRoot !== undefined
            ? { executionRoot: input.executionRoot }
            : {}),
        },
        {
          execution,
          signal: input.signal,
          runtime: delegationRuntime,
          emit: () => undefined,
        },
        input.lease,
      ),
  };
  return { executor, gate: delegationRuntime };
}

class CliRunSession implements RunSession {
  private pendingWrites: Promise<void>[] = [];
  private readonly runtime: Runtime;

  constructor(runtime: Runtime) {
    this.runtime = runtime;
  }

  async run(prompt: string, view: RunView): Promise<AgentRunResult> {
    // Bind the record target once: a run's facts all belong to one session.
    const store = this.runtime.sessionStore;
    const runId = randomUUID();

    this.recordBestEffort(() =>
      store?.recordRunStart({
        runId,
        startedAt: new Date().toISOString(),
        model: this.runtime.profile.model,
        profile: this.runtime.profileName,
        permissionMode: this.runtime.config.permissions,
        provider: providerIdentityForRuntime(
          this.runtime.provider,
          this.runtime.profileName,
          this.runtime.profile.model,
        ),
      }),
    );

    let result: AgentRunResult;
    try {
      result = await runAgent(prompt, {
        execution: createRunExecutionContext(this.runtime, {
          ...(view.approver ? { approver: view.approver } : {}),
        }),
        system:
          view.system ?? this.runtime.initialSystem ?? this.runtime.system,
        tools: createBuiltinTools(),
        sessionId: store?.id,
        initialMessages: view.initialMessages,
        signal: view.signal,
        onCompaction: (event) =>
          this.recordBestEffort(() => store?.recordCompaction(event)),
        ...(view.onEvent ? { onEvent: view.onEvent } : {}),
        onMessage: (message) =>
          this.recordBestEffort(() => store?.recordMessage(message)),
        onUsage: (usage) =>
          this.recordBestEffort(() => store?.recordUsage(usage)),
        onApprovalResolved: (resolution) =>
          this.recordBestEffort(() => store?.recordApproval(resolution)),
        onTodoUpdated: (todos) =>
          this.recordBestEffort(() => store?.recordTodoUpdate(todos)),
        onCheckpointCreated: (outcome) =>
          this.recordBestEffort(() => store?.recordCheckpoint(outcome)),
        ...(store
          ? {
              // Delegation records reach this sink fully stamped. A failed
              // append must reach the engine's recorder so the graph fails
              // closed, while the same write is tracked for the run's flush.
              onDelegationRecord: (record) =>
                this.recordDelegation(store, record),
            }
          : {}),
      });
    } catch (error) {
      this.recordBestEffort(() =>
        store?.recordRunEnd({
          runId,
          endedAt: new Date().toISOString(),
          reason: "error",
          error: errorMessage(error),
        }),
      );
      await this.flush();
      throw error;
    }

    this.recordBestEffort(() =>
      store?.recordRunEnd({
        runId,
        endedAt: new Date().toISOString(),
        reason: result.reason,
      }),
    );
    await this.flush();
    return result;
  }

  async recordCompaction(record: CompactionRecord): Promise<void> {
    const store = this.runtime.sessionStore;
    if (!store) {
      return;
    }
    const write = store.recordCompaction(record);
    this.track(write);
    await write;
  }

  /**
   * Appends one graph record and keeps the write in the flush batch. The
   * returned promise is deliberately the un-swallowed append so a failure
   * propagates to the engine's recorder, which fails the graph closed.
   */
  private recordDelegation(
    store: SessionStore,
    record: GraphRecord,
  ): Promise<void> {
    const write = store.recordDelegation(record);
    this.track(write);
    return write;
  }

  async flush(): Promise<void> {
    while (this.pendingWrites.length > 0) {
      const batch = this.pendingWrites;
      this.pendingWrites = [];
      await Promise.allSettled(batch);
    }
  }

  /** Starts a session write without letting a failure escape into the run. */
  private recordBestEffort(write: () => Promise<void> | undefined): void {
    try {
      const pending = write();
      if (pending) {
        this.track(pending);
      }
    } catch {
      // Best-effort recording must not turn a completed run into a failure.
    }
  }

  private track(write: Promise<void>): void {
    this.pendingWrites.push(write.catch(() => undefined));
  }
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

  const executionRuntime = new ProviderExecutionRuntime();
  const createProfileProvider = createRuntimeProviderFactory({
    executionRuntime,
  });
  const providersByProfile = new Map<string, LLMProvider>();
  const providerFor = (
    name: string,
    targetProfile: ModelProfile,
  ): LLMProvider => {
    let existing = providersByProfile.get(name);
    if (existing === undefined) {
      existing = createProfileProvider(targetProfile, name);
      providersByProfile.set(name, existing);
    }
    return existing;
  };

  const provider = providerFor(profileName, profile);
  const providerIdentity = providerIdentityForRuntime(
    provider,
    profileName,
    profile.model,
  );

  const compactProfile = resolveCompactionProfile(config, profileName);
  const compactProvider = providerFor(
    compactProfile.profileName,
    compactProfile.profile,
  );
  const subagentProfile = resolveSubagentProfile(config, profileName);
  const subagentProvider = providerFor(
    subagentProfile.profileName,
    subagentProfile.profile,
  );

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
  let initialSystem: string | undefined;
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
      provider: providerIdentity,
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
      provider: providerIdentity,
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
    sessionDirectory,
    sessionStore,
    initialMessages,
    compaction,
    executionRuntime,
    warnings: [...approvalRules.warnings, ...resumeWarnings],
  };
}
