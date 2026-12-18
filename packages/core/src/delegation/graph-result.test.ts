import { describe, expect, it } from "vitest";
import {
  type GraphNodeResultInput,
  GraphResultError,
  type GraphResultInput,
  projectGraphResult,
} from "./graph-result.js";
import { jsonByteLength } from "./text.js";

const usage = {
  inputTokens: 10,
  outputTokens: 5,
  totalTokens: 15,
};

const timings = {
  startedAt: "2026-01-01T00:00:00.000Z",
  finishedAt: "2026-01-01T00:00:01.000Z",
  durationMs: 1_000,
};

function node(
  overrides: Partial<GraphNodeResultInput> &
    Pick<GraphNodeResultInput, "id" | "type">,
): GraphNodeResultInput {
  return {
    status: "completed",
    apply: { status: "not_applicable" },
    usage,
    timings,
    transcriptPath: null,
    envelope: { status: "completed", summary: `Summary for ${overrides.id}.` },
    error: null,
    ...overrides,
  };
}

function input(overrides: Partial<GraphResultInput> = {}): GraphResultInput {
  return {
    planId: "plan_x",
    status: "completed",
    usage,
    timings,
    nodes: [
      node({
        id: "a",
        type: "explore",
        transcriptPath: ".mini-agent/subagents/s/plan_x/a/attempt-1.jsonl",
        envelope: {
          status: "completed",
          summary: "Found it.",
          findings: ["src/a.ts has the needle"],
        },
      }),
      node({
        id: "b",
        type: "implementer",
        apply: { status: "applied" },
        envelope: { status: "completed", summary: "Built it." },
      }),
    ],
    ...overrides,
  };
}

