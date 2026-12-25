import {
  type AgentEvent,
  type ApprovalDecision,
  type ApprovalRequest,
  type Approver,
  type Citation,
  computeUsageCost,
  describeApprovalAttribution,
  describeApprovalPreview,
  describeMediaPart,
  errorMessage,
  isMediaContentPart,
  type LLMProvider,
  MAX_CITATION_DISPLAY_LENGTH,
  MAX_CITATIONS_PER_MESSAGE,
  type Message,
  type PermissionMode,
  redactSecrets,
  sanitizeProviderErrorUrl,
  type TodoItem,
  type Usage,
} from "@mini-agent/core";
import type { ModelProfile } from "@mini-agent/providers";
import { Box, render, Static, Text, useApp, useInput } from "ink";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  createGraphPanelState,
  GraphInterruptedBanner,
  type GraphInterruptedBannerInfo,
  GraphPanel,
  type GraphPanelState,
  reduceGraphPanel,
  seedGraphPanelFromReconstruction,
} from "./graph-panel.js";
import {
  createInteractiveSession,
  type InteractiveSession,
  type SessionSnapshot,
} from "./interactive-session.js";
import { formatProviderAttemptTraceSystemLine } from "./provider-attempt-trace-text.js";
import type { Runtime } from "./runtime.js";

export interface TranscriptEntry {
  id: number;
  kind: "user" | "assistant" | "tool" | "system" | "subagent";
  text: string;
  /** Raw assistant body when citation summary lines are appended to `text`. */
  assistantBody?: string;
  /** Bounded plain-text citation summaries displayed with assistant text. */
  citationLines?: string[];
}

const CITATION_PREFIX = "[citation]";
const CITATION_SEPARATOR = " — ";

function truncateDisplayText(value: string, limit: number): string {
  if (limit <= 0) {
    return "";
  }
  const characters = Array.from(value);
  if (characters.length <= limit) {
    return value;
  }
  if (limit === 1) {
    return "…";
  }
  return `${characters.slice(0, limit - 1).join("")}…`;
}

function sanitizeDisplayText(value: unknown, limit: number): string {
  if (typeof value !== "string") {
    return "";
  }
  if (value === "") {
    return "";
  }
  // redactSecrets strips ANSI/control characters, sanitizes inline URLs, and
  // bounds the text before the terminal-specific display bound is applied.
  return truncateDisplayText(redactSecrets(value).trim(), limit);
}

function sanitizeCitationDisplayUrl(value: unknown): string {
  if (typeof value !== "string" || value === "") {
    return "";
  }
  const sanitized = sanitizeProviderErrorUrl(value);
  if (sanitized === "") {
    return "";
  }
  let parsed: URL;
  try {
    parsed = new URL(sanitized);
  } catch {
    return "";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "";
  }
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  return truncateDisplayText(parsed.toString(), 200);
}

function citationOffsetLabel(startIndex: unknown, endIndex: unknown): string {
  const start =
    typeof startIndex === "number" &&
    Number.isSafeInteger(startIndex) &&
    startIndex >= 0
      ? startIndex
      : undefined;
  const end =
    typeof endIndex === "number" &&
    Number.isSafeInteger(endIndex) &&
    endIndex >= 0
      ? endIndex
      : undefined;
  if (start !== undefined && end !== undefined) {
    return start <= end ? `[${start}-${end}]` : "";
  }
  if (start !== undefined) {
    return `[start ${start}]`;
  }
  if (end !== undefined) {
    return `[end ${end}]`;
  }
  return "";
}

/**
 * Formats one untrusted citation as a bounded plain-text summary for terminal
 * display. Control/ANSI characters are stripped, URLs drop userinfo/query
 * credentials and non-HTTP(S) schemes, and the total summary is bounded.
 */
