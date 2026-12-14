import {
  type AgentEvent,
  type AgentRunResult,
  type ApprovalDecision,
  type ApprovalRequest,
  type Approver,
  describeApprovalPreview,
  runAgent,
  type TodoItem,
  type Usage,
} from "@mini-agent/core";
import { createBuiltinTools } from "@mini-agent/tools";
import { Box, render, Static, Text, useApp, useInput } from "ink";
import type React from "react";
import { useRef, useState } from "react";
import type { Runtime } from "./runtime.js";

interface Entry {
  id: number;
  kind: "user" | "assistant" | "tool" | "system";
  text: string;
}

const emptyUsage = (): Usage => ({
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
});

const addUsage = (left: Usage, right: Usage): Usage => ({
  inputTokens: left.inputTokens + right.inputTokens,
  outputTokens: left.outputTokens + right.outputTokens,
  totalTokens: left.totalTokens + right.totalTokens,
});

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

function App({ runtime }: { runtime: Runtime }): React.ReactElement {
  const { exit } = useApp();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [input, setInput] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const [running, setRunning] = useState(false);
  const [todos, setTodos] = useState<TodoItem[]>([]);
  const [usage, setUsage] = useState<Usage>(emptyUsage);
  const [approval, setApproval] = useState<ApprovalRequest | null>(null);
  const [status, setStatus] = useState("ready");

  const nextId = useRef(1);
  const approvalResolver = useRef<
    ((decision: ApprovalDecision) => void) | null
  >(null);
  const abortRef = useRef<AbortController | null>(null);
  const runningRef = useRef(false);
  const exitingRef = useRef(false);
  const pendingWrites = useRef<Promise<void>[]>([]);
  const lastReason = useRef<AgentRunResult["reason"]>("completed");

  const append = (kind: Entry["kind"], text: string): void => {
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
      case "error": {
        append("system", `error: ${messageOf(event.error)}`);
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

    await Promise.allSettled(pendingWrites.current);
    await runtime.recorder?.close(lastReason.current).catch(() => undefined);
    await runtime.release();
    exit();
  };

  const submit = async (): Promise<void> => {
    const prompt = input.trim();
    if (prompt === "" || runningRef.current) {
      return;
    }

    runningRef.current = true;
    setRunning(true);
    setStatus("running");
    setInput("");
    setHistory((previous) => [...previous, prompt]);
    setHistoryIndex(null);
    setUsage(emptyUsage());
    append("user", prompt);

    const controller = new AbortController();
    abortRef.current = controller;

    const approver: Approver = {
      request: (request) =>
        new Promise<ApprovalDecision>((resolve) => {
          approvalResolver.current = resolve;
          setApproval(request);
        }),
    };

    try {
      const result = await runAgent(prompt, {
        provider: runtime.provider,
        model: runtime.profile.model,
        system: runtime.system,
        tools: createBuiltinTools(),
        permissions: runtime.permissions,
        workspaceRoot: runtime.cwd,
        sessionId: runtime.recorder?.id,
        signal: controller.signal,
        maxSteps: runtime.config.maxSteps,
        approvalRules: runtime.approvalRules,
        checkpoint: runtime.checkpoints,
        approver,
        ...(runtime.profile.temperature !== undefined
          ? { temperature: runtime.profile.temperature }
          : {}),
        ...(runtime.profile.maxOutputTokens !== undefined
          ? { maxOutputTokens: runtime.profile.maxOutputTokens }
          : {}),
        onEvent: handleEvent,
        ...(runtime.recorder
          ? {
              onMessage: (message) => {
                record(runtime.recorder?.recordMessage(message));
              },
              onUsage: (stepUsage) => {
                record(runtime.recorder?.recordUsage(stepUsage));
              },
              onApprovalResolved: (resolution) => {
                record(runtime.recorder?.recordApproval(resolution));
              },
              onTodoUpdated: (items) => {
                record(runtime.recorder?.recordTodoUpdate(items));
              },
              onCheckpointCreated: (outcome) => {
                record(runtime.recorder?.recordCheckpoint(outcome));
              },
            }
          : {}),
      });

      lastReason.current = result.reason;
      setStatus(result.reason);
    } catch (error) {
      lastReason.current = "cancelled";
      append("system", `run failed: ${messageOf(error)}`);
      setStatus("error");
    } finally {
      runningRef.current = false;
      setRunning(false);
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
      if ((key.ctrl && inputCharacter === "c") || key.escape) {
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
        void shutdown();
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
        profileName={runtime.profileName}
        mode={runtime.config.permissions}
        usage={usage}
        sessionId={runtime.recorder?.id}
        status={status}
        pricing={runtime.profile.pricing}
      />
    </Box>
  );
}

export function Transcript({
  entries,
}: {
  entries: Entry[];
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

function TranscriptLine({ entry }: { entry: Entry }): React.ReactElement {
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
  }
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
  mode: string;
  usage: Usage;
  sessionId?: string;
  status: string;
  pricing?: {
    inputPerMillion: number;
    outputPerMillion: number;
    currency: string;
  };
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

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
