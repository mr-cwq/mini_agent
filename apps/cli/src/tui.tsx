import {
  type AgentEvent,
  type ApprovalDecision,
  type ApprovalRequest,
  type Approver,
  composeCompactedSystem,
  describeApprovalAttribution,
  describeApprovalPreview,
  errorMessage,
  keepBoundary,
  type LLMProvider,
  listRecentSessions,
  type Message,
  type ModelProfile,
  type PermissionMode,
  SessionStore,
  type TodoItem,
  type Usage,
} from "@mini-agent/core";
import { Box, render, Static, Text, useApp, useInput } from "ink";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import {
  createInteractiveSession,
  type InteractiveSession,
  type SessionSnapshot,
} from "./interactive-session.js";
import { createProviderForProfile, type Runtime } from "./runtime.js";
import {
  formatRecentSessions,
  type SlashCommand,
  unquoteArgument,
} from "./slash.js";

export interface TranscriptEntry {
  id: number;
  kind: "user" | "assistant" | "tool" | "system" | "subagent";
  text: string;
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
  const [session] = useState<InteractiveSession>(() =>
    createInteractiveSession({ runtime, createProvider }),
  );
  const [entries, setEntries] = useState<TranscriptEntry[]>(() =>
    transcriptEntriesFromMessages(session.context().messages),
  );
  const [snapshot, setSnapshot] = useState<SessionSnapshot>(() =>
    session.snapshot(),
  );
  const [input, setInput] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const [todos, setTodos] = useState<TodoItem[]>([]);
  const [approval, setApproval] = useState<ApprovalRequest | null>(null);

  const nextId = useRef(entries.length + 1);
  const approvalResolver = useRef<
    ((decision: ApprovalDecision) => void) | null
  >(null);
  const abortRef = useRef<AbortController | null>(null);
  const exitingRef = useRef(false);
  const runDone = useRef<Promise<void> | null>(null);

  useEffect(() => session.subscribe(setSnapshot), [session]);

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
      case "subagent_event": {
        append("subagent", subagentEventLine(event));
        break;
      }
      case "error": {
        append("system", `error: ${errorMessage(event.error)}`);
        break;
      }
      default: {
        break;
      }
    }
  };

  /**
   * `/resume` and `/compact` remain with the view until ticket #34 moves them
   * into the interactive Session. They go through the Session's transitional
   * state seam rather than mutating App state.
   */
  const executeDeferredCommand = async (
    command: SlashCommand,
  ): Promise<void> => {
    switch (command.name) {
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

          session.replaceSession({
            context: {
              messages: loaded.messages,
              system: nextSystem,
            },
            initialSystem: nextSystem,
            sessionStore: loaded.store,
            sessionId: loaded.id,
            usage: loaded.usage,
          });
          nextId.current = nextEntries.length + 1;
          setEntries(nextEntries);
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
        const context = session.context();
        const messages = context.messages;
        if (
          !compaction ||
          keepBoundary(messages, compaction.keepMessages) <= 0
        ) {
          append("system", "compact: nothing to compact.");
          return;
        }

        session.setStatus("compacting");
        const controller = new AbortController();
        try {
          const result = await compaction.compact({
            messages,
            system: context.system,
            signal: controller.signal,
          });
          await session.recordCompaction({
            summary: result.summary,
            coveredCount: result.coveredCount,
            keptMessages: result.keptMessages,
          });
          const nextSystem = composeCompactedSystem(
            runtime.system,
            result.summary,
          );
          session.replaceSession({
            context: {
              messages: result.keptMessages,
              system: nextSystem,
            },
            initialSystem: nextSystem,
          });
          session.addUsage(result.usage);
          session.setStatus("ready");
          append(
            "system",
            `compact: summarized ${result.coveredCount} message(s), kept ${result.keptMessages.length}; in ${result.usage.inputTokens} out ${result.usage.outputTokens} tokens.`,
          );
        } catch (error) {
          session.setStatus("ready");
          append("system", `compact failed: ${errorMessage(error)}`);
        }
        return;
      }
      default: {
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
    await session.flush();
    exit();
  };

  const submit = async (): Promise<void> => {
    const prompt = input.trim();
    const current = session.snapshot();
    if (prompt === "" || current.running || current.commandBusy) {
      return;
    }

    setInput("");
    setHistory((previous) => [...previous, prompt]);
    setHistoryIndex(null);

    const controller = new AbortController();
    const approver: Approver = {
      request: (request) =>
        new Promise<ApprovalDecision>((resolve) => {
          approvalResolver.current = resolve;
          setApproval(request);
        }),
    };
    let finishRun: (() => void) | undefined;

    try {
      const result = await session.submit(prompt, {
        signal: controller.signal,
        approver,
        onEvent: handleEvent,
        onSystemMessage: (text) => append("system", text),
        onDeferredCommand: executeDeferredCommand,
        onRunStart: () => {
          runDone.current = new Promise<void>((resolve) => {
            finishRun = resolve;
          });
          abortRef.current = controller;
          append("user", prompt);
        },
      });

      if (result.kind === "command") {
        for (const message of result.messages) {
          append("system", message);
        }
      }
    } catch (error) {
      append("system", `run failed: ${errorMessage(error)}`);
    } finally {
      finishRun?.();
      runDone.current = null;
      abortRef.current = null;
      if (approvalResolver.current) {
        approvalResolver.current({ scope: "deny" });
        approvalResolver.current = null;
        setApproval(null);
      }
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

    const current = session.snapshot();

    if (key.ctrl && inputCharacter === "c") {
      if (current.running) {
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

    if (current.running) {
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
        <Text color={snapshot.running ? "yellow" : "green"}>
          {snapshot.running ? "… " : "> "}
        </Text>
        <Text>{input}</Text>
        <Text color="gray">▌</Text>
      </Box>
      <StatusBar
        profileName={snapshot.profileName}
        mode={snapshot.mode}
        usage={snapshot.usage}
        sessionId={snapshot.sessionId}
        status={snapshot.status}
        pricing={snapshot.profile.pricing}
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
  const attribution = describeApprovalAttribution(request);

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
      {attribution ? <Text color="gray">{attribution}</Text> : null}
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
