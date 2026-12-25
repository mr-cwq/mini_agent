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
  type ProviderAttemptTrace,
  type ProviderIdentity,
  type RunExecutionContext,
  runAgent,
  SessionStore,
  WorktreeIsolation,
} from "@mini-agent/core";
import {
  createDefaultProviderRegistry,
  createProviderCredentialService,
  type GatewayRun,
  ModelGateway,
  type ModelProfile,
  type ProviderAdapterRegistry,
  type ProviderConfig,
  type ProviderConfigWarning,
  type ProviderCredentialService,
  ProviderExecutionRuntime,
  ProviderFactory,
  type ResolvedProviderProfile,
  resolveCompactionProfile,
  resolveModelProfile,
  resolveProviderProfile,
  resolveProviderRole,
  resolveRoleMinimumContextWindow,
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
  /**
   * Shared model gateway used to create a fresh run-scoped router for every
   * top-level Run. Programmatic legacy runtimes may omit it and keep using the
   * pre-resolved `provider`/`subagentProvider` fields directly.
   */
  modelGateway?: ModelGateway;
  /**
   * Explicit profile selected by `--model` or `/model`. When unset, gateway
   * runs use the orchestrator role when configured, otherwise the default
   * resolved profile. Explicit selections never fall back across candidates.
   */
  explicitModelProfile?: string;
  /**
   * Baseline orchestrator provider. Kept for identity, resume checks, and
   * legacy programmatic runtimes; gateway-backed Runs use run-scoped scopes.
   */
  provider: LLMProvider;
  /** Baseline subagent provider view; gateway Runs resolve it per scope. */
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
  /**
   * Baseline compaction configuration. Gateway-backed top-level Runs build a
   * fresh compaction with run-scoped providers and effective context window.
   */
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
 * Computes the deterministic configuration-time provider identity from a
 * resolved profile. It never consults request filters, budget, or breaker
 * health.
 */
export function providerIdentityForResolvedProfile(
  resolved: ResolvedProviderProfile,
): ProviderIdentity {
  return createProviderIdentity({
    connection: resolved.connectionName,
    adapter: resolved.adapter.id,
    model: resolved.profile.model,
    capabilities: resolved.capabilities,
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
  /**
   * Returns the trace sink for one top-level Run scope: appends additive
   * provider attempt trace records best-effort and forwards the event.
   */
  createTraceSink(
    onEvent?: (event: AgentEvent) => void,
  ): (trace: ProviderAttemptTrace) => void;
  /** Awaits every pending best-effort session write started by this session. */
  flush(): Promise<void>;
}

export function createRunSession(runtime: Runtime): RunSession {
  return new CliRunSession(runtime);
}

export interface RunScopeOptions {
  permissions?: PermissionPolicy;
  approver?: Approver;
  /** Receives one normalized trace per gateway model call in this scope. */
  onTrace?: (trace: ProviderAttemptTrace) => void;
}

/** The deterministic baseline identity for session and run persistence/resume. */
export interface RuntimeBaselineIdentity {
  readonly profileName: string;
  readonly model: string;
  readonly connectionName: string;
  readonly identity: ProviderIdentity;
}

/** The deterministic baseline identity for one top-level Run. */
export interface RuntimeRunBaseline extends RuntimeBaselineIdentity {
  readonly provider: LLMProvider;
}

/**
 * The provider scope for one top-level Run. Gateway-backed runtimes create a
 * fresh `GatewayRun` so per-role pins and run-scoped budget/trace state reset
 * at every top-level Run; legacy programmatic runtimes reuse their pre-resolved
 * providers.
 */
export interface RuntimeRunScope {
  /** Run-scoped gateway state; absent for legacy programmatic runtimes. */
  readonly gatewayRun?: GatewayRun;
  /** Execution context for this Run, including its compaction configuration. */
  readonly execution: RunExecutionContext;
  /** Compaction instance aligned to this Run's providers. */
  readonly compaction?: Compaction;
  /** Baseline profile/connection/model used for identity and execution.model. */
  readonly baseline: RuntimeRunBaseline;
}

interface RuntimeBaselineSelection {
  readonly kind: "role" | "profile";
  readonly orchestrator: ResolvedProviderProfile;
}

interface RuntimeGatewaySelection extends RuntimeBaselineSelection {
  readonly compactionContextWindow: number;
}

/**
 * Resolves the orchestrator baseline from configuration deterministically:
 * explicit profile when selected, otherwise the orchestrator role using only
 * `role.require` and configured candidate order, otherwise the fallback profile.
 */
function resolveRuntimeBaselineSelection(
  config: ProviderConfig,
  registry: ProviderAdapterRegistry,
  explicitModelProfile: string | undefined,
  fallbackProfileName?: string,
): RuntimeBaselineSelection {
  if (explicitModelProfile !== undefined) {
    return {
      kind: "profile",
      orchestrator: resolveProviderProfile(
        config,
        explicitModelProfile,
        registry,
      ),
    };
  }
  if (config.roles.orchestrator !== undefined) {
    return {
      kind: "role",
      orchestrator: resolveProviderRole(config, registry, "orchestrator"),
    };
  }
  return {
    kind: "profile",
    orchestrator:
      fallbackProfileName !== undefined
        ? resolveProviderProfile(config, fallbackProfileName, registry)
        : resolveModelProfile(config, registry),
  };
}

function gatewayBaselineIdentity(
  selection: RuntimeBaselineSelection,
): RuntimeBaselineIdentity {
  const { orchestrator } = selection;
  return {
    profileName: orchestrator.profileName,
    model: orchestrator.profile.model,
    connectionName: orchestrator.connectionName,
    identity: providerIdentityForResolvedProfile(orchestrator),
  };
}

function legacyBaselineIdentity(runtime: Runtime): RuntimeBaselineIdentity {
  const connectionName = connectionNameForRuntime(runtime);
  const model = runtime.profile.model;
  return {
    profileName: runtime.profileName,
    model,
    connectionName,
    identity: providerIdentityForRuntime(
      runtime.provider,
      connectionName,
      model,
    ),
  };
}

/**
 * Recomputes the deterministic baseline identity for resume validation.
 * Gateway-backed runtimes resolve from current configuration (roles, candidates,
 * capabilities, adapter); legacy programmatic runtimes keep their pre-resolved
 * fields. Health, budget, and request-derived filters never participate.
 */
export function resolveRuntimeBaselineIdentity(
  runtime: Runtime,
): RuntimeBaselineIdentity {
  if (runtime.modelGateway !== undefined) {
    const { config, registry } = runtime.modelGateway.factory;
    return gatewayBaselineIdentity(
      resolveRuntimeBaselineSelection(
        config,
        registry,
        runtime.explicitModelProfile,
        runtime.profileName,
      ),
    );
  }
  return legacyBaselineIdentity(runtime);
}

function resolveCompactionContextWindow(
  config: ProviderConfig,
  registry: ProviderAdapterRegistry,
  explicitModelProfile: string | undefined,
  orchestrator: ResolvedProviderProfile,
): number {
  if (
    explicitModelProfile === undefined &&
    config.roles.orchestrator !== undefined
  ) {
    return resolveRoleMinimumContextWindow(config, registry, "orchestrator");
  }
  return orchestrator.contextWindow;
}

function executionContextBase(
  runtime: Runtime,
  options: RunScopeOptions,
): Pick<
  RunExecutionContext,
  | "permissions"
  | "workspaceRoot"
  | "delegationPolicy"
  | "maxSteps"
  | "subagentBudget"
  | "approvalRules"
  | "checkpoint"
  | "approver"
> {
  return {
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
    ...(options.approver ? { approver: options.approver } : {}),
  };
}

function resolveRuntimeGatewaySelection(
  runtime: Runtime,
  gateway: ModelGateway,
): RuntimeGatewaySelection {
  const { config, registry } = gateway.factory;
  const selection = resolveRuntimeBaselineSelection(
    config,
    registry,
    runtime.explicitModelProfile,
    runtime.profileName,
  );
  return {
    ...selection,
    compactionContextWindow: resolveCompactionContextWindow(
      config,
      registry,
      runtime.explicitModelProfile,
      selection.orchestrator,
    ),
  };
}

function createLegacyRuntimeRunScope(
  runtime: Runtime,
  options: RunScopeOptions,
): RuntimeRunScope {
  const baseline = legacyBaselineIdentity(runtime);
  const execution: RunExecutionContext = {
    provider: runtime.provider,
    model: runtime.profile.model,
    ...(runtime.subagentProvider
      ? {
          subagentProvider: runtime.subagentProvider,
          subagentModel: runtime.subagentModel,
        }
      : {}),
    ...executionContextBase(runtime, options),
    ...(runtime.compaction ? { compaction: runtime.compaction } : {}),
    ...profileRequestOptions(runtime.profile),
  };
  return {
    execution,
    ...(runtime.compaction ? { compaction: runtime.compaction } : {}),
    baseline: { ...baseline, provider: runtime.provider },
  };
}

function createGatewayRuntimeRunScope(
  runtime: Runtime,
  gateway: ModelGateway,
  options: RunScopeOptions,
): RuntimeRunScope {
  // Every top-level Run owns a fresh gateway scope, budget ledger, and trace
  // sink; the validated config budget (including env aliases) applies to role,
  // explicit profile, compaction, subagent, and graph-node streaming calls.
  const gatewayRun = gateway.createRun({
    ...(runtime.config.budget !== undefined
      ? { budget: runtime.config.budget }
      : {}),
    ...(options.onTrace !== undefined ? { onTrace: options.onTrace } : {}),
  });
  const selection = resolveRuntimeGatewaySelection(runtime, gateway);
  const registry = gateway.factory.registry;
  const orchestratorProvider =
    selection.kind === "role"
      ? gatewayRun.role("orchestrator")
      : gatewayRun.profile(selection.orchestrator.profileName);

  // Preserve role resolution precedence: an explicitly configured role uses
  // its run-scoped gateway chain; otherwise existing profile fallback applies.
  // Explicit `--model`/`/model` selection swaps the orchestrator profile while
  // configured compact/subagent roles stay role-scoped (legacy precedence).
  const subagent = resolveSubagentProfile(
    runtime.config,
    registry,
    selection.orchestrator.profileName,
  );
  const subagentProvider =
    runtime.config.roles.subagent !== undefined
      ? gatewayRun.role("subagent")
      : gatewayRun.profile(subagent.profileName);
  const compact = resolveCompactionProfile(
    runtime.config,
    registry,
    selection.orchestrator.profileName,
  );
  const compactProvider =
    runtime.config.roles.compact !== undefined
      ? gatewayRun.role("compact")
      : runtime.config.roles.subagent !== undefined
        ? gatewayRun.role("subagent")
        : gatewayRun.profile(compact.profileName);

  // Candidate profile defaults are applied by the gateway per selected
  // candidate, so nothing is pre-baked into the execution or compaction.
  const compaction = new Compaction({
    provider: compactProvider,
    model: compact.profile.model,
    contextWindow: selection.compactionContextWindow,
    threshold: runtime.config.compaction.threshold,
    keepMessages: runtime.config.compaction.keepMessages,
  });
  const execution: RunExecutionContext = {
    provider: orchestratorProvider,
    model: selection.orchestrator.profile.model,
    subagentProvider,
    subagentModel: subagent.profile.model,
    ...executionContextBase(runtime, options),
    compaction,
  };
  return {
    gatewayRun,
    execution,
    compaction,
    baseline: {
      ...gatewayBaselineIdentity(selection),
      provider: orchestratorProvider,
    },
  };
}

/**
 * Builds the provider scope for one top-level Run. Gateway-backed runtimes get
 * a fresh `GatewayRun` with role/profile providers and the minimum static
 * context window for compaction; legacy runtimes keep their existing
 * pre-resolved providers and profile defaults.
 */
export function createRuntimeRunScope(
  runtime: Runtime,
  options: RunScopeOptions = {},
): RuntimeRunScope {
  if (runtime.modelGateway === undefined) {
    return createLegacyRuntimeRunScope(runtime, options);
  }
  return createGatewayRuntimeRunScope(runtime, runtime.modelGateway, options);
}

/**
 * Builds the shared execution context from the current runtime. Each call on
 * a gateway-backed runtime is a fresh top-level Run scope; delegation spreads
 * this context so child Runs keep the same provider scope. Graph resume passes
 * its recorded plan's permissions while keeping providers, model, allowance,
 * approvals, and checkpoints from the current runtime.
 */
export function createRunExecutionContext(
  runtime: Runtime,
  options: RunScopeOptions = {},
): RunExecutionContext {
  return createRuntimeRunScope(runtime, options).execution;
}

export interface GraphNodeExecutionOptions {
  approver?: Approver;
  /** Enclosing top-level Run scope; creates a fresh scope when omitted. */
  scope?: RuntimeRunScope;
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
  const scopedExecution =
    options.scope?.execution ??
    createRuntimeRunScope(runtime, {
      ...(options.approver ? { approver: options.approver } : {}),
    }).execution;
  const execution =
    options.approver !== undefined &&
    scopedExecution.approver !== options.approver
      ? { ...scopedExecution, approver: options.approver }
      : scopedExecution;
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
    const scope = createRuntimeRunScope(this.runtime, {
      ...(view.approver ? { approver: view.approver } : {}),
      onTrace: this.createTraceSink(view.onEvent),
    });

    this.recordBestEffort(() =>
      store?.recordRunStart({
        runId,
        startedAt: new Date().toISOString(),
        model: scope.baseline.model,
        profile: scope.baseline.profileName,
        permissionMode: this.runtime.config.permissions,
        provider: scope.baseline.identity,
      }),
    );

    let result: AgentRunResult;
    try {
      result = await runAgent(prompt, {
        execution: scope.execution,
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

  createTraceSink(
    onEvent?: (event: AgentEvent) => void,
  ): (trace: ProviderAttemptTrace) => void {
    const store = this.runtime.sessionStore;
    return (trace) => {
      this.recordBestEffort(() => store?.recordProviderAttemptTrace(trace));
      onEvent?.({ type: "provider_attempt_trace", trace });
    };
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

  const orchestrator = resolveRuntimeBaselineSelection(
    config,
    registry,
    options.modelProfile,
  ).orchestrator;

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
  const providerIdentity = providerIdentityForResolvedProfile(orchestrator);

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

  // Gateway-backed runs never pre-bake profile request defaults; the selected
  // candidate profile supplies them per call. Role-backed compaction uses the
  // smallest static candidate context window so any selectable candidate fits.
  const compactionWindow = resolveCompactionContextWindow(
    config,
    registry,
    options.modelProfile,
    orchestrator,
  );
  const compaction = new Compaction({
    provider: compactProvider,
    model: compactProfile.profile.model,
    contextWindow: compactionWindow,
    threshold: config.compaction.threshold,
    keepMessages: config.compaction.keepMessages,
  });
  const modelGateway = new ModelGateway(providerFactory);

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
    modelGateway,
    ...(options.modelProfile !== undefined
      ? { explicitModelProfile: options.modelProfile }
      : {}),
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
