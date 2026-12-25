import {
  type AgentEvent,
  type AgentRunResult,
  countInProgress,
  errorMessage,
  normalizeProviderAttemptTrace,
} from "@mini-agent/core";
import { renderGraphEventStderrText } from "./graph-event-text.js";
import { formatProviderAttemptTraceTextLine } from "./provider-attempt-trace-text.js";

export const OUTPUT_FORMATS = ["text", "json", "stream-json"] as const;

export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

export interface Renderer {
  event(event: AgentEvent): void;
  finish(
    result: AgentRunResult,
    sessionId?: string,
    sessionPath?: string,
  ): void;
  error(error: unknown): void;
}

export interface RendererIO {
  stdout(text: string): void;
  stderr(text: string): void;
}

const defaultIO: RendererIO = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

export function createRenderer(
  format: OutputFormat,
  io: RendererIO = defaultIO,
): Renderer {
  if (format === "stream-json") {
    return {
      event(event) {
        io.stdout(`${JSON.stringify(normalizeStreamEvent(event))}\n`);
      },
      finish(result, sessionId, sessionPath) {
        io.stdout(
          `${JSON.stringify({
            type: "result",
            reason: result.reason,
            usage: result.usage,
            sessionId,
            sessionPath,
          })}\n`,
        );
      },
      error(error) {
        io.stdout(
          `${JSON.stringify({ type: "error", message: errorMessage(error) })}\n`,
        );
      },
    };
  }

  if (format === "json") {
    let text = "";
    return {
      event(event) {
        if (event.type === "text_delta") {
          text += event.text;
        }
      },
      finish(result, sessionId, sessionPath) {
        io.stdout(
          `${JSON.stringify(
            {
              text,
              reason: result.reason,
              usage: result.usage,
              sessionId,
              sessionPath,
            },
            null,
            2,
          )}\n`,
        );
      },
      error(error) {
        io.stdout(
          `${JSON.stringify({ error: errorMessage(error) }, null, 2)}\n`,
        );
      },
    };
  }

  return {
    event(event) {
      const graphText = renderGraphEventStderrText(event);
      if (graphText !== "") {
        io.stderr(graphText);
        return;
      }
      switch (event.type) {
        case "text_delta": {
          io.stdout(event.text);
          break;
        }
        case "reasoning_delta":
        case "reasoning_end": {
          // Reasoning is never shown in text output.
          break;
        }
        case "tool_call_start": {
          io.stderr(`\n[tool] ${event.name}\n`);
          break;
        }
        case "tool_result": {
          const status = event.isError ? "error" : "ok";
          const detail = firstLine(event.content);
          io.stderr(
            `[tool] ${event.name}: ${status}${detail ? ` — ${detail}` : ""}\n`,
          );
          break;
        }
        case "approval_resolved": {
          const scope =
            event.resolution.outcome === "allowed"
              ? ` (${event.resolution.scope})`
              : "";
          io.stderr(`[approval] ${event.resolution.outcome}${scope}\n`);
          break;
        }
        case "provider_attempt_trace": {
          const line = formatProviderAttemptTraceTextLine(event.trace);
          if (line !== undefined) {
            io.stderr(`${line}\n`);
          }
          break;
        }
        case "todo_updated": {
          const inProgress = countInProgress(event.todos);
          io.stderr(
            `[todo] ${event.todos.length} item(s) · ${inProgress} in progress\n`,
          );
          break;
        }
        case "checkpoint_created": {
          const outcome = event.outcome;
          io.stderr(
            outcome.complete
              ? `[checkpoint] ${outcome.checkpointId ?? "created"}\n`
              : `[checkpoint] incomplete — ${outcome.reason ?? "unknown reason"}\n`,
          );
          break;
        }
        case "error": {
          io.stderr(`\n[error] ${errorMessage(event.error)}\n`);
          break;
        }
        case "done": {
          io.stdout("\n");
          break;
        }
        default: {
          break;
        }
      }
    },
    finish(result, sessionId, sessionPath) {
      const session =
        sessionId !== undefined
          ? ` · session=${sessionId}${sessionPath ? ` (${sessionPath})` : ""}`
          : sessionPath
            ? ` · session=${sessionPath}`
            : "";
      io.stderr(
        `[done] ${result.reason} · tokens in=${result.usage.inputTokens} out=${result.usage.outputTokens}${session}\n`,
      );
    },
    error(error) {
      io.stderr(`[error] ${errorMessage(error)}\n`);
    },
  };
}

function firstLine(value: string): string {
  const line = value.split(/\r?\n/, 1)[0] ?? "";
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

/**
 * Stream output only carries normalized reasoning events. Opaque provider
 * metadata is omitted even if a caller attaches it to an event object.
 */
function normalizeStreamEvent(event: AgentEvent): AgentEvent {
  if (event.type === "reasoning_delta") {
    return { type: "reasoning_delta", text: event.text };
  }
  if (event.type === "reasoning_end") {
    return event.summary === undefined
      ? { type: "reasoning_end" }
      : { type: "reasoning_end", summary: event.summary };
  }
  if (event.type === "provider_attempt_trace") {
    return {
      type: "provider_attempt_trace",
      trace: normalizeProviderAttemptTrace(event.trace),
    };
  }
  return event;
}
