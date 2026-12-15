import {
  type AgentEvent,
  type AgentRunResult,
  type Approver,
  acquireRunLock,
  addUsage,
  buildSystemPrompt,
  type CompactionRecord,
  createPermissionPolicy,
  DEFAULT_CONTEXT_WINDOW,
  emptyUsage,
  errorMessage,
  type LLMProvider,
  type Message,
  type ModelProfile,
  type PermissionMode,
  resolveModelProfile,
  type SessionStore,
  splitCompactedSystem,
  type Usage,
} from "@mini-agent/core";
import {
  createProviderForProfile,
  createRunSession,
  type RunSession,
  type Runtime,
} from "./runtime.js";
import {
  formatModelProfiles,
  formatPermissionMode,
  parseSlashCommand,
  SLASH_HELP,
  type SlashCommand,
} from "./slash.js";

export interface SessionContext {
  messages: Message[];
  system?: string;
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
}

export interface InteractiveSessionOptions {
  runtime: Runtime;
  /** Test seam for `/model`; defaults to building a real provider. */
  createProvider?: (profile: ModelProfile) => LLMProvider;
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
}

export interface CommandResult {
  /** True when this module or its deferred handler executed the command. */
  handled: boolean;
  /** True when a run or another command was already active. */
  ignored: boolean;
  /** System transcript lines produced by commands this module owns. */
  messages: string[];
}

export interface ExecuteCommandOptions {
  /**
   * Handles commands this slice does not own yet (`/resume` and `/compact`).
   * Ticket #34 moves them into this module.
   */
  onDeferredCommand?: (command: SlashCommand) => Promise<void>;
}

export interface SubmitOptions
  extends InteractiveRunView,
    ExecuteCommandOptions {}

export type SubmitResult =
  | { kind: "ignored" }
  | { kind: "command"; command: SlashCommand; messages: string[] }
  | { kind: "run"; prompt: string; result: AgentRunResult };

/**
 * The interactive Session. It owns Session context, the active orchestrator
 * profile, permission mode, usage, status, and Run submission. Adapters submit
 * input and approvals and render the snapshot; they never mutate the runtime
 * for the commands this module owns.
 *
 * `/resume` and `/compact` stay with the adapter until ticket #34. The
 * `replaceSession`, `recordCompaction`, `setStatus`, and `addUsage` methods are
 * the transitional seam for those commands.
 */
export interface InteractiveSession {
  snapshot(): SessionSnapshot;
  subscribe(listener: (snapshot: SessionSnapshot) => void): () => void;
  context(): SessionContext;
  initialMessages(): Message[];
  submit(input: string, options: SubmitOptions): Promise<SubmitResult>;
  run(prompt: string, view: InteractiveRunView): Promise<AgentRunResult>;
  executeCommand(
    command: SlashCommand,
    options?: ExecuteCommandOptions,
  ): Promise<CommandResult>;
  flush(): Promise<void>;
  replaceSession(state: ReplaceSessionState): void;
  recordCompaction(record: CompactionRecord): Promise<void>;
  setStatus(status: string): void;
  addUsage(usage: Usage): void;
}

export interface ReplaceSessionState {
  context: SessionContext;
  initialSystem?: string;
  sessionStore?: SessionStore;
  sessionId?: string;
  usage?: Usage;
}

export function createInteractiveSession(
  options: InteractiveSessionOptions,
): InteractiveSession {
  return new CliInteractiveSession(options);
}

class CliInteractiveSession implements InteractiveSession {
  private readonly runtime: Runtime;
  private readonly createProvider: (profile: ModelProfile) => LLMProvider;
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

  constructor(options: InteractiveSessionOptions) {
    this.runtime = options.runtime;
    this.createProvider =
      options.createProvider ??
      ((profile) => createProviderForProfile(profile));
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

  initialMessages(): Message[] {
    return this.runtime.initialMessages ?? [];
  }

  async submit(input: string, options: SubmitOptions): Promise<SubmitResult> {
    const prompt = input.trim();
    if (prompt === "" || this.running || this.commandBusy) {
      return { kind: "ignored" };
    }

    const command = parseSlashCommand(prompt);
    if (command) {
      const result = await this.executeCommand(command, options);
      return { kind: "command", command, messages: result.messages };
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
    options: ExecuteCommandOptions = {},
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
            messages: this.switchModel(command),
          };
        }
        case "permissions": {
          return {
            handled: true,
            ignored: false,
            messages: await this.switchPermissions(command),
          };
        }
        case "resume":
        case "compact": {
          if (!options.onDeferredCommand) {
            return { handled: false, ignored: false, messages: [] };
          }
          await options.onDeferredCommand(command);
          return { handled: true, ignored: false, messages: [] };
        }
      }
    } finally {
      this.commandBusy = false;
      this.notify();
    }
  }

  async flush(): Promise<void> {
    await this.runSession.flush();
  }

  replaceSession(state: ReplaceSessionState): void {
    this.contextState = state.context;
    if (state.initialSystem !== undefined) {
      this.runtime.initialSystem = state.initialSystem;
    }
    if (state.sessionStore !== undefined) {
      this.runtime.sessionStore = state.sessionStore;
      this.sessionIdState = state.sessionId ?? state.sessionStore.id;
    } else if (state.sessionId !== undefined) {
      this.sessionIdState = state.sessionId;
    }
    if (state.usage !== undefined) {
      this.usageState = state.usage;
    }
    this.notify();
  }

  async recordCompaction(record: CompactionRecord): Promise<void> {
    await this.runSession.recordCompaction(record);
  }

  setStatus(status: string): void {
    this.statusState = status;
    this.notify();
  }

  addUsage(usage: Usage): void {
    this.usageState = addUsage(this.usageState, usage);
    this.notify();
  }

  private switchModel(command: SlashCommand): string[] {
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
      const resolved = resolveModelProfile(this.runtime.config, requested);
      const provider = this.createProvider(resolved.profile);
      const nextCompaction = this.runtime.compaction?.withContextWindow(
        resolved.profile.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      );

      this.runtime.profileName = resolved.profileName;
      this.runtime.profile = resolved.profile;
      this.runtime.provider = provider;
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
