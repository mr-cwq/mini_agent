import { describe, expect, it } from "vitest";
import { parseToolArguments, type Tool } from "../tool.js";
import { PLAN_LIMITS, type PlanShape, planShapeSchema } from "./protocol.js";

const planTool: Tool = {
  name: "task_plan",
  description: "Submit a delegation plan.",
  schema: planShapeSchema,
  readOnly: true,
  async execute() {
    return { content: "ok" };
  },
};

function plan(overrides: Partial<PlanShape> = {}): unknown {
  return {
    protocolVersion: 1,
    nodes: [
      {
        id: "inspect",
        type: "explore",
        prompt: "Inspect the workspace.",
        dependsOn: [],
      },
    ],
    ...overrides,
  };
}

describe("planShapeSchema", () => {
  it("accepts a minimal plan", () => {
    expect(planShapeSchema.safeParse(plan()).success).toBe(true);
  });

  it("leaves malformed JSON and unknown fields to the generic parser", () => {
    expect(parseToolArguments(planTool, "{not json").ok).toBe(false);
    expect(
      parseToolArguments(
        planTool,
        JSON.stringify({ ...(plan() as object), planId: "plan_x" }),
      ).ok,
    ).toBe(false);
  });

  it("rejects unknown plan and node fields", () => {
    expect(
      planShapeSchema.safeParse({ ...(plan() as object), planId: "plan_x" })
        .success,
    ).toBe(false);
    expect(
      planShapeSchema.safeParse({
        protocolVersion: 1,
        nodes: [
          {
            id: "inspect",
            type: "explore",
            prompt: "Inspect.",
            dependsOn: [],
            budget: 1,
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("rejects a non-integer protocol version and wrong value types", () => {
    expect(
      planShapeSchema.safeParse(plan({ protocolVersion: "1" as never }))
        .success,
    ).toBe(false);
    expect(
      planShapeSchema.safeParse(plan({ protocolVersion: 1.5 })).success,
    ).toBe(false);
    expect(
      planShapeSchema.safeParse({
        protocolVersion: 1,
        nodes: [{ id: 1, type: "explore", prompt: "x", dependsOn: [] }],
      }).success,
    ).toBe(false);
  });

  it("leaves semantic violations inside the safety bounds to validation", () => {
    const nineNodes = Array.from({ length: 9 }, (_, index) => ({
      id: `node-${index}`,
      type: "explore",
      prompt: "x".repeat(9_000),
      dependsOn: [],
    }));
    expect(
      planShapeSchema.safeParse({ protocolVersion: 1, nodes: nineNodes })
        .success,
    ).toBe(true);
    expect(
      planShapeSchema.safeParse({
        protocolVersion: 1,
        nodes: [{ id: "UPPER", type: "unknown", prompt: "x", dependsOn: [] }],
      }).success,
    ).toBe(true);
  });

  it("bounds argument parsing with safety-only caps", () => {
    expect(
      planShapeSchema.safeParse({
        protocolVersion: 1,
        nodes: Array.from(
          { length: PLAN_LIMITS.maxInputNodes + 1 },
          (_, i) => ({
            id: `n-${i}`,
            type: "explore",
            prompt: "x",
            dependsOn: [],
          }),
        ),
      }).success,
    ).toBe(false);

    expect(
      planShapeSchema.safeParse({
        protocolVersion: 1,
        nodes: [
          {
            id: "inspect",
            type: "explore",
            prompt: "x",
            dependsOn: Array.from(
              { length: PLAN_LIMITS.maxInputDependencies + 1 },
              (_, i) => `n-${i}`,
            ),
          },
        ],
      }).success,
    ).toBe(false);

    expect(
      planShapeSchema.safeParse({
        protocolVersion: 1,
        nodes: [
          {
            id: "inspect",
            type: "explore",
            prompt: "x".repeat(PLAN_LIMITS.maxInputStringLength + 1),
            dependsOn: [],
          },
        ],
      }).success,
    ).toBe(false);
  });
});
