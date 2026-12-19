import type { FakeProvider } from "@mini-agent/providers";
import { taskPlanTool } from "@mini-agent/tools";
import type { AgentEvent, ProviderEvent } from "../events.js";
import type { RunExecutionContext } from "../execution-context.js";
import type { runAgent } from "../loop.js";
import { createPermissionPolicy } from "../permissions.js";
import type { LLMProvider, ProviderRequest } from "../provider.js";
import type { Message } from "../types.js";
import type { GraphRecord } from "./records.js";

/** Routes parent turns (task_plan is present) separately from child turns. */
export class RoutedPlanProvider implements LLMProvider {
  readonly name = "routed-plan-provider";
  readonly childRequests: ProviderRequest[] = [];

  constructor(
    readonly parent: FakeProvider,
    readonly subagent: LLMProvider,
  ) {}

  stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    if (request.tools.some((tool) => tool.name === "task_plan")) {
      return this.parent.stream(request);
    }
    this.childRequests.push(request);
    return this.subagent.stream(request);
  }
}

export function submitTurn(
  summary = "Done.",
  findings: string[] = [`${summary} finding`],
) {
  return {
    toolCalls: [
      {
        id: `call_submit_${summary}`,
        name: "submit_result",
        arguments: { summary, findings },
      },
    ],
  };
}

export function planToolResult(
  messages: readonly Message[],
  toolCallId = "call_plan",
) {
  for (const message of messages) {
    if (message.role !== "tool") {
      continue;
    }
    for (const part of message.parts) {
      if (part.type === "tool_result" && part.toolCallId === toolCallId) {
        return part;
      }
    }
  }
  return undefined;
}

export function planRunOptions(
  workspace: string,
  provider: LLMProvider,
  records: GraphRecord[],
  execution: Partial<RunExecutionContext> = {},
  extra: Partial<Parameters<typeof runAgent>[1]> = {},
): Parameters<typeof runAgent>[1] {
  return {
    execution: {
      provider,
      model: "test-model",
      permissions: createPermissionPolicy("ask"),
      workspaceRoot: workspace,
      ...execution,
    },
    tools: [taskPlanTool],
    system: "parent system",
    sessionId: "session_1",
    onEvent: (_event: AgentEvent) => undefined,
    onMessage: (_message: Message) => undefined,
    onDelegationRecord: async (record) => {
      records.push(record as GraphRecord);
    },
    ...extra,
  };
}
