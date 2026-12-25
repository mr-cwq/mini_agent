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
  type DelegationGate,
  DelegationRuntime,
  ensurePrivateDirectory,
  errorMessage,
  type GraphRecord,
  type LLMProvider,
  type Message,
  type NodeExecutor,
  type PermissionMode,
  type PermissionPolicy,
  type ProviderIdentity,
  type RunExecutionContext,
  runAgent,
  SessionStore,
  WorktreeIsolation,
} from "@mini-agent/core";
import {
  createDefaultProviderRegistry,
  createProviderCredentialService,
  type ModelProfile,
  type ProviderAdapterRegistry,
  type ProviderConfigWarning,
  type ProviderCredentialService,
  ProviderExecutionRuntime,
  ProviderFactory,
  resolveCompactionProfile,
  resolveModelProfile,
  resolveSubagentProfile,
} from "@mini-agent/providers";
import {
  createBuiltinTools,
  pruneToolOutput,
  runDelegationExecution,
} from "@mini-agent/tools";
import {
  formatProviderConfigWarning,
  loadConfig,
  type RuntimeConfig,
} from "./config.ts";

export interface RuntimeOptions {
  cwd: string;
  permissionMode?: PermissionMode;
  maxSteps?: number;
  modelProfile?: string;
  sessionDir?: string;
  persistSession: boolean;
  resume?: string;
  force?: boolean;
  /** Injectable credential service for runtime provider creation (tests). */
  credentialService?: ProviderCredentialService;
  /**
   * Explicit adapter registry for programmatic construction. Defaults to the
   * built-in registry when omitted; configuration never loads adapter code.
   */
  registry?: ProviderAdapterRegistry;
}

export interface Runtime {
  cwd: string;
  config: RuntimeConfig;
  profileName: string;
  profile: ModelProfile;
  /** Canonical provider connection for the active profile, when resolved. */
  connectionName?: string;
  /** Shared provider factory for runtime-owned provider creation. */
  providerFactory?: ProviderFactory;
  /** Shared env -> keychain credential service for runtime provider creation. */
  credentialService?: ProviderCredentialService;
  /** Adapter registry used to validate and construct providers. */
  registry?: ProviderAdapterRegistry;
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
  /** Structured provider-config normalization warnings from the loader. */
  configWarnings?: readonly ProviderConfigWarning[];
  warnings: string[];
}

function profileRequestOptions(profile: ModelProfile): {
  temperature?: number;
  maxOutputTokens?: number;
  generation?: NonNullable<ModelProfile["generation"]>;
} {
  return {
    ...(profile.temperature !== undefined
      ? { temperature: profile.temperature }
      : {}),
    ...(profile.maxOutputTokens !== undefined
      ? { maxOutputTokens: profile.maxOutputTokens }
      : {}),
    ...(profile.generation !== undefined
      ? { generation: profile.generation }
      : {}),
  };
}

/** Returns the canonical connection name for provider identity. */
export function connectionNameForRuntime(
  runtime: Pick<Runtime, "connectionName" | "profileName">,
): string {
  return runtime.connectionName ?? runtime.profileName;
}

/** Builds providers for one runtime while sharing its execution pipeline. */
export function createRuntimeProviderFactory(
  runtime: Pick<
    Runtime,
    | "config"
    | "credentialService"
    | "executionRuntime"
    | "providerFactory"
    | "registry"
  >,
): (profile: ModelProfile, profileName: string) => Promise<LLMProvider> {
  let fallbackFactory: ProviderFactory | undefined;
  return async (_profile, profileName) => {
    if (runtime.providerFactory !== undefined) {
      return runtime.providerFactory.createProvider(profileName);
    }
    if (fallbackFactory === undefined) {
      fallbackFactory = new ProviderFactory({
        config: runtime.config,
        registry: runtime.registry ?? createDefaultProviderRegistry(),
        ...(runtime.executionRuntime !== undefined
          ? { executionRuntime: runtime.executionRuntime }
          : {}),
        credentialResolver:
          runtime.credentialService ??
          createProviderCredentialService({ env: process.env }),
      });
    }
    return fallbackFactory.createProvider(profileName);
  };
}

/**
 * Computes the persisted provider identity for a runtime provider using the
 * canonical connection name and effective capability descriptor.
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
    ...profileRequestOptions(runtime.profile),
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
          connectionNameForRuntime(this.runtime),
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

  const registry = options.registry ?? createDefaultProviderRegistry();
  const { config, warnings: configWarnings } = await loadConfig({
    cwd,
    env: process.env,
    registry,
    overrides: {
      ...(options.permissionMode
        ? { permissionMode: options.permissionMode }
        : {}),
      ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
    },
  });

  const orchestrator = resolveModelProfile(
    config,
    registry,
    options.modelProfile,
  );

  const executionRuntime = new ProviderExecutionRuntime();
  const credentialService =
    options.credentialService ??
    createProviderCredentialService({ env: process.env });
  const providerFactory = new ProviderFactory({
    config,
    registry,
    executionRuntime,
    credentialResolver: credentialService,
  });

  const provider = await providerFactory.createProvider(
    orchestrator.profileName,
  );
  const providerIdentity = providerIdentityForRuntime(
    provider,
    orchestrator.connectionName,
    orchestrator.profile.model,
  );

  const compactProfile = resolveCompactionProfile(
    config,
    registry,
    orchestrator.profileName,
  );
  const compactProvider = await providerFactory.createProvider(
    compactProfile.profileName,
  );
  const subagentProfile = resolveSubagentProfile(
    config,
    registry,
    orchestrator.profileName,
  );
  const subagentProvider = await providerFactory.createProvider(
    subagentProfile.profileName,
  );

  const compaction = new Compaction({
    provider: compactProvider,
    model: compactProfile.profile.model,
    contextWindow: orchestrator.contextWindow,
    threshold: config.compaction.threshold,
    keepMessages: config.compaction.keepMessages,
    ...profileRequestOptions(compactProfile.profile),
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
      model: orchestrator.profile.model,
      profile: orchestrator.profileName,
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
      model: orchestrator.profile.model,
      profile: orchestrator.profileName,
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
    profileName: orchestrator.profileName,
    profile: orchestrator.profile,
    connectionName: orchestrator.connectionName,
    providerFactory,
    credentialService,
    registry,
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
    configWarnings,
    warnings: [
      ...configWarnings.map(formatProviderConfigWarning),
      ...approvalRules.warnings,
      ...resumeWarnings,
    ],
  };
}
