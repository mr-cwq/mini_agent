import {
  type AgentEvent,
  type AgentRunResult,
  type ApprovalDecision,
  type ApprovalRequest,
  type Approver,
  acquireRunLock,
  addUsage,
  buildSystemPrompt,
  composeCompactedSystem,
  createPermissionPolicy,
  DEFAULT_CONTEXT_WINDOW,
  describeApprovalAttribution,
  describeApprovalPreview,
  emptyUsage,
  errorMessage,
  keepBoundary,
  type LLMProvider,
  listRecentSessions,
  type Message,
  type ModelProfile,
  type PermissionMode,
  resolveModelProfile,
  SessionStore,
  splitCompactedSystem,
  type TodoItem,
  type Usage,
} from "@mini-agent/core";
import { Box, render, Static, Text, useApp, useInput } from "ink";
import type React from "react";
import { useRef, useState } from "react";
import {
  createProviderForProfile,
  type Runtime,
  runWithRuntime,
} from "./runtime.js";
import {
  formatModelProfiles,
  formatPermissionMode,
  formatRecentSessions,
  parseSlashCommand,
  SLASH_HELP,
  type SlashCommand,
  unquoteArgument,
} from "./slash.js";

export interface TranscriptEntry {
  id: number;
  kind: "user" | "assistant" | "tool" | "system" | "subagent";
  text: string;
}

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

export function transcriptEntriesFromMessages(
  messages: Message[],
): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  let id = 1;

  for (const message of messages) {
    if (message.role === "user") {
      const text = message.parts
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("");
      if (text !== "") {
        entries.push({ id: id++, kind: "user", text });
      }
      continue;
    }

    if (message.role === "assistant") {
      for (const part of message.parts) {
        if (part.type === "text" && part.text !== "") {
          entries.push({ id: id++, kind: "assistant", text: part.text });
        } else if (part.type === "tool_call") {
          entries.push({ id: id++, kind: "tool", text: `▸ ${part.name}` });
        }
      }
      continue;
    }

    for (const part of message.parts) {
      if (part.type === "tool_result") {
        const detail = firstLine(part.content);
        entries.push({
          id: id++,
          kind: "tool",
          text: `↳ ${part.isError ? "error" : "ok"}${
            detail ? ` — ${detail}` : ""
          }`,
        });
      }
    }
  }

  return entries;
}

export async function startTui(runtime: Runtime): Promise<void> {
  const instance = render(<App runtime={runtime} />, {
    exitOnCtrlC: false,
  });
  await instance.waitUntilExit();
}

export function approvalDecisionForKey(
  input: string,
): ApprovalDecision | undefined {
  switch (input.toLowerCase()) {
    case "a": {
      return { scope: "once" };
    }
    case "s": {
      return { scope: "session" };
    }
    case "p": {
      return { scope: "workspace" };
    }
    case "d": {
      return { scope: "deny" };
    }
    default: {
      return undefined;
    }
  }
}

export interface AppProps {
  runtime: Runtime;
  /** Test seam for `/model`; defaults to building a real provider. */
  createProvider?: (profile: ModelProfile) => LLMProvider;
}

