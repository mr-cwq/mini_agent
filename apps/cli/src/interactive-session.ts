import { readFile } from "node:fs/promises";
import {
  type AgentEvent,
  type AgentRunResult,
  type Approver,
  acquireRunLock,
  addUsage,
  buildSystemPrompt,
  type Compaction,
  composeCompactedSystem,
  createPermissionPolicy,
  emptyUsage,
  errorMessage,
  keepBoundary,
  type LLMProvider,
  listRecentSessions,
  type Message,
  type PermissionMode,
  planIdsInRecords,
  type ReconstructedGraph,
  reconstructGraph,
  SessionStore,
  scanDelegationRecords,
  splitCompactedSystem,
  type Usage,
} from "@mini-agent/core";
import {
  createDefaultProviderRegistry,
  type ModelProfile,
  resolveModelProfile,
} from "@mini-agent/providers";
import {
  GraphResumeCommandError,
  type GraphResumeFailureCode,
  resumeSessionGraph,
} from "./graph-resume-core.js";
import { renderGraphShowText } from "./graph-show-text.js";
import {
  createRunSession,
  createRuntimeProviderFactory,
  createRuntimeRunScope,
  type RunSession,
  type Runtime,
  resolveRuntimeBaselineIdentity,
} from "./runtime.js";
import {
  formatModelProfiles,
  formatPermissionMode,
  formatRecentSessions,
  GRAPH_HELP,
  parseGraphSlashCommand,
  parseSlashCommand,
  SLASH_HELP,
  type SlashCommand,
  unquoteArgument,
} from "./slash.js";

export interface SessionContext {
  messages: Message[];
  system?: string;
}

/** Graphs reconstructed from the active persisted session's records. */
export interface SessionGraphScan {
  graphs: ReconstructedGraph[];
  warnings: string[];
}

export function sessionContextAfterRun(
  previous: SessionContext,
  result: AgentRunResult,
): SessionContext {
  return result.reason === "completed"
    ? { messages: result.messages, system: result.system ?? previous.system }
    : previous;
}

/**
 * Rebuilds the prompt for a new permission mode while keeping any compaction
 * summary that the active session context already carries.
 */
export function replaceSystemPromptBase(
  activeSystem: string | undefined,
  nextBase: string,
): string {
  const { summary } = splitCompactedSystem(activeSystem);
  return summary === undefined
    ? nextBase
    : [nextBase, summary].filter((section) => section !== "").join("\n\n");
}

/**
 * The single source for what the status bar displays. Profile, permission
 * mode, usage, session, and run status all come from the interactive Session.
 */
export interface SessionSnapshot {
  sessionId?: string;
  profileName: string;
  profile: ModelProfile;
  mode: PermissionMode;
  usage: Usage;
  status: string;
  running: boolean;
  commandBusy: boolean;
  /** True while `/graph resume` owns the active operation. */
  resumingGraph: boolean;
}

export interface InteractiveSessionOptions {
  runtime: Runtime;
  /** Test seam for `/model`; defaults to the runtime's execution pipeline. */
  createProvider?: (
    profile: ModelProfile,
    profileName: string,
  ) => LLMProvider | Promise<LLMProvider>;
  /** Test seam for the CLI Run interface; defaults to the runtime recorder. */
  runSession?: RunSession;
}

/** The view inputs an adapter supplies for one prompt. */
export interface InteractiveRunView {
  signal: AbortSignal;
  approver?: Approver;
  /** Observes agent events for rendering; never records them. */
  onEvent?: (event: AgentEvent) => void;
  /** Receives lines the adapter should show as system text. */
  onSystemMessage?: (text: string) => void;
  /** Called once a prompt will start a run, before the provider is asked. */
  onRunStart?: (prompt: string) => void;
  /** Called before a resumed graph emits events so views can seed state. */
  onGraphReconstruction?: (graph: ReconstructedGraph) => void;
}

export interface CommandResult {
  /** True when this module executed the command. */
  handled: boolean;
  /** True when a run or another command was already active. */
  ignored: boolean;
  /** System transcript lines produced by the command. */
  messages: string[];
  /** True when the adapter should rebuild the visible transcript. */
  rebuildTranscript?: boolean;
}

export type SubmitResult =
  | { kind: "ignored" }
  | {
      kind: "command";
      command: SlashCommand;
      messages: string[];
      rebuildTranscript: boolean;
    }
  | { kind: "run"; prompt: string; result: AgentRunResult };

/**
 * The interactive Session. It owns Session context, the active orchestrator
 * profile, permission mode, usage, status, all five slash commands, and Run
 * submission. Adapters submit input and approvals and render the snapshot; they
 * never mutate the runtime for the commands this module owns.
 */
