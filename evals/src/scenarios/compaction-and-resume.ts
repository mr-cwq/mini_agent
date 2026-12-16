import assert from "node:assert/strict";
import path from "node:path";
import {
  type AgentEvent,
  Compaction,
  type CompactionSummary,
  composeCompactedSystem,
  createPermissionPolicy,
  type Message,
  runAgent,
  SessionStore,
} from "@mini-agent/core";
import { expectRecordTypes, readSessionRecords } from "../assertions.ts";
import { scriptedProvider, textTurn } from "../provider.ts";
import type { EvalScenario } from "../scenario.ts";

const summary: CompactionSummary = {
  goal: "finish the parser work",
  decisions: ["keep the public API additive"],
  files: ["src/parser.ts"],
  pending: ["add regression tests"],
  errors: [],
};

const initialMessages: Message[] = [
  ...Array.from({ length: 4 }, (_, index) => ({
    role: "user" as const,
    parts: [
      {
        type: "text" as const,
        text: `old context ${index}: ${"x".repeat(1000)}`,
      },
    ],
  })),
  { role: "user", parts: [{ type: "text", text: "recent context one" }] },
  { role: "user", parts: [{ type: "text", text: "recent context two" }] },
];

/**
 * Drives compaction through the loop, carries the summary into a second Run,
 * then records the compaction event and proves a resume reconstructs the
 * compacted context without asking the summary provider again.
 */
export const compactionAndResumeScenario: EvalScenario = {
  name: "compaction-and-resume",
  fixture: "long-context",
  async run({ workspace }) {
    const summaryProvider = scriptedProvider(textTurn(JSON.stringify(summary)));
    const firstProvider = scriptedProvider(
      textTurn("First run completed after compaction."),
    );
    const compaction = new Compaction({
      provider: summaryProvider,
      model: "compact-model",
      contextWindow: 1000,
      threshold: 0.8,
      keepMessages: 2,
    });
    const events: AgentEvent[] = [];

    const first = await runAgent("start the next phase", {
      execution: {
        provider: firstProvider,
        model: "run-model",
        permissions: createPermissionPolicy("plan"),
        workspaceRoot: workspace,
        compaction,
      },
      tools: [],
      system: "base system",
      initialMessages,
      onEvent: (event) => events.push(event),
    });

    assert.equal(first.reason, "completed");
    const compactionEvents = events.filter(
      (event) => event.type === "compaction",
    );
    assert.equal(compactionEvents.length, 1);
    const compactionEvent = compactionEvents[0];
    if (compactionEvent?.type !== "compaction") {
      throw new Error("Expected the run to emit a compaction event.");
    }

    assert.deepEqual(compactionEvent.summary, summary);
    assert.equal(compactionEvent.coveredCount, 5);
    assert.equal(compactionEvent.keptMessages.length, 2);
    assert.deepEqual(compactionEvent.keptMessages[0], initialMessages[5]);
    assert.deepEqual(compactionEvent.keptMessages.at(-1), {
      role: "user",
      parts: [{ type: "text", text: "start the next phase" }],
    });

    const firstRequest = firstProvider.requests[0];
    assert.ok(firstRequest, "Expected the first Run to reach the provider.");
    assert.deepEqual(firstRequest.messages, compactionEvent.keptMessages);
    assert.match(firstRequest.system ?? "", /base system/);
    assert.ok((firstRequest.system ?? "").includes(summary.goal));

    const secondProvider = scriptedProvider(textTurn("Second run finished."));
    const carriedSystem = composeCompactedSystem(
      "base system",
      compactionEvent.summary,
    );
    const second = await runAgent("continue from the summary", {
      execution: {
        provider: secondProvider,
        model: "run-model",
        permissions: createPermissionPolicy("plan"),
        workspaceRoot: workspace,
      },
      tools: [],
      system: carriedSystem,
      initialMessages: compactionEvent.keptMessages,
    });

    assert.equal(second.reason, "completed");
    const secondRequest = secondProvider.requests[0];
    assert.ok(secondRequest, "Expected the second Run to reach the provider.");
    assert.match(secondRequest.system ?? "", /base system/);
    assert.ok((secondRequest.system ?? "").includes(summary.goal));
    assert.ok(
      (secondRequest.system ?? "").includes(summary.decisions[0] ?? ""),
    );
    assert.deepEqual(
      secondRequest.messages.slice(0, compactionEvent.keptMessages.length),
      compactionEvent.keptMessages,
    );
    assert.deepEqual(secondRequest.messages.at(-1), {
      role: "user",
      parts: [{ type: "text", text: "continue from the summary" }],
    });
    assert.ok(second.system?.includes(summary.goal));

    const sessions = path.join(workspace, ".mini-agent", "sessions");
    const store = await SessionStore.create(sessions, {
      model: "run-model",
      profile: "main",
      permissionMode: "plan",
      workspaceRoot: workspace,
      cwd: workspace,
    });

    const beforeCompaction: Message = {
      role: "user",
      parts: [{ type: "text", text: "old context before compaction" }],
    };
    await store.recordMessage(beforeCompaction);
    await store.recordCompaction(compactionEvent);
    const afterCompaction: Message = {
      role: "assistant",
      parts: [{ type: "text", text: "Second run finished." }],
    };
    await store.recordMessage(afterCompaction);

    const recorded = await readSessionRecords(store.path);
    expectRecordTypes(recorded.records, [
      "session_start",
      "message",
      "compaction",
      "message",
    ]);

    const loaded = await SessionStore.load(sessions, store.id);
    assert.deepEqual(loaded.messages, [
      ...compactionEvent.keptMessages,
      afterCompaction,
    ]);
    assert.deepEqual(loaded.compactionSummary, summary);
    assert.deepEqual(loaded.warnings, []);
    // Resume reconstructs from the recorded event; it never re-summarizes.
    assert.equal(summaryProvider.requests.length, 1);
  },
};