export function App({
  runtime,
  createProvider = createProviderForProfile,
}: AppProps): React.ReactElement {
  const { exit } = useApp();
  const initialMessages = runtime.initialMessages ?? [];
  const [entries, setEntries] = useState<TranscriptEntry[]>(() =>
    transcriptEntriesFromMessages(initialMessages),
  );
  const [input, setInput] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const [running, setRunning] = useState(false);
  const [todos, setTodos] = useState<TodoItem[]>([]);
  const [usage, setUsage] = useState<Usage>(emptyUsage);
  const [approval, setApproval] = useState<ApprovalRequest | null>(null);
  const [status, setStatus] = useState("ready");
  const [profileName, setProfileName] = useState(runtime.profileName);
  const [activeProfile, setActiveProfile] = useState<ModelProfile>(
    runtime.profile,
  );
  const [mode, setMode] = useState<PermissionMode>(runtime.config.permissions);
  const [sessionId, setSessionId] = useState<string | undefined>(
    runtime.sessionStore?.id,
  );

  const nextId = useRef(entries.length + 1);
  const approvalResolver = useRef<
    ((decision: ApprovalDecision) => void) | null
  >(null);
  const abortRef = useRef<AbortController | null>(null);
  const runningRef = useRef(false);
  const commandBusyRef = useRef(false);
  const exitingRef = useRef(false);
  const pendingWrites = useRef<Promise<void>[]>([]);
  const sessionContext = useRef<SessionContext>({
    messages: initialMessages,
    system: runtime.initialSystem ?? runtime.system,
  });
  const runDone = useRef<Promise<void> | null>(null);

  const append = (kind: TranscriptEntry["kind"], text: string): void => {
    setEntries((previous) => [
      ...previous,
      { id: nextId.current++, kind, text },
    ]);
  };

  const appendAssistant = (text: string): void => {
    setEntries((previous) => {
      const last = previous.at(-1);
      if (last?.kind === "assistant") {
        return [...previous.slice(0, -1), { ...last, text: last.text + text }];
      }
      return [...previous, { id: nextId.current++, kind: "assistant", text }];
    });
  };

  const record = (write: Promise<void> | undefined): void => {
    if (write) {
      pendingWrites.current.push(write);
    }
  };

  const handleEvent = (event: AgentEvent): void => {
    switch (event.type) {
      case "text_delta": {
        appendAssistant(event.text);
        break;
      }
      case "tool_call_start": {
        append("tool", `▸ ${event.name}`);
        break;
      }
      case "tool_result": {
        const detail = firstLine(event.content);
        append(
          "tool",
          `↳ ${event.name}: ${event.isError ? "error" : "ok"}${
            detail ? ` — ${detail}` : ""
          }`,
        );
        break;
      }
      case "approval_resolved": {
        const scope =
          event.resolution.outcome === "allowed"
            ? ` (${event.resolution.scope})`
            : "";
        append("system", `approval: ${event.resolution.outcome}${scope}`);
        break;
      }
      case "todo_updated": {
        setTodos(event.todos);
        break;
      }
      case "checkpoint_created": {
        const outcome = event.outcome;
        append(
          "system",
          outcome.complete
            ? `checkpoint: ${outcome.checkpointId ?? "created"}`
            : `checkpoint incomplete: ${outcome.reason ?? "unknown"}`,
        );
        break;
      }
      case "usage": {
        setUsage((previous) => addUsage(previous, event.usage));
        break;
      }
      case "subagent_event": {
        append("subagent", subagentEventLine(event));
        break;
      }
      case "error": {
        append("system", `error: ${errorMessage(event.error)}`);
        break;
      }
      case "done": {
        setStatus(event.reason);
        break;
      }
      default: {
        break;
      }
    }
  };

  const executeCommand = async (command: SlashCommand): Promise<void> => {
    switch (command.name) {
      case "help": {
        append("system", SLASH_HELP);
        return;
      }
      case "unknown": {
        const label = command.command === "" ? "/" : `/${command.command}`;
        append("system", `Unknown command ${label}.\n${SLASH_HELP}`);
        return;
      }
      case "model": {
        if (command.args.length === 0) {
          append(
            "system",
            formatModelProfiles(
              Object.keys(runtime.config.models),
              profileName,
            ),
          );
          return;
        }

        const requested = command.args[0] ?? "";
        try {
          const resolved = resolveModelProfile(runtime.config, requested);
          const provider = createProvider(resolved.profile);
          const nextCompaction = runtime.compaction?.withContextWindow(
            resolved.profile.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
          );
          runtime.profileName = resolved.profileName;
          runtime.profile = resolved.profile;
          runtime.provider = provider;
          if (nextCompaction) {
            runtime.compaction = nextCompaction;
          }
          setProfileName(resolved.profileName);
          setActiveProfile(resolved.profile);
          append(
            "system",
            `model: ${resolved.profileName} (${resolved.profile.model}).`,
          );
        } catch (error) {
          append("system", `model: ${errorMessage(error)}`);
        }
        return;
      }
      case "permissions": {
        if (command.args.length === 0) {
          append("system", formatPermissionMode(mode));
          return;
        }

        const requested = (command.args[0] ?? "").toLowerCase();
        if (
          requested !== "plan" &&
          requested !== "ask" &&
          requested !== "auto"
        ) {
          append(
            "system",
            `permissions: unknown mode "${command.args[0] ?? ""}". ${formatPermissionMode(mode)}`,
          );
          return;
        }

        try {
          const nextMode: PermissionMode = requested;
          const baseSystem = await buildSystemPrompt({
            workspaceRoot: runtime.cwd,
            permissionMode: nextMode,
          });
          const nextSystem = replaceSystemPromptBase(
            sessionContext.current.system,
            baseSystem,
          );
          runtime.permissions = createPermissionPolicy({ mode: nextMode });
          runtime.config.permissions = nextMode;
          runtime.system = nextSystem;
          runtime.initialSystem = nextSystem;
          sessionContext.current = {
            ...sessionContext.current,
            system: nextSystem,
          };
          setMode(nextMode);
          append("system", `permissions: ${nextMode}.`);
        } catch (error) {
          append("system", `permissions: ${errorMessage(error)}`);
        }
        return;
      }
      case "resume": {
        const reference = unquoteArgument(command.argument);
        if (reference === "") {
          try {
            const sessions = await listRecentSessions(
              runtime.sessionDirectory,
              10,
            );
            append("system", formatRecentSessions(sessions));
          } catch (error) {
            append("system", `resume: ${errorMessage(error)}`);
          }
          return;
        }

        try {
          const loaded = await SessionStore.load(
            runtime.sessionDirectory,
            reference,
            {
              cwd: runtime.cwd,
              workspaceRoot: runtime.cwd,
              model: runtime.profile.model,
              profile: runtime.profileName,
            },
          );
          const nextSystem = loaded.compactionSummary
            ? composeCompactedSystem(runtime.system, loaded.compactionSummary)
            : runtime.system;
          const nextEntries = transcriptEntriesFromMessages(loaded.messages);

          sessionContext.current = {
            messages: loaded.messages,
            system: nextSystem,
          };
          runtime.initialSystem = nextSystem;
          runtime.sessionStore = loaded.store;
          nextId.current = nextEntries.length + 1;
          setEntries(nextEntries);
          setSessionId(loaded.id);
          setUsage(loaded.usage);
          append(
            "system",
            `resumed session ${loaded.id.slice(0, 8)} (${loaded.messages.length} message(s)).`,
          );
          for (const warning of loaded.warnings) {
            append("system", `resume warning: ${warning}`);
          }
        } catch (error) {
          append("system", `resume: ${errorMessage(error)}`);
        }
        return;
      }
      case "compact": {
        const compaction = runtime.compaction;
        const messages = sessionContext.current.messages;
        if (
          !compaction ||
          keepBoundary(messages, compaction.keepMessages) <= 0
        ) {
          append("system", "compact: nothing to compact.");
          return;
        }

        setStatus("compacting");
        const controller = new AbortController();
        try {
          const result = await compaction.compact({
            messages,
            system: sessionContext.current.system,
            signal: controller.signal,
          });
          await runtime.sessionStore?.recordCompaction({
            summary: result.summary,
            coveredCount: result.coveredCount,
            keptMessages: result.keptMessages,
          });
          const nextSystem = composeCompactedSystem(
            runtime.system,
            result.summary,
          );
          sessionContext.current = {
            messages: result.keptMessages,
            system: nextSystem,
          };
          runtime.initialSystem = nextSystem;
          setUsage((previous) => addUsage(previous, result.usage));
          setStatus("ready");
          append(
            "system",
            `compact: summarized ${result.coveredCount} message(s), kept ${result.keptMessages.length}; in ${result.usage.inputTokens} out ${result.usage.outputTokens} tokens.`,
          );
        } catch (error) {
          setStatus("ready");
          append("system", `compact failed: ${errorMessage(error)}`);
        }
        return;
      }
    }
  };

  const resolveApproval = (decision: ApprovalDecision): void => {
    const resolver = approvalResolver.current;
    approvalResolver.current = null;
    setApproval(null);
    resolver?.(decision);
  };

  const cancelRun = (): void => {
    if (approvalResolver.current) {
      approvalResolver.current({ scope: "deny" });
      approvalResolver.current = null;
      setApproval(null);
    }
    abortRef.current?.abort(new Error("Interrupted by user"));
  };

  const shutdown = async (): Promise<void> => {
    if (exitingRef.current) {
      return;
    }
    exitingRef.current = true;

    if (approvalResolver.current) {
      approvalResolver.current({ scope: "deny" });
      approvalResolver.current = null;
    }
    abortRef.current?.abort(new Error("Interrupted by user"));

    await runDone.current?.catch(() => undefined);
    await Promise.allSettled(pendingWrites.current);
    exit();
  };

  const submit = async (): Promise<void> => {
    const prompt = input.trim();
    if (prompt === "" || runningRef.current || commandBusyRef.current) {
      return;
    }

    setInput("");
    setHistory((previous) => [...previous, prompt]);
    setHistoryIndex(null);

    const command = parseSlashCommand(prompt);
    if (command) {
      commandBusyRef.current = true;
      try {
        await executeCommand(command);
      } finally {
        commandBusyRef.current = false;
      }
      return;
    }

    let finishRun!: () => void;
    runDone.current = new Promise<void>((resolve) => {
      finishRun = resolve;
    });

    runningRef.current = true;
    setRunning(true);
    setStatus("running");
    setUsage(emptyUsage());
    append("user", prompt);

    const controller = new AbortController();
    abortRef.current = controller;
    let runLock: Awaited<ReturnType<typeof acquireRunLock>> | undefined;

    const approver: Approver = {
      request: (request) =>
        new Promise<ApprovalDecision>((resolve) => {
          approvalResolver.current = resolve;
          setApproval(request);
        }),
    };

    try {
      runLock =
        runtime.config.permissions === "plan"
          ? undefined
          : await acquireRunLock(runtime.cwd);
      if (runLock?.warning) {
        append("system", runLock.warning);
      }

      const result = await runWithRuntime(runtime, prompt, {
        signal: controller.signal,
        initialMessages: sessionContext.current.messages,
        system: sessionContext.current.system,
        approver,
        onEvent: handleEvent,
        ...(runtime.sessionStore
          ? {
              onMessage: (message) => {
                record(runtime.sessionStore?.recordMessage(message));
              },
              onUsage: (stepUsage) => {
                record(runtime.sessionStore?.recordUsage(stepUsage));
              },
              onApprovalResolved: (resolution) => {
                record(runtime.sessionStore?.recordApproval(resolution));
              },
              onTodoUpdated: (items) => {
                record(runtime.sessionStore?.recordTodoUpdate(items));
              },
              onCheckpointCreated: (outcome) => {
                record(runtime.sessionStore?.recordCheckpoint(outcome));
              },
            }
          : {}),
      });

      sessionContext.current = sessionContextAfterRun(
        sessionContext.current,
        result,
      );
      setStatus(result.reason);
    } catch (error) {
      append("system", `run failed: ${errorMessage(error)}`);
      setStatus("error");
    } finally {
      await runLock?.release();
      runningRef.current = false;
      setRunning(false);
      abortRef.current = null;
      if (approvalResolver.current) {
        approvalResolver.current({ scope: "deny" });
        approvalResolver.current = null;
        setApproval(null);
      }
      finishRun();
      runDone.current = null;
    }
  };

  const navigateHistory = (direction: "up" | "down"): void => {
    if (history.length === 0) {
      return;
    }
    const current = historyIndex === null ? history.length : historyIndex;
    const next =
      direction === "up"
        ? Math.max(0, current - 1)
        : Math.min(history.length, current + 1);
    if (next === history.length) {
      setHistoryIndex(null);
      setInput("");
      return;
    }
    setHistoryIndex(next);
    setInput(history[next] ?? "");
  };

  useInput((inputCharacter, key) => {
    if (exitingRef.current) {
      return;
    }

    if (approval) {
      if ((key.ctrl && inputCharacter === "c") || key.escape || key.return) {
        resolveApproval({ scope: "deny" });
        return;
      }
      const decision = approvalDecisionForKey(inputCharacter);
      if (decision) {
        resolveApproval(decision);
      }
      return;
    }

    if (key.ctrl && inputCharacter === "c") {
      if (runningRef.current) {
        cancelRun();
      } else {
        setInput("");
      }
      return;
    }
    if (key.ctrl && inputCharacter === "d") {
      void shutdown();
      return;
    }

    if (runningRef.current) {
      return;
    }

    if (key.return) {
      void submit();
      return;
    }
    if (key.backspace || key.delete) {
      setInput((previous) => previous.slice(0, -1));
      return;
    }
    if (key.upArrow) {
      navigateHistory("up");
      return;
    }
    if (key.downArrow) {
      navigateHistory("down");
      return;
    }
    if (inputCharacter && !key.ctrl && !key.meta) {
      setInput((previous) => previous + inputCharacter);
    }
  });

  return (
    <Box flexDirection="column">
      <Transcript entries={entries} />
      {todos.length > 0 ? <TodoPanel todos={todos} /> : null}
      {approval ? <ApprovalDialog request={approval} /> : null}
      <Box>
        <Text color={running ? "yellow" : "green"}>
          {running ? "… " : "> "}
        </Text>
        <Text>{input}</Text>
        <Text color="gray">▌</Text>
      </Box>
      <StatusBar
        profileName={profileName}
        mode={mode}
        usage={usage}
        sessionId={sessionId}
        status={status}
        pricing={activeProfile.pricing}
      />
    </Box>
  );
}