export function formatCitationSummary(citation: unknown): string {
  if (
    typeof citation !== "object" ||
    citation === null ||
    Array.isArray(citation)
  ) {
    return CITATION_PREFIX;
  }
  const record = citation as Record<string, unknown>;
  const title = sanitizeDisplayText(record.title, 160);
  const url = sanitizeCitationDisplayUrl(record.url);
  const quote = sanitizeDisplayText(record.quote, 240);
  const offsets = citationOffsetLabel(record.startIndex, record.endIndex);
  const parts = [title, url, quote === "" ? "" : `"${quote}"`, offsets].filter(
    (part) => part !== "",
  );
  const summary =
    parts.length === 0
      ? CITATION_PREFIX
      : `${CITATION_PREFIX} ${parts.join(CITATION_SEPARATOR)}`;
  return truncateDisplayText(summary, MAX_CITATION_DISPLAY_LENGTH);
}

/** Formats up to the per-message citation cap as display summary lines. */
export function formatCitationSummaries(citations: unknown): string[] {
  if (!Array.isArray(citations)) {
    return [];
  }
  const lines: string[] = [];
  for (const citation of citations) {
    if (lines.length >= MAX_CITATIONS_PER_MESSAGE) {
      break;
    }
    if (
      typeof citation !== "object" ||
      citation === null ||
      Array.isArray(citation)
    ) {
      continue;
    }
    lines.push(formatCitationSummary(citation));
  }
  return lines;
}

function composeAssistantEntryText(body: string, lines: string[]): string {
  if (lines.length === 0) {
    return body;
  }
  const suffix = lines.join("\n");
  return body === "" ? suffix : `${body}\n${suffix}`;
}

function assistantEntryBody(entry: TranscriptEntry): string {
  if (entry.assistantBody !== undefined) {
    return entry.assistantBody;
  }
  const lines = entry.citationLines ?? [];
  if (lines.length === 0) {
    return entry.text;
  }
  const suffix = lines.join("\n");
  if (entry.text === suffix) {
    return "";
  }
  if (entry.text.endsWith(`\n${suffix}`)) {
    return entry.text.slice(0, -(suffix.length + 1));
  }
  return entry.text;
}

/** Appends a streamed assistant text delta, merging consecutive text. */
export function appendAssistantText(
  entries: TranscriptEntry[],
  text: string,
  allocateId: () => number,
): TranscriptEntry[] {
  const last = entries.at(-1);
  if (last?.kind === "assistant") {
    const lines = last.citationLines ?? [];
    const body = assistantEntryBody(last) + text;
    return [
      ...entries.slice(0, -1),
      {
        ...last,
        text: composeAssistantEntryText(body, lines),
        ...(lines.length > 0
          ? { assistantBody: body, citationLines: lines }
          : {}),
      },
    ];
  }
  return [...entries, { id: allocateId(), kind: "assistant", text }];
}

/** Appends streamed citations to the current assistant entry without duplication. */
export function appendCitationEntries(
  entries: TranscriptEntry[],
  citations: readonly Citation[],
  allocateId: () => number,
): TranscriptEntry[] {
  const lines = formatCitationSummaries(citations);
  if (lines.length === 0) {
    return entries;
  }
  const last = entries.at(-1);
  if (last?.kind === "assistant") {
    const existing = last.citationLines ?? [];
    const remaining = Math.max(0, MAX_CITATIONS_PER_MESSAGE - existing.length);
    const next = [...existing, ...lines.slice(0, remaining)];
    if (next.length === existing.length) {
      return entries;
    }
    const body = assistantEntryBody(last);
    return [
      ...entries.slice(0, -1),
      {
        ...last,
        text: composeAssistantEntryText(body, next),
        assistantBody: body,
        citationLines: next,
      },
    ];
  }
  return [
    ...entries,
    {
      id: allocateId(),
      kind: "assistant",
      text: composeAssistantEntryText("", lines),
      assistantBody: "",
      citationLines: lines,
    },
  ];
}

