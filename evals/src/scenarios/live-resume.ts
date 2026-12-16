import { randomUUID } from "node:crypto";
import path from "node:path";
import { type AgentEvent, SessionStore } from "@mini-agent/core";
import {
  expectNoErrors,
  readSessionRecords,
  recordTypes,
} from "../assertions.ts";
import { requireLiveEnvironment } from "../live.ts";
import type { EvalScenario } from "../scenario.ts";
import {
  expectCompleted,
  lastAssistantText,
  runLiveAgent,
} from "./live-support.ts";

const PROFILE = "live-eval";

/**
 * Creates a session, runs one turn, reloads the JSONL through the product
 * session reader, and continues the conversation. The second run must recall
 * a codeword that exists only in the persisted context.
 */
export const liveResumeScenario: EvalScenario = {
  name: "live-resume",
  fixture: "live-repo",
  live: true,
  async run(context) {
    const environment = requireLiveEnvironment();
    const sessionDirectory = path.join(
      context.workspace,
      ".mini-agent",
      "sessions",
    );
    const store = await SessionStore.create(sessionDirectory, {
      model: environment.model,
      profile: PROFILE,
      permissionMode: "plan",
      workspaceRoot: context.workspace,
      cwd: context.workspace,
    });

    const firstEvents: AgentEvent[] = [];
    const firstRunId = randomUUID();
    await store.recordRunStart({
      runId: firstRunId,
      startedAt: new Date().toISOString(),
      model: environment.model,
      profile: PROFILE,
      permissionMode: "plan",
    });
    const first = await runLiveAgent(
      "Remember the codeword BANANA-42 for later. Reply with just OK.",
      {
        workspace: context.workspace,
        mode: "plan",
        environment,
        onEvent: (event) => firstEvents.push(event),
      },
    );
    context.reportUsage(first.usage);
    for (const message of first.messages) {
      await store.recordMessage(message);
    }
    await store.recordUsage(first.usage);
    await store.recordRunEnd({
      runId: firstRunId,
      endedAt: new Date().toISOString(),
      reason: first.reason,
    });

    expectCompleted(first);
    expectNoErrors(firstEvents);

    const loaded = await SessionStore.load(sessionDirectory, store.id, {
      cwd: context.workspace,
      workspaceRoot: context.workspace,
      model: environment.model,
      profile: PROFILE,
    });
    if (loaded.messages.length === 0) {
      throw new Error("Expected the persisted session to retain messages.");
    }

    const secondEvents: AgentEvent[] = [];
    const secondRunId = randomUUID();
    await loaded.store.recordRunStart({
      runId: secondRunId,
      startedAt: new Date().toISOString(),
      model: environment.model,
      profile: PROFILE,
      permissionMode: "plan",
    });
    const second = await runLiveAgent(
      "What codeword did I ask you to remember earlier? Reply with just the codeword.",
      {
        workspace: context.workspace,
        mode: "plan",
        environment,
        initialMessages: loaded.messages,
        onEvent: (event) => secondEvents.push(event),
      },
    );
    context.reportUsage(second.usage);
    for (const message of second.messages.slice(loaded.messages.length)) {
      await loaded.store.recordMessage(message);
    }
    await loaded.store.recordUsage(second.usage);
    await loaded.store.recordRunEnd({
      runId: secondRunId,
      endedAt: new Date().toISOString(),
      reason: second.reason,
    });

    expectCompleted(second);
    expectNoErrors(secondEvents);

    const reply = lastAssistantText(second.messages);
    if (!reply.includes("BANANA-42")) {
      throw new Error(
        `Expected the resumed run to recall the codeword, got "${reply.slice(0, 200)}".`,
      );
    }

    const { records, malformedLines } = await readSessionRecords(
      loaded.store.path,
    );
    if (malformedLines > 0) {
      throw new Error(
        `Expected no malformed session records, got ${malformedLines}.`,
      );
    }
    const runStarts = recordTypes(records).filter(
      (type) => type === "run_start",
    ).length;
    if (runStarts < 2) {
      throw new Error(
        `Expected the resumed session to record two runs, got ${runStarts}.`,
      );
    }
  },
};
