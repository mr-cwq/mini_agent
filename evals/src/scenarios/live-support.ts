import {
  type AgentEvent,
  type AgentRunResult,
  type Approver,
  createPermissionPolicy,
  type Message,
  type PermissionMode,
  ProviderError,
  runAgent,
} from "@mini-agent/core";
import { createBuiltinTools } from "@mini-agent/tools";
import {
  createLiveProvider,
  type LiveEnvironment,
  requireLiveEnvironment,
} from "../live.ts";

const DEFAULT_LIVE_MAX_STEPS = 30;
const STATE_CHANGING_TOOLS = new Set(["write_file", "edit_file", "shell"]);

type ToolResultEvent = Extract<AgentEvent, { type: "tool_result" }>;

export interface LiveAgentOptions {
  workspace: string;
  mode: PermissionMode;
  environment?: LiveEnvironment;
  approver?: Approver;
  initialMessages?: Message[];
  maxSteps?: number;
  onEvent?: (event: AgentEvent) => void;
}

/** Approves each state-changing call once; live scenarios run unattended. */
export const allowOnceApprover: Approver = {
  async request() {
    return { scope: "once" };
  },
};

/**
 * Runs one live prompt through `runAgent` with the real provider. Provider
 * errors are replaced before they leave this function because the adapter's
 * message can include the upstream response body, which must not be printed.
 */
export async function runLiveAgent(
  prompt: string,
  options: LiveAgentOptions,
): Promise<AgentRunResult> {
  const environment = options.environment ?? requireLiveEnvironment();
  const provider = createLiveProvider(environment);

  try {
    return await runAgent(prompt, {
      execution: {
        provider,
        model: environment.model,
        permissions: createPermissionPolicy(options.mode),
        workspaceRoot: options.workspace,
        maxSteps: options.maxSteps ?? DEFAULT_LIVE_MAX_STEPS,
        ...(options.approver ? { approver: options.approver } : {}),
      },
      tools: createBuiltinTools(),
      ...(options.initialMessages
        ? { initialMessages: options.initialMessages }
        : {}),
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    });
  } catch (error) {
    throw sanitizeLiveError(error);
  }
}

function sanitizeLiveError(error: unknown): Error {
  if (error instanceof ProviderError) {
    const status = error.status === undefined ? "" : ` (HTTP ${error.status})`;
    return new Error(
      `Live provider request failed${status}. Provider response details are hidden; check the credential, base URL, model, and network.`,
    );
  }
  return error instanceof Error ? error : new Error(String(error));
}

export function expectCompleted(result: AgentRunResult): void {
  if (result.reason !== "completed") {
    throw new Error(`Expected a completed run, got "${result.reason}".`);
  }
}

/** The last assistant text, used for resume continuity assertions. */
export function lastAssistantText(messages: Message[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "assistant") {
      continue;
    }
    return message.parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
  }
  return "";
}

/** Finds a successful tool result whose content matches the expectation. */
export function expectSuccessfulToolResult(
  events: AgentEvent[],
  name: string,
  expected: RegExp,
): void {
  const result = events.find(
    (event) =>
      event.type === "tool_result" &&
      event.name === name &&
      !event.isError &&
      expected.test(event.content),
  );

  if (!result) {
    const seen = events
      .filter(
        (event): event is ToolResultEvent =>
          event.type === "tool_result" && event.name === name,
      )
      .map(
        (event) =>
          `${event.isError ? "error" : "ok"}: ${event.content.slice(0, 200)}`,
      )
      .join("\n  ");
    throw new Error(
      `No successful "${name}" result matched ${expected}.\n  seen:\n  ${seen || "(none)"}`,
    );
  }
}

/** Asserts that plan mode never let a state-changing tool succeed. */
export function expectNoStateChangesSucceeded(events: AgentEvent[]): void {
  const changed = events.filter(
    (event): event is ToolResultEvent =>
      event.type === "tool_result" &&
      !event.isError &&
      STATE_CHANGING_TOOLS.has(event.name),
  );

  if (changed.length > 0) {
    throw new Error(
      `Expected a read-only run, but these tools succeeded: ${[
        ...new Set(changed.map((event) => event.name)),
      ].join(", ")}.`,
    );
  }
}

/** Parsed arguments for every call to one tool, ignoring invalid JSON. */
export function toolCallArguments(
  events: AgentEvent[],
  name: string,
): unknown[] {
  const parsed: unknown[] = [];
  for (const event of events) {
    if (event.type !== "tool_call_end" || event.name !== name) {
      continue;
    }
    try {
      parsed.push(JSON.parse(event.arguments));
    } catch {
      // A malformed call cannot satisfy a scenario assertion.
    }
  }
  return parsed;
}
