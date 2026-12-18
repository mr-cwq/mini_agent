import { describe, expect, it } from "vitest";
import { GraphRecorder, SessionNotDurableError } from "./recorder.js";
import type { GraphRecord } from "./records.js";

const PLAN_ID = "plan_0123456789ABCDEFGHJKMNPQRS";

/** Advances one second per read so timestamps are deterministic. */
function stepClock() {
  let millis = Date.parse("2026-12-16T00:00:00.000Z");
  return {
    nowIso(): string {
      const iso = new Date(millis).toISOString();
      millis += 1_000;
      return iso;
    },
  };
}

function collectingSink() {
  const records: GraphRecord[] = [];
  return {
    records,
    sink: async (record: GraphRecord): Promise<void> => {
      records.push(record);
    },
  };
}

describe("GraphRecorder", () => {
  it("stamps sequential records for the first attempt", async () => {
    const { records, sink } = collectingSink();
    const recorder = new GraphRecorder({
      planId: PLAN_ID,
      clock: stepClock(),
      sink,
    });

    await recorder.record({
      type: "node_started",
      nodeId: "scan",
      attempt: 1,
      subagentType: "explore",
      kind: "read-only",
      resumed: false,
      startedAt: "2026-12-16T00:00:01.000Z",
    });
    await recorder.record({
      type: "node_finished",
      nodeId: "scan",
      attempt: 1,
      status: "completed",
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      startedAt: "2026-12-16T00:00:01.000Z",
      finishedAt: "2026-12-16T00:00:02.000Z",
      durationMs: 1_000,
    });

    expect(records).toHaveLength(2);
    expect(records.map((record) => record.graphSeq)).toEqual([1, 2]);
    expect(records.map((record) => record.graphAttempt)).toEqual([1, 1]);
    expect(records.map((record) => record.planId)).toEqual([PLAN_ID, PLAN_ID]);
    expect(records.map((record) => record.recordVersion)).toEqual([1, 1]);
    expect(records.map((record) => record.at)).toEqual([
      "2026-12-16T00:00:00.000Z",
      "2026-12-16T00:00:01.000Z",
    ]);
    expect(recorder.graphAttempt).toBe(1);
  });

  it("continues graphSeq and graphAttempt when seeded for a later attempt", async () => {
    const { records, sink } = collectingSink();
    const recorder = new GraphRecorder({
      planId: PLAN_ID,
      clock: stepClock(),
      sink,
      graphAttempt: 2,
      nextGraphSeq: 5,
    });

    await recorder.record({
      type: "graph_resumed",
      priorGraphAttempt: 1,
      resumeAction: "continue",
    });
    await recorder.record({
      type: "cancel_requested",
      source: "parent_run",
    });

    expect(records).toMatchObject([
      {
        type: "graph_resumed",
        recordVersion: 1,
        planId: PLAN_ID,
        graphAttempt: 2,
        graphSeq: 5,
        priorGraphAttempt: 1,
        resumeAction: "continue",
      },
      {
        type: "cancel_requested",
        recordVersion: 1,
        planId: PLAN_ID,
        graphAttempt: 2,
        graphSeq: 6,
        source: "parent_run",
      },
    ]);
  });

  it("awaits each append before the next record is assigned a sequence", async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const sink = async (record: GraphRecord): Promise<void> => {
      order.push(`start:${record.graphSeq}`);
      if (record.graphSeq === 1) {
        await firstGate;
      }
      order.push(`end:${record.graphSeq}`);
    };
    const recorder = new GraphRecorder({
      planId: PLAN_ID,
      clock: stepClock(),
      sink,
    });

    const first = recorder.record({ type: "cancel_requested", source: "user" });
    const second = recorder.record({
      type: "graph_resumed",
      priorGraphAttempt: 1,
      resumeAction: "cancel",
    });

    await Promise.resolve();
    expect(order).toEqual(["start:1"]);

    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(["start:1", "end:1", "start:2", "end:2"]);
  });

  it("fails closed when an append fails and never calls the sink again", async () => {
    const calls: GraphRecord[] = [];
    const sink = async (record: GraphRecord): Promise<void> => {
      calls.push(record);
      throw new Error("disk full");
    };
    const recorder = new GraphRecorder({
      planId: PLAN_ID,
      clock: stepClock(),
      sink,
    });

    const error = await recorder
      .record({ type: "cancel_requested", source: "parent_run" })
      .then(
        () => undefined,
        (rejection: unknown) => rejection,
      );

    expect(error).toBeInstanceOf(SessionNotDurableError);
    expect(error).toMatchObject({
      code: "session_not_durable",
      planId: PLAN_ID,
    });
    expect((error as SessionNotDurableError).message).toContain("disk full");

    // A later attempt fails with the same error and never touches the sink.
    await expect(
      recorder.record({
        type: "graph_resumed",
        priorGraphAttempt: 1,
        resumeAction: "continue",
      }),
    ).rejects.toBe(error);
    expect(calls).toHaveLength(1);
  });

  it("rejects an invalid graph attempt or starting sequence", () => {
    const options = { planId: PLAN_ID, clock: stepClock() };
    expect(() => new GraphRecorder({ ...options, graphAttempt: 0 })).toThrow();
    expect(() => new GraphRecorder({ ...options, nextGraphSeq: 0 })).toThrow();
    expect(
      () => new GraphRecorder({ ...options, nextGraphSeq: 1.5 }),
    ).toThrow();
  });

  it("stamps and returns records even without a sink", async () => {
    const recorder = new GraphRecorder({
      planId: PLAN_ID,
      clock: stepClock(),
    });

    const first = await recorder.record({
      type: "cancel_requested",
      source: "parent_run",
    });
    const second = await recorder.record({
      type: "graph_resumed",
      priorGraphAttempt: 1,
      resumeAction: "continue",
    });

    expect(first).toMatchObject({
      type: "cancel_requested",
      recordVersion: 1,
      planId: PLAN_ID,
      graphAttempt: 1,
      graphSeq: 1,
      at: "2026-12-16T00:00:00.000Z",
      source: "parent_run",
    });
    expect(second).toMatchObject({
      type: "graph_resumed",
      graphSeq: 2,
      at: "2026-12-16T00:00:01.000Z",
      priorGraphAttempt: 1,
      resumeAction: "continue",
    });
  });

  it("returns the same stamped record committed to the sink", async () => {
    const { records, sink } = collectingSink();
    const recorder = new GraphRecorder({
      planId: PLAN_ID,
      clock: stepClock(),
      sink,
    });

    const returned = await recorder.record({
      type: "cancel_requested",
      source: "user",
    });

    expect(records).toEqual([returned]);
  });
});