export function Transcript({
  entries,
}: {
  entries: TranscriptEntry[];
}): React.ReactElement {
  const last = entries.at(-1);
  const completed = last ? entries.slice(0, -1) : entries;

  return (
    <Box flexDirection="column">
      <Static items={completed}>
        {(entry) => <TranscriptLine key={entry.id} entry={entry} />}
      </Static>
      {last ? <TranscriptLine entry={last} /> : null}
    </Box>
  );
}

function TranscriptLine({
  entry,
}: {
  entry: TranscriptEntry;
}): React.ReactElement {
  switch (entry.kind) {
    case "user": {
      return <Text color="cyan">you › {entry.text}</Text>;
    }
    case "assistant": {
      return <Text>{entry.text}</Text>;
    }
    case "tool": {
      return <Text color="gray">{entry.text}</Text>;
    }
    case "system": {
      return <Text color="yellow">{entry.text}</Text>;
    }
    case "subagent": {
      return <Text color="magenta">{entry.text}</Text>;
    }
  }
}

export function subagentEventLine(
  event: Extract<AgentEvent, { type: "subagent_event" }>,
): string {
  return `subagent ${event.subagentType} · ${event.message}`;
}

export function ApprovalDialog({
  request,
}: {
  request: ApprovalRequest;
}): React.ReactElement {
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="yellow"
      paddingX={1}
      marginY={1}
    >
      <Text color="yellow" bold>
        Approval required: {request.toolName}
      </Text>
      {describeApprovalAttribution(request) ? (
        <Text color="gray">{describeApprovalAttribution(request)}</Text>
      ) : null}
      <Text>{describeApprovalPreview(request)}</Text>
      <Text color="gray">
        [a] once [s] session [p] workspace [d]/Esc deny (default: deny)
      </Text>
    </Box>
  );
}