export interface InteractiveSession {
  snapshot(): SessionSnapshot;
  subscribe(listener: (snapshot: SessionSnapshot) => void): () => void;
  context(): SessionContext;
  submit(input: string, options: InteractiveRunView): Promise<SubmitResult>;
  run(prompt: string, view: InteractiveRunView): Promise<AgentRunResult>;
  executeCommand(
    command: SlashCommand,
    view?: InteractiveRunView,
  ): Promise<CommandResult>;
  scanGraphs(): Promise<SessionGraphScan>;
  flush(): Promise<void>;
}

export function createInteractiveSession(
  options: InteractiveSessionOptions,
): InteractiveSession {
  return new CliInteractiveSession(options);
}

class CliInteractiveSession implements InteractiveSession {
  private readonly runtime: Runtime;
  private readonly createProvider: (
    profile: ModelProfile,
    profileName: string,
  ) => LLMProvider | Promise<LLMProvider>;
  private readonly runSession: RunSession;
  private readonly listeners = new Set<(snapshot: SessionSnapshot) => void>();

  private contextState: SessionContext;
  private profileNameState: string;
  private profileState: ModelProfile;
  private modeState: PermissionMode;
  private usageState: Usage;
  private statusState = "ready";
  private sessionIdState: string | undefined;
  private running = false;
  private commandBusy = false;
  private resumingGraph = false;

  constructor(options: InteractiveSessionOptions) {
    this.runtime = options.runtime;
    this.createProvider =
      options.createProvider ?? createRuntimeProviderFactory(options.runtime);
    this.runSession = options.runSession ?? createRunSession(options.runtime);
    this.contextState = {
      messages: options.runtime.initialMessages ?? [],
      system: options.runtime.initialSystem ?? options.runtime.system,
    };
    this.profileNameState = options.runtime.profileName;
    this.profileState = options.runtime.profile;
    this.modeState = options.runtime.config.permissions;
    this.usageState = emptyUsage();
    this.sessionIdState = options.runtime.sessionStore?.id;
  }

  snapshot(): SessionSnapshot {
    return {
      ...(this.sessionIdState === undefined
        ? {}
        : { sessionId: this.sessionIdState }),
      profileName: this.profileNameState,
      profile: this.profileState,
      mode: this.modeState,
      usage: this.usageState,
      status: this.statusState,
      running: this.running,
      commandBusy: this.commandBusy,
      resumingGraph: this.resumingGraph,
    };
  }