export function transcriptEntriesFromMessages(
  messages: Message[],
): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  let id = 1;

  for (const message of messages) {
    if (message.role === "user") {
      let text = "";
      for (const part of message.parts) {
        if (part.type === "text") {
          text += part.text;
        } else if (part.type === "reasoning") {
          // Reasoning blocks are never rendered as user text.
        } else if (isMediaContentPart(part)) {
          if (text !== "" && !text.endsWith("\n")) {
            text += "\n";
          }
          text += describeMediaPart(part);
        }
      }
      if (text !== "") {
        entries.push({ id: id++, kind: "user", text });
      }
      continue;
    }

    if (message.role === "assistant") {
      for (const part of message.parts) {
        if (part.type === "text") {
          const lines = formatCitationSummaries(part.citations);
          if (part.text !== "" || lines.length > 0) {
            entries.push({
              id: id++,
              kind: "assistant",
              text: composeAssistantEntryText(part.text, lines),
              ...(lines.length > 0
                ? { assistantBody: part.text, citationLines: lines }
                : {}),
            });
          }
        } else if (part.type === "reasoning") {
          // Reasoning blocks stay hidden in the TUI transcript.
        } else if (part.type === "tool_call") {
          entries.push({ id: id++, kind: "tool", text: `▸ ${part.name}` });
        } else if (isMediaContentPart(part)) {
          entries.push({
            id: id++,
            kind: "assistant",
            text: describeMediaPart(part),
          });
        }
      }
      continue;
    }

    for (const part of message.parts) {
      if (part.type === "tool_result") {
        const detail = firstLine(part.content);
        const attachmentDetails = (part.attachments ?? []).map(
          describeMediaPart,
        );
        const details = [detail, ...attachmentDetails].filter(
          (value) => value !== "",
        );
        entries.push({
          id: id++,
          kind: "tool",
          text: `↳ ${part.isError ? "error" : "ok"}${
            details.length > 0 ? ` — ${details.join(" · ")}` : ""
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
  /** Test seam for `/model`; defaults to the runtime's execution pipeline. */
  createProvider?: (
    profile: ModelProfile,
    profileName: string,
  ) => LLMProvider | Promise<LLMProvider>;
}

export function App({ runtime, createProvider }: AppProps): React.ReactElement {
  const { exit } = useApp();
  const [session] = useState<InteractiveSession>(() =>
    createInteractiveSession({
      runtime,
      ...(createProvider !== undefined ? { createProvider } : {}),
    }),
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
  const [graphPanelState, setGraphPanelState] = useState<GraphPanelState>(() =>
    createGraphPanelState(),
  );
  const [graphPanelVisible, setGraphPanelVisible] = useState(true);
  const [interruptedGraphs, setInterruptedGraphs] = useState<
    GraphInterruptedBannerInfo[]
  >([]);

  const nextId = useRef(entries.length + 1);
  const approvalResolver = useRef<
    ((decision: ApprovalDecision) => void) | null
  >(null);
  const abortRef = useRef<AbortController | null>(null);
  const exitingRef = useRef(false);
  const runDone = useRef<Promise<void> | null>(null);

  useEffect(() => session.subscribe(setSnapshot), [session]);

  const append = useCallback(
    (kind: TranscriptEntry["kind"], text: string): void => {
      setEntries((previous) => [
        ...previous,
        { id: nextId.current++, kind, text },
      ]);
    },
    [],
  );

  const refreshGraphScan = useCallback(
    async (expectedSessionId?: string): Promise<void> => {
      try {
        const scan = await session.scanGraphs();
        if (
          expectedSessionId !== undefined &&
          session.snapshot().sessionId !== expectedSessionId
        ) {
          return;
        }
        for (const warning of scan.warnings) {
          append("system", `graph scan warning: ${warning}`);
        }
        const interrupted = scan.graphs.filter(
          (graph) => graph.status === "interrupted",
        );
        setInterruptedGraphs(
          interrupted.map((graph) => ({
            planId: graph.planId,
            resumable: graph.resumable,
            resumeAction: graph.resumeAction,
          })),
        );
        const first = interrupted[0];
        if (first !== undefined) {
          setGraphPanelState((previous) =>
            previous.activePlanId === undefined
              ? seedGraphPanelFromReconstruction(previous, first)
              : previous,
          );
        }
      } catch (error) {
        append("system", `graph scan warning: ${errorMessage(error)}`);
      }
    },
    [session, append],
  );

  useEffect(() => {
    void refreshGraphScan(snapshot.sessionId);
  }, [refreshGraphScan, snapshot.sessionId]);

  const appendAssistant = (text: string): void => {
    setEntries((previous) =>
      appendAssistantText(previous, text, () => nextId.current++),
    );
  };

  const handleEvent = (event: AgentEvent): void => {
    setGraphPanelState((previous) => reduceGraphPanel(previous, event));
    switch (event.type) {
      case "text_delta": {
        appendAssistant(event.text);
        break;
      }
      case "reasoning_delta":
      case "reasoning_end": {
        // Reasoning is never rendered in the TUI.
        break;
      }
      case "citations": {
        setEntries((previous) =>
          appendCitationEntries(
            previous,
            event.citations,
            () => nextId.current++,
          ),
        );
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
      case "provider_attempt_trace": {
        const line = providerAttemptTraceEventLine(event);
        if (line !== undefined) {
          append("system", line);
        }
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
    let finishOperation: (() => void) | undefined;
    runDone.current = new Promise<void>((resolve) => {
      finishOperation = resolve;
    });
    abortRef.current = controller;

    try {
      const result = await session.submit(prompt, {
        signal: controller.signal,
        approver,
        onEvent: handleEvent,
        onSystemMessage: (text) => append("system", text),
        onRunStart: () => {
          append("user", prompt);
        },
        onGraphReconstruction: (graph) => {
          setGraphPanelState((previous) =>
            seedGraphPanelFromReconstruction(previous, graph),
          );
          setInterruptedGraphs((previous) =>
            previous.filter((entry) => entry.planId !== graph.planId),
          );
        },
      });

      if (result.kind === "command") {
        if (result.rebuildTranscript) {
          const nextEntries = transcriptEntriesFromMessages(
            session.context().messages,
          );
          nextId.current = nextEntries.length + 1;
          setEntries(nextEntries);
        }
        for (const message of result.messages) {
          append("system", message);
        }
        await refreshGraphScan();
      } else if (result.kind === "run") {
        await refreshGraphScan();
      }
    } catch (error) {
      append("system", `run failed: ${errorMessage(error)}`);
      await refreshGraphScan();
    } finally {
      finishOperation?.();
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
      if (key.ctrl && inputCharacter === "c") {
        if (session.snapshot().resumingGraph) {
          cancelRun();
        } else {
          resolveApproval({ scope: "deny" });
        }
        return;
      }
      if (key.escape || key.return) {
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

    if (key.ctrl && inputCharacter === "g") {
      setGraphPanelVisible((visible) => !visible);
      return;
    }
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
      {interruptedGraphs.length > 0 ? (
        <GraphInterruptedBanner graphs={interruptedGraphs} />
      ) : null}
      {graphPanelVisible ? <GraphPanel state={graphPanelState} /> : null}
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
      const lines = entry.citationLines ?? [];
      if (lines.length === 0) {
        return <Text>{entry.text}</Text>;
      }
      const body = assistantEntryBody(entry);
      const seen = new Map<string, number>();
      const keyedLines = lines.map((line) => {
        const occurrence = seen.get(line) ?? 0;
        seen.set(line, occurrence + 1);
        return { key: `${entry.id}:citation:${line}:${occurrence}`, line };
      });
      return (
        <Box flexDirection="column">
          {body !== "" ? <Text>{body}</Text> : null}
          {keyedLines.map(({ key, line }) => (
            <Text key={key} color="gray">
              {line}
            </Text>
          ))}
        </Box>
      );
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

/** Compact system line for a provider attempt trace, or undefined when quiet. */
export function providerAttemptTraceEventLine(
  event: Extract<AgentEvent, { type: "provider_attempt_trace" }>,
): string | undefined {
  return formatProviderAttemptTraceSystemLine(event.trace);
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
  const cost = formatUsageCost(usage, pricing);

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

function formatUsageCost(
  usage: Usage,
  pricing: ModelProfile["pricing"],
): string {
  if (!pricing) {
    return "";
  }
  try {
    const cost = computeUsageCost(usage, pricing);
    return ` · ${(cost.totalMicros / 1_000_000).toFixed(4)} ${cost.currency}`;
  } catch {
    return "";
  }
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