export function TodoPanel({
  todos,
}: {
  todos: TodoItem[];
}): React.ReactElement {
  return (
    <Box
      flexDirection="column"
      borderStyle="single"
      borderColor="blue"
      paddingX={1}
    >
      <Text color="blue">Todos</Text>
      {todos.map((todo) => (
        <Text
          key={`${todo.status}:${todo.content}`}
          color={todo.status === "completed" ? "green" : undefined}
        >
          {todoIcon(todo.status)} {todo.content}
        </Text>
      ))}
    </Box>
  );
}

export function StatusBar({
  profileName,
  mode,
  usage,
  sessionId,
  status,
  pricing,
}: {
  profileName: string;
  mode: PermissionMode;
  usage: Usage;
  sessionId?: string;
  status: string;
  pricing?: ModelProfile["pricing"];
}): React.ReactElement {
  const cost = pricing
    ? ` · ${(
        (usage.inputTokens / 1_000_000) * pricing.inputPerMillion +
          (usage.outputTokens / 1_000_000) * pricing.outputPerMillion
      ).toFixed(4)} ${pricing.currency}`
    : "";

  return (
    <Box justifyContent="space-between">
      <Text color="gray">
        {profileName} · {mode} · in {usage.inputTokens} out {usage.outputTokens}
        {cost} · {status}
      </Text>
      <Text color="gray">
        {sessionId ? `session ${sessionId.slice(0, 8)}` : "no session"}
      </Text>
    </Box>
  );
}

function todoIcon(status: TodoItem["status"]): string {
  switch (status) {
    case "completed": {
      return "✓";
    }
    case "in_progress": {
      return "◐";
    }
    case "pending": {
      return "○";
    }
  }
}

function firstLine(value: string): string {
  const line = value.split(/\r?\n/, 1)[0] ?? "";
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}