describe("projectGraphResult", () => {
  it("projects node entries in plan order with counts and a deterministic summary", () => {
    const result = projectGraphResult(input());

    expect(result.protocolVersion).toBe(1);
    expect(result.planId).toBe("plan_x");
    expect(result.status).toBe("completed");
    expect(result.counts).toEqual({
      total: 2,
      nodes: {
        pending: 0,
        ready: 0,
        running: 0,
        completed: 2,
        failed: 0,
        blocked: 0,
        cancelled: 0,
        budget_exceeded: 0,
        interrupted: 0,
      },
      apply: {
        not_applicable: 1,
        pending: 0,
        running: 0,
        applied: 1,
        conflict: 0,
        failed: 0,
        skipped: 0,
      },
    });
    expect(result.nodes.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(result.nodes[0]).toMatchObject({
      id: "a",
      type: "explore",
      status: "completed",
      apply: {
        status: "not_applicable",
        error: null,
        conflictRef: null,
      },
      error: null,
    });
    expect(result.nodes[1]).toMatchObject({
      id: "b",
      type: "implementer",
      apply: { status: "applied" },
    });
    expect(result.summary).toContain("plan_x");
    expect(result.summary).toContain("completed");
    expect(result.summary).toContain("- a explore: completed");
    expect(result.summary).toContain(
      "- b implementer: completed; apply applied",
    );
    expect(result.summary).not.toContain(timings.startedAt);
    expect(result.summary).not.toContain("1000");
  });

  it("caps envelope fields and records what was omitted", () => {
    const result = projectGraphResult(
      input({
        nodes: [
          node({
            id: "a",
            type: "explore",
            envelope: {
              status: "completed",
              summary: "s".repeat(5_000),
              findings: Array.from({ length: 25 }, (_, index) => `f${index}`),
              files_touched: Array.from(
                { length: 60 },
                (_, index) => `file${index}`,
              ),
              next_steps: Array.from(
                { length: 12 },
                (_, index) => `step${index}`,
              ),
              error: "e".repeat(1_500),
            },
          }),
        ],
      }),
    );

    const entry = result.nodes[0];
    expect(entry?.envelope?.summary).toHaveLength(2_000);
    expect(entry?.envelope?.findings).toHaveLength(20);
    expect(entry?.envelope?.files_touched).toHaveLength(50);
    expect(entry?.envelope?.next_steps).toHaveLength(10);
    expect(entry?.envelope?.error).toHaveLength(1_000);
    expect(entry?.omitted).toEqual({
      findings: 5,
      filesTouched: 10,
      nextSteps: 2,
      summaryShortened: true,
    });
  });

  it("truncates individual items without counting them as omitted", () => {
    const result = projectGraphResult(
      input({
        nodes: [
          node({
            id: "a",
            type: "explore",
            envelope: {
              status: "completed",
              summary: "Found it.",
              findings: ["x".repeat(600)],
            },
          }),
        ],
      }),
    );

    expect(result.nodes[0]?.envelope?.findings?.[0]).toHaveLength(500);
    expect(result.nodes[0]?.omitted).toBeUndefined();
  });

  it("reduces a pathological node entry to its byte cap", () => {
    const long = "x".repeat(500);
    const transcriptPath = ".mini-agent/subagents/s/plan_x/a/attempt-1.jsonl";
    const result = projectGraphResult(
      input({
        nodes: [
          node({
            id: "a",
            type: "explore",
            transcriptPath,
            error: { code: "subagent_error", message: "m".repeat(1_000) },
            envelope: {
              status: "completed",
              summary: "s".repeat(2_000),
              findings: Array.from({ length: 20 }, () => long),
              files_touched: Array.from({ length: 50 }, () => long),
              next_steps: Array.from({ length: 10 }, () => long),
              error: "e".repeat(1_000),
            },
          }),
        ],
      }),
    );

    const entry = result.nodes[0];
    expect(entry).toBeDefined();
    if (!entry) {
      throw new Error("Expected a projected node.");
    }

    expect(jsonByteLength(entry)).toBeLessThanOrEqual(8_192);
    expect(entry.transcriptPath).toBe(transcriptPath);
    expect(entry.error?.code).toBe("subagent_error");
    expect(entry.omitted?.findings).toBeGreaterThan(0);
    expect(entry.omitted?.filesTouched).toBeGreaterThan(0);
    expect(entry.omitted?.nextSteps).toBeGreaterThan(0);
    expect(result.truncation).toBeUndefined();
  });

  it("caps node and apply error messages", () => {
    const result = projectGraphResult(
      input({
        status: "partial",
        nodes: [
          node({
            id: "a",
            type: "explore",
            status: "failed",
            apply: {
              status: "skipped",
              error: { code: "apply_failed", message: "a".repeat(1_500) },
            },
            error: { code: "subagent_error", message: "m".repeat(1_500) },
          }),
        ],
      }),
    );

    expect(result.nodes[0]?.error?.message).toHaveLength(1_000);
    expect(result.nodes[0]?.apply.error?.message).toHaveLength(1_000);
  });

  it("projects optional apply reasons and caps them", () => {
    const reason = "r".repeat(500);
    const result = projectGraphResult(
      input({
        status: "partial",
        nodes: [
          node({
            id: "b",
            type: "implementer",
            status: "completed",
            apply: {
              status: "conflict",
              reason,
              error: { code: "apply_conflict", message: "Patch conflict." },
              conflictRef: "conflict.json",
            },
          }),
        ],
      }),
    );

    expect(result.nodes[0]?.apply.reason).toHaveLength(200);
    expect(result.nodes[0]?.apply.reason?.endsWith("…")).toBe(true);
    expect(result.summary).toContain(
      "- b implementer: completed; apply conflict; apply_conflict",
    );
  });

  it("preserves structured node error details", () => {
    const result = projectGraphResult(
      input({
        status: "failed",
        nodes: [
          node({
            id: "a",
            type: "explore",
            status: "budget_exceeded",
            envelope: null,
            error: {
              code: "node_budget_exceeded",
              message: "Node exhausted its budget.",
              details: { dimension: "tokens" },
            },
          }),
          node({
            id: "b",
            type: "explore",
            status: "blocked",
            envelope: null,
            blockedBy: ["a"],
            error: {
              code: "blocked_by_dependency",
              message: "Node was blocked.",
              details: { upstreamIds: ["a"] },
            },
          }),
        ],
      }),
    );

    expect(result.nodes[0]?.error?.details).toEqual({ dimension: "tokens" });
    expect(result.nodes[1]?.error?.details).toEqual({ upstreamIds: ["a"] });
  });

  it("keeps error details when whole-result reduction shortens messages", () => {
    const transcriptPath = `.mini-agent/${"p".repeat(5_000)}.jsonl`;
    const nodes = Array.from({ length: 8 }, (_, index) =>
      node({
        id: `n-${index}`,
        type: "explore",
        status: "budget_exceeded",
        transcriptPath,
        envelope: null,
        error: {
          code: "node_budget_exceeded",
          message: "m".repeat(1_000),
          details: { dimension: "time" },
        },
      }),
    );

    const result = projectGraphResult(input({ status: "failed", nodes }));

    expect(result.truncation?.rounds).toContain("shorten_node_errors");
    expect(
      result.nodes.every((entry) => entry.error?.message.length === 200),
    ).toBe(true);
    expect(
      result.nodes.every((entry) => entry.error?.details?.dimension === "time"),
    ).toBe(true);
    expect(jsonByteLength(result)).toBeLessThanOrEqual(49_152);
  });

  it("never truncates the transcript path", () => {
    const transcriptPath = `.mini-agent/subagents/${"p".repeat(4_000)}.jsonl`;
    const result = projectGraphResult(
      input({
        nodes: [node({ id: "a", type: "explore", transcriptPath })],
      }),
    );

    expect(result.nodes[0]?.transcriptPath).toBe(transcriptPath);
  });

  it("reduces a pathological whole result to its byte cap", () => {
    const long = "x".repeat(500);
    const transcriptPath = `.mini-agent/subagents/${"p".repeat(3_000)}.jsonl`;
    const nodes = Array.from({ length: 8 }, (_, index) =>
      node({
        id: `n-${index}`,
        type: index % 2 === 0 ? "explore" : "implementer",
        apply:
          index % 2 === 0
            ? { status: "not_applicable" }
            : {
                status: "applied",
                error: { code: "apply_failed", message: "a".repeat(1_000) },
              },
        transcriptPath,
        error: { code: "subagent_error", message: "m".repeat(1_000) },
        envelope: {
          status: "completed",
          summary: "s".repeat(2_000),
          findings: Array.from({ length: 20 }, () => long),
          files_touched: Array.from({ length: 50 }, () => long),
          next_steps: Array.from({ length: 10 }, () => long),
          error: "e".repeat(1_000),
        },
      }),
    );

    const result = projectGraphResult(input({ nodes }));

    expect(jsonByteLength(result)).toBeLessThanOrEqual(49_152);
    expect(result.truncation?.applied).toBe(true);
    expect(result.nodes).toHaveLength(8);
    expect(result.nodes.map((entry) => entry.id)).toEqual(
      nodes.map((entry) => entry.id),
    );
    expect(result.counts.total).toBe(8);
    expect(() => JSON.parse(JSON.stringify(result))).not.toThrow();
  });

  it("caps warnings and records the dropped count", () => {
    const warnings = Array.from(
      { length: 12 },
      (_, index) => `warning ${index} ${"w".repeat(600)}`,
    );
    const result = projectGraphResult(input({ warnings }));

    expect(result.warnings).toHaveLength(10);
    expect(result.warnings?.at(-1)).toBe("3 more warnings omitted.");
    expect(
      result.warnings?.every((warning) => Array.from(warning).length <= 500),
    ).toBe(true);
  });

  it("is deterministic for the same outcome", () => {
    const first = projectGraphResult(input());
    const second = projectGraphResult(input());

    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });

  it("reduces identically when only ids, timestamps, and transcripts differ", () => {
    const base = input();
    const variant = input({
      nodes: base.nodes.map((entry, index) => ({
        ...entry,
        id: index === 0 ? "c" : "d",
        timings: {
          ...entry.timings,
          startedAt: "2027-01-01T00:00:00.000Z",
          finishedAt: "2027-01-01T00:00:01.000Z",
        },
        transcriptPath: entry.transcriptPath
          ? entry.transcriptPath.replace("plan_x", "plan_y")
          : null,
      })),
    });

    const first = projectGraphResult(base);
    const second = projectGraphResult(variant);
    const stable = (entry: (typeof first.nodes)[number]) => ({
      type: entry.type,
      status: entry.status,
      apply: entry.apply,
      usage: entry.usage,
      envelope: entry.envelope,
      error: entry.error,
      ...(entry.blockedBy !== undefined ? { blockedBy: entry.blockedBy } : {}),
      ...(entry.omitted !== undefined ? { omitted: entry.omitted } : {}),
    });

    expect(second.counts).toEqual(first.counts);
    expect(second.truncation).toEqual(first.truncation);
    expect(second.nodes.map(stable)).toEqual(first.nodes.map(stable));
  });

  it("keeps the summary within 4,000 code points", () => {
    const nodes = Array.from({ length: 8 }, (_, index) =>
      node({
        id: `${"a".repeat(63)}${index}`,
        type: "explore",
        error: { code: `code-${index}-${"c".repeat(1_000)}`, message: "m" },
      }),
    );
    const result = projectGraphResult(input({ nodes }));

    expect(Array.from(result.summary).length).toBeLessThanOrEqual(4_000);
  });

  it("records summary line drops when the summary cannot fit", () => {
    const nodes = Array.from({ length: 8 }, (_, index) =>
      node({ id: `n-${index}`, type: "explore" }),
    );
    const result = projectGraphResult(
      input({
        planId: `plan_${"p".repeat(3_800)}`,
        nodes,
      }),
    );

    expect(result.truncation?.rounds).toContain("summary_drop_lines");
    expect(Array.from(result.summary).length).toBeLessThanOrEqual(4_000);
    expect(result.summary).toContain("node lines omitted");
  });

  it("stays valid and bounded across generated pathological outcomes", () => {
    let seed = 0x1234_5678;
    const random = (): number => {
      seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
      return seed / 0x1_0000_0000;
    };
    const alphabet = ["x", "é", "😀", "中", "\n", "\t", "\u0000"];
    const text = (max: number): string => {
      const length = Math.floor(random() * max);
      let value = "";
      for (let index = 0; index < length; index += 1) {
        value += alphabet[Math.floor(random() * alphabet.length)] ?? "x";
      }
      return value;
    };

    for (let caseIndex = 0; caseIndex < 40; caseIndex += 1) {
      const nodeCount = 1 + Math.floor(random() * 8);
      const nodes = Array.from({ length: nodeCount }, (_, index) => {
        const status =
          random() < 0.7 ? "completed" : random() < 0.5 ? "failed" : "blocked";
        return node({
          id: `n-${caseIndex}-${index}`,
          type: random() < 0.5 ? "explore" : "implementer",
          status,
          apply:
            random() < 0.5
              ? { status: "not_applicable" }
              : {
                  status: random() < 0.5 ? "applied" : "conflict",
                  error: {
                    code: "apply_conflict",
                    message: text(600),
                  },
                  conflictRef: text(200),
                },
          transcriptPath:
            random() < 0.5 ? null : `.mini-agent/${text(400)}.jsonl`,
          envelope:
            random() < 0.2
              ? null
              : {
                  status: "completed",
                  summary: text(3_000),
                  findings: Array.from({ length: 30 }, () => text(700)),
                  files_touched: Array.from({ length: 60 }, () => text(400)),
                  next_steps: Array.from({ length: 20 }, () => text(700)),
                  error: text(1_500),
                },
          error:
            random() < 0.5
              ? null
              : { code: "subagent_error", message: text(600) },
          blockedBy: status === "blocked" ? ["upstream"] : undefined,
        });
      });

      const result = projectGraphResult(
        input({
          status: random() < 0.7 ? "completed" : "partial",
          nodes,
          warnings:
            random() < 0.5 ? [] : Array.from({ length: 12 }, () => text(600)),
        }),
      );

      expect(jsonByteLength(result)).toBeLessThanOrEqual(49_152);
      expect(() => JSON.parse(JSON.stringify(result))).not.toThrow();
      expect(result.nodes).toHaveLength(nodeCount);
      expect(result.nodes.map((entry) => entry.id)).toEqual(
        nodes.map((entry) => entry.id),
      );
      expect(
        Object.values(result.counts.nodes).reduce(
          (total, count) => total + count,
          0,
        ),
      ).toBe(nodeCount);
      expect(
        Object.values(result.counts.apply).reduce(
          (total, count) => total + count,
          0,
        ),
      ).toBe(nodeCount);
    }
  });

  it("projects optional bounded worktree evidence and keeps it through reduction", () => {
    const worktree = {
      path: ".mini-agent/worktrees/plan_x/node-impl/attempt-1",
      baselineFingerprint: `bl1-${"c".repeat(64)}`,
      status: "preserved" as const,
    };
    const result = projectGraphResult(
      input({
        nodes: [
          node({
            id: "impl",
            type: "implementer",
            worktree,
            envelope: {
              status: "completed",
              summary: "s".repeat(2_000),
              findings: Array.from({ length: 20 }, () => "x".repeat(500)),
            },
            error: { code: "subagent_error", message: "m".repeat(1_000) },
          }),
          node({ id: "read", type: "explore" }),
        ],
      }),
    );

    expect(result.nodes[0]?.worktree).toEqual(worktree);
    expect(result.nodes[1]).not.toHaveProperty("worktree");
    expect(result.summary).not.toContain(worktree.baselineFingerprint);
  });

  it("rejects invalid worktree evidence instead of emitting misleading pointers", () => {
    expect(() =>
      projectGraphResult(
        input({
          nodes: [
            node({
              id: "impl",
              type: "implementer",
              worktree: {
                path: "../escape",
                baselineFingerprint: `bl1-${"c".repeat(64)}`,
                status: "preserved",
              },
            }),
          ],
        }),
      ),
    ).toThrow(GraphResultError);

    expect(() =>
      projectGraphResult(
        input({
          nodes: [
            node({
              id: "impl",
              type: "implementer",
              worktree: {
                path: `.mini-agent/${"p".repeat(300)}`,
                baselineFingerprint: `bl1-${"c".repeat(64)}`,
                status: "preserved",
              },
            }),
          ],
        }),
      ),
    ).toThrow(GraphResultError);
  });

  it("rejects a running status", () => {
    expect(() => projectGraphResult(input({ status: "running" }))).toThrow(
      GraphResultError,
    );
  });

  it("throws when a node cannot fit without truncatable content", () => {
    const transcriptPath = `.mini-agent/${"p".repeat(9_000)}.jsonl`;

    expect(() =>
      projectGraphResult(
        input({
          nodes: [node({ id: "a", type: "explore", transcriptPath })],
        }),
      ),
    ).toThrow(GraphResultError);
  });

  it("throws when the whole result cannot fit", () => {
    const transcriptPath = `.mini-agent/${"p".repeat(6_000)}.jsonl`;
    const nodes = Array.from({ length: 8 }, (_, index) =>
      node({ id: `n-${index}`, type: "explore", transcriptPath }),
    );

    expect(() => projectGraphResult(input({ nodes }))).toThrow(
      GraphResultError,
    );
  });

  it("keeps bounded envelopes and transcript pointers for parent synthesis (PS-01)", () => {
    const nodes = Array.from({ length: 8 }, (_, index) =>
      node({
        id: `n-${index}`,
        type: "explore",
        transcriptPath: `.mini-agent/delegation/plan_x/node-n-${index}/attempt-1/transcript.jsonl`,
        envelope: {
          status: "completed",
          summary: `node ${index} `.concat("s".repeat(3_000)),
          findings: Array.from({ length: 20 }, () => "f".repeat(600)),
          files_touched: Array.from({ length: 50 }, () => "p".repeat(350)),
          next_steps: Array.from({ length: 10 }, () => "n".repeat(600)),
        },
      }),
    );

    const result = projectGraphResult(input({ nodes }));

    expect(jsonByteLength(result)).toBeLessThanOrEqual(49_152);
    expect(result).not.toHaveProperty("report");
    expect(result.nodes).toHaveLength(8);
    for (const [index, entry] of result.nodes.entries()) {
      expect(entry.id).toBe(`n-${index}`);
      expect(entry.envelope).not.toBeNull();
      expect(entry.transcriptPath).toBe(
        `.mini-agent/delegation/plan_x/node-n-${index}/attempt-1/transcript.jsonl`,
      );
    }
    expect(result.summary).not.toContain(timings.startedAt);
    expect(result.summary).not.toContain(String(timings.durationMs));
  });
});