  subscribe(listener: (snapshot: SessionSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  context(): SessionContext {
    return this.contextState;
  }

  async submit(
    input: string,
    options: InteractiveRunView,
  ): Promise<SubmitResult> {
    const prompt = input.trim();
    if (prompt === "" || this.running || this.commandBusy) {
      return { kind: "ignored" };
    }

    const command = parseSlashCommand(prompt);
    if (command) {
      const result = await this.executeCommand(command, options);
      return result.handled
        ? {
            kind: "command",
            command,
            messages: result.messages,
            rebuildTranscript: result.rebuildTranscript === true,
          }
        : { kind: "ignored" };
    }

    options.onRunStart?.(prompt);
    const result = await this.run(prompt, options);
    return { kind: "run", prompt, result };
  }

  async run(prompt: string, view: InteractiveRunView): Promise<AgentRunResult> {
    if (this.running || this.commandBusy) {
      throw new Error("The interactive session is busy.");
    }

    this.running = true;
    this.statusState = "running";
    this.usageState = emptyUsage();
    this.notify();

    let runLock: Awaited<ReturnType<typeof acquireRunLock>> | undefined;
    try {
      runLock =
        this.runtime.config.permissions === "plan"
          ? undefined
          : await acquireRunLock(this.runtime.cwd);

      if (runLock?.warning) {
        view.onSystemMessage?.(runLock.warning);
      }

      const result = await this.runSession.run(prompt, {
        signal: view.signal,
        initialMessages: this.contextState.messages,
        system: this.contextState.system,
        ...(view.approver ? { approver: view.approver } : {}),
        onEvent: (event) => {
          if (event.type === "usage") {
            this.usageState = addUsage(this.usageState, event.usage);
            this.notify();
          } else if (event.type === "done") {
            this.statusState = event.reason;
            this.notify();
          }
          view.onEvent?.(event);
        },
      });

      this.contextState = sessionContextAfterRun(this.contextState, result);
      this.statusState = result.reason;
      this.notify();
      return result;
    } catch (error) {
      this.statusState = "error";
      this.notify();
      throw error;
    } finally {
      await runLock?.release();
      this.running = false;
      this.notify();
    }
  }

  async executeCommand(
    command: SlashCommand,
    view?: InteractiveRunView,
  ): Promise<CommandResult> {
    if (this.running || this.commandBusy) {
      return { handled: false, ignored: true, messages: [] };
    }

    this.commandBusy = true;
    this.notify();
    try {
      switch (command.name) {
        case "help": {
          return { handled: true, ignored: false, messages: [SLASH_HELP] };
        }
        case "unknown": {
          const label = command.command === "" ? "/" : `/${command.command}`;
          return {
            handled: true,
            ignored: false,
            messages: [`Unknown command ${label}.\n${SLASH_HELP}`],
          };
        }
        case "model": {
          return {
            handled: true,
            ignored: false,
            messages: await this.switchModel(command),
          };
        }
        case "permissions": {
          return {
            handled: true,
            ignored: false,
            messages: await this.switchPermissions(command),
          };
        }
        case "resume": {
          return await this.resume(command);
        }
        case "compact": {
          return await this.compact(view);
        }
        case "graph": {
          return await this.graph(command, view);
        }
      }
    } finally {
      this.commandBusy = false;
      this.notify();
    }
  }

  async scanGraphs(): Promise<SessionGraphScan> {
    const active = await this.readActiveScan();
    if (active === undefined) {
      return { graphs: [], warnings: [] };
    }
    const { scan } = active;
    const planIds = planIdsInRecords(scan.records).sort((left, right) =>
      left.localeCompare(right),
    );
    return {
      graphs: planIds.map((planId) => reconstructGraph(scan.records, planId)),
      warnings: [...scan.warnings],
    };
  }

  /** Reads and tolerantly scans the active session once for `/graph` views. */
  private async readActiveScan(): Promise<
    | {
        store: SessionStore;
        scan: ReturnType<typeof scanDelegationRecords>;
      }
    | undefined
  > {
    const store = this.runtime.sessionStore;
    if (store === undefined) {
      return undefined;
    }
    const scan = scanDelegationRecords(await readFile(store.path, "utf8"));
    return { store, scan };
  }

  async flush(): Promise<void> {
    await this.runSession.flush();
  }

  /**
   * Loads a recent Session by id, id prefix, or path and makes it the current
   * context. The recorder is rebound so later runs append to the loaded file.
   */
  private async resume(command: SlashCommand): Promise<CommandResult> {
    const reference = unquoteArgument(command.argument);
    if (reference === "") {
      try {
        const sessions = await listRecentSessions(
          this.runtime.sessionDirectory,
          10,
        );
        return {
          handled: true,
          ignored: false,
          messages: [formatRecentSessions(sessions)],
        };
      } catch (error) {
        return {
          handled: true,
          ignored: false,
          messages: [`resume: ${errorMessage(error)}`],
        };
      }
    }

    try {
      const baseline = resolveRuntimeBaselineIdentity(this.runtime);
      const loaded = await SessionStore.load(
        this.runtime.sessionDirectory,
        reference,
        {
          cwd: this.runtime.cwd,
          workspaceRoot: this.runtime.cwd,
          model: baseline.model,
          profile: baseline.profileName,
          provider: baseline.identity,
        },
      );
      const nextSystem = loaded.compactionSummary
        ? composeCompactedSystem(this.runtime.system, loaded.compactionSummary)
        : this.runtime.system;

      this.contextState = {
        messages: loaded.messages,
        system: nextSystem,
      };
      this.runtime.initialSystem = nextSystem;
      this.runtime.initialMessages = loaded.messages;
      this.runtime.sessionStore = loaded.store;
      this.sessionIdState = loaded.id;
      this.usageState = loaded.usage;

      return {
        handled: true,
        ignored: false,
        rebuildTranscript: true,
        messages: [
          `resumed session ${loaded.id.slice(0, 8)} (${loaded.messages.length} message(s)).`,
          ...loaded.warnings.map((warning) => `resume warning: ${warning}`),
        ],
      };
    } catch (error) {
      return {
        handled: true,
        ignored: false,
        messages: [`resume: ${errorMessage(error)}`],
      };
    }
  }

  /**
   * Compacts the current context, records the event, and replaces the context
   * with the summary and kept messages. Reports empty and failed cases without
   * changing the context.
   */
  private async compact(view?: InteractiveRunView): Promise<CommandResult> {
    // A standalone `/compact` is its own top-level Run scope. Legacy runtimes
    // receive their prebuilt compaction; gateway runtimes get a fresh scope
    // with compact-role providers and the active view's trace sink.
    const onTrace = this.runSession.createTraceSink(view?.onEvent);
    let compaction: Compaction | undefined;
    try {
      compaction = createRuntimeRunScope(this.runtime, { onTrace }).compaction;
    } catch (error) {
      return {
        handled: true,
        ignored: false,
        messages: [`compact failed: ${errorMessage(error)}`],
      };
    }
    const messages = this.contextState.messages;
    if (!compaction || keepBoundary(messages, compaction.keepMessages) <= 0) {
      return {
        handled: true,
        ignored: false,
        messages: ["compact: nothing to compact."],
      };
    }

    this.statusState = "compacting";
    this.notify();
    const controller = new AbortController();
    try {
      const result = await compaction.compact({
        messages,
        system: this.contextState.system,
        signal: controller.signal,
      });
      await this.runSession.recordCompaction({
        summary: result.summary,
        coveredCount: result.coveredCount,
        keptMessages: result.keptMessages,
      });
      const nextSystem = composeCompactedSystem(
        this.runtime.system,
        result.summary,
      );
      this.contextState = {
        messages: result.keptMessages,
        system: nextSystem,
      };
      this.runtime.initialSystem = nextSystem;
      this.usageState = addUsage(this.usageState, result.usage);
      this.statusState = "ready";
      this.notify();
      return {
        handled: true,
        ignored: false,
        messages: [
          `compact: summarized ${result.coveredCount} message(s), kept ${result.keptMessages.length}; in ${result.usage.inputTokens} out ${result.usage.outputTokens} tokens.`,
        ],
      };
    } catch (error) {
      this.statusState = "ready";
      this.notify();
      return {
        handled: true,
        ignored: false,
        messages: [`compact failed: ${errorMessage(error)}`],
      };
    } finally {
      await this.runSession.flush();
    }
  }

  private async graph(
    command: SlashCommand,
    view?: InteractiveRunView,
  ): Promise<CommandResult> {
    const action = parseGraphSlashCommand(command.args);
    switch (action.action) {
      case "help": {
        return { handled: true, ignored: false, messages: [GRAPH_HELP] };
      }
      case "invalid": {
        return { handled: true, ignored: false, messages: [action.message] };
      }
      case "list": {
        return await this.graphList();
      }
      case "show": {
        return await this.graphShow(action.planId);
      }
      case "resume": {
        return await this.graphResume(action.planId, action.cancel, view);
      }
    }
  }

  private async graphList(): Promise<CommandResult> {
    const store = this.runtime.sessionStore;
    if (!store) {
      return noActiveSessionResult();
    }
    try {
      const scan = await this.scanGraphs();
      const lines: string[] = [];
      for (const warning of scan.warnings) {
        lines.push(`graph warning: ${warning}`);
      }
      if (scan.graphs.length === 0) {
        lines.push("No delegation plans in the active session.");
      } else {
        lines.push("Delegation graphs:");
        for (const graph of scan.graphs) {
          const reason =
            graph.reason !== undefined ? ` reason=${graph.reason}` : "";
          lines.push(
            `  ${graph.planId} status=${graph.status} attempt=${graph.graphAttempt} resumable=${graph.resumable ? "yes" : "no"} action=${graph.resumeAction}${reason}`,
          );
        }
      }
      return { handled: true, ignored: false, messages: [lines.join("\n")] };
    } catch (error) {
      return {
        handled: true,
        ignored: false,
        messages: [`graph list: ${errorMessage(error)}`],
      };
    }
  }

  private async graphShow(planId: string): Promise<CommandResult> {
    try {
      const active = await this.readActiveScan();
      if (active === undefined) {
        return noActiveSessionResult();
      }
      const reconstructed = reconstructGraph(active.scan.records, planId, {
        warnings: active.scan.warnings,
      });
      return {
        handled: true,
        ignored: false,
        messages: [renderGraphShowText(reconstructed).trimEnd()],
      };
    } catch (error) {
      return {
        handled: true,
        ignored: false,
        messages: [`graph show: ${errorMessage(error)}`],
      };
    }
  }

  private async graphResume(
    planId: string,
    cancel: boolean,
    view?: InteractiveRunView,
  ): Promise<CommandResult> {
    const store = this.runtime.sessionStore;
    if (!store) {
      return graphResumeFailure(
        "session_not_durable",
        planId,
        "No active persisted session.",
      );
    }

    this.running = true;
    this.resumingGraph = true;
    this.statusState = "resuming graph";
    this.notify();
    const warnings: string[] = [];
    const signal = view?.signal ?? new AbortController().signal;
    try {
      const { result } = await resumeSessionGraph({
        runtime: this.runtime,
        store,
        planId,
        verifySession: true,
        ...(cancel ? { cancel: true } : {}),
        signal,
        ...(view?.approver ? { approver: view.approver } : {}),
        emit: (event) => view?.onEvent?.(event),
        ...(view?.onGraphReconstruction
          ? { onGraphReconstruction: view.onGraphReconstruction }
          : {}),
        onWarning: (warning) => {
          warnings.push(warning);
        },
      });

      this.statusState = result.status;
      const resultWarnings = (result.warnings ?? []).filter(
        (warning) => !warnings.includes(warning),
      );
      return {
        handled: true,
        ignored: false,
        messages: [
          ...warnings.map((warning) => `graph warning: ${warning}`),
          ...resultWarnings.map((warning) => `graph warning: ${warning}`),
          result.summary,
        ],
      };
    } catch (error) {
      this.statusState = "ready";
      if (error instanceof GraphResumeCommandError) {
        return graphResumeFailure(error.code, planId, error.message);
      }
      return {
        handled: true,
        ignored: false,
        messages: [`graph resume failed: ${errorMessage(error)}`],
      };
    } finally {
      this.resumingGraph = false;
      this.running = false;
      this.notify();
    }
  }

  private async switchModel(command: SlashCommand): Promise<string[]> {
    if (command.args.length === 0) {
      return [
        formatModelProfiles(
          Object.keys(this.runtime.config.models),
          this.profileNameState,
        ),
      ];
    }

    const requested = command.args[0] ?? "";
    try {
      const resolved = resolveModelProfile(
        this.runtime.config,
        this.runtime.registry ?? createDefaultProviderRegistry(),
        requested,
      );
      const provider = await this.createProvider(
        resolved.profile,
        resolved.profileName,
      );
      const nextCompaction = this.runtime.compaction?.withContextWindow(
        resolved.contextWindow,
      );

      this.runtime.profileName = resolved.profileName;
      this.runtime.profile = resolved.profile;
      this.runtime.connectionName = resolved.connectionName;
      this.runtime.provider = provider;
      if (this.runtime.modelGateway !== undefined) {
        // Explicit profile selection: subsequent top-level Runs use a
        // no-fallback, no-pin profile provider with this profile's window.
        this.runtime.explicitModelProfile = resolved.profileName;
      }
      if (nextCompaction) {
        this.runtime.compaction = nextCompaction;
      }
      this.profileNameState = resolved.profileName;
      this.profileState = resolved.profile;
      return [`model: ${resolved.profileName} (${resolved.profile.model}).`];
    } catch (error) {
      return [`model: ${errorMessage(error)}`];
    }
  }

  private async switchPermissions(command: SlashCommand): Promise<string[]> {
    if (command.args.length === 0) {
      return [formatPermissionMode(this.modeState)];
    }

    const requested = (command.args[0] ?? "").toLowerCase();
    if (requested !== "plan" && requested !== "ask" && requested !== "auto") {
      return [
        `permissions: unknown mode "${command.args[0] ?? ""}". ${formatPermissionMode(this.modeState)}`,
      ];
    }

    try {
      const nextMode: PermissionMode = requested;
      const baseSystem = await buildSystemPrompt({
        workspaceRoot: this.runtime.cwd,
        permissionMode: nextMode,
      });
      const nextSystem = replaceSystemPromptBase(
        this.contextState.system,
        baseSystem,
      );

      this.runtime.permissions = createPermissionPolicy({ mode: nextMode });
      this.runtime.config.permissions = nextMode;
      this.runtime.system = nextSystem;
      this.runtime.initialSystem = nextSystem;
      this.contextState = {
        ...this.contextState,
        system: nextSystem,
      };
      this.modeState = nextMode;
      return [`permissions: ${nextMode}.`];
    } catch (error) {
      return [`permissions: ${errorMessage(error)}`];
    }
  }

  private notify(): void {
    const snapshot = this.snapshot();
    for (const listener of [...this.listeners]) {
      listener(snapshot);
    }
  }
}

function noActiveSessionResult(): CommandResult {
  return {
    handled: true,
    ignored: false,
    messages: ["graph: no active persisted session."],
  };
}

function graphResumeFailure(
  code: GraphResumeFailureCode,
  planId: string,
  message: string,
): CommandResult {
  return {
    handled: true,
    ignored: false,
    messages: [`graph resume failed: ${code}: ${planId}: ${message}`],
  };
}
