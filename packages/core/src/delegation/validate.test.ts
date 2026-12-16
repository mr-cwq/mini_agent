import { describe, expect, it } from "vitest";
import type { PlanShape } from "./protocol.js";
import { validatePlan } from "./validate.js";

function node(
  id: string,
  overrides: Partial<PlanShape["nodes"][number]> = {},
): PlanShape["nodes"][number] {
  return {
    id,
    type: "explore",
    prompt: "Do the work.",
    dependsOn: [],
    ...overrides,
  };
}

function plan(nodes: PlanShape["nodes"], protocolVersion = 1): PlanShape {
  return { protocolVersion, nodes };
}

function codes(result: ReturnType<typeof validatePlan>): string[] {
  return result.errors.map((error) => error.code);
}

describe("validatePlan", () => {
  it("reports only the version gate for another protocol version", () => {
    const result = validatePlan(plan([node("Bad", { prompt: "" })], 2), {
      permissionMode: "plan",
    });

    expect(codes(result)).toEqual(["protocol_version_unsupported"]);
    expect(result.errors[0]?.details).toMatchObject({ requested: 2 });
  });

  it("reports an empty plan", () => {
    expect(codes(validatePlan(plan([])))).toEqual(["plan_empty"]);
  });

  it("checks every node even beyond the node cap", () => {
    const nodes = Array.from({ length: 9 }, (_, index) => node(`n-${index}`));
    nodes[1] = node("n-0");
    nodes[2] = node("n-2", { prompt: "" });
    nodes[8] = node("n-8", { type: "unknown" });

    const result = validatePlan(plan(nodes));

    expect(codes(result)).toEqual([
      "node_limit_exceeded",
      "duplicate_node_id",
      "empty_prompt",
      "unknown_node_type",
    ]);
    expect(result.errors[0]?.details).toMatchObject({ limit: 8, actual: 9 });
    expect(result.errors[1]?.details).toMatchObject({ firstIndex: 0 });
  });

  it("enforces per-prompt and total-prompt limits in code points", () => {
    const atLimit = "😀".repeat(8_000);
    expect(validatePlan(plan([node("a", { prompt: atLimit })])).ok).toBe(true);

    const overLimit = validatePlan(
      plan([node("a", { prompt: `${atLimit}😀` })]),
    );
    expect(codes(overLimit)).toEqual(["prompt_too_long"]);

    const total = validatePlan(
      plan(
        Array.from({ length: 5 }, (_, index) =>
          node(`n-${index}`, { prompt: atLimit }),
        ),
      ),
    );
    expect(codes(total)).toEqual(["plan_prompt_too_long"]);
    expect(total.errors[0]?.details).toMatchObject({
      limit: 32_000,
      actual: 40_000,
    });
  });

  it("rejects malformed node ids", () => {
    const result = validatePlan(
      plan(["Upper", "1abc", "a--b", "a-", "-a", ""].map((id) => node(id))),
    );

    expect(codes(result)).toEqual([
      "node_id_invalid",
      "node_id_invalid",
      "node_id_invalid",
      "node_id_invalid",
      "node_id_invalid",
      "node_id_invalid",
    ]);
  });

  it("reports duplicate ids at their later occurrences", () => {
    const result = validatePlan(
      plan([node("a"), node("b"), node("a"), node("a")]),
    );

    expect(codes(result)).toEqual(["duplicate_node_id", "duplicate_node_id"]);
    expect(result.errors.map((error) => error.details)).toEqual([
      { firstIndex: 0 },
      { firstIndex: 0 },
    ]);
  });

  it("reports unknown node types with the allowed set", () => {
    const result = validatePlan(plan([node("a", { type: "coder" })]));

    expect(codes(result)).toEqual(["unknown_node_type"]);
    expect(result.errors[0]?.details).toMatchObject({
      allowed: ["explore", "reviewer", "planner", "implementer"],
    });
  });

  it("rejects empty and whitespace-only prompts", () => {
    expect(codes(validatePlan(plan([node("a", { prompt: "" })])))).toEqual([
      "empty_prompt",
    ]);
    expect(
      codes(validatePlan(plan([node("a", { prompt: " \n\t " })]))),
    ).toEqual(["empty_prompt"]);
  });

  it("reports duplicate, self, and unknown dependencies in order", () => {
    const result = validatePlan(
      plan([node("a", { dependsOn: ["b", "b", "a", "missing"] }), node("b")]),
    );

    expect(codes(result)).toEqual([
      "duplicate_dependency",
      "self_dependency",
      "unknown_dependency",
    ]);
  });

  it("treats a dependency on an invalid id as unknown", () => {
    const result = validatePlan(
      plan([node("Bad"), node("consumer", { dependsOn: ["Bad"] })]),
    );

    expect(codes(result)).toEqual(["node_id_invalid", "unknown_dependency"]);
  });

  it("reports one cycle per SCC and treats a self edge separately", () => {
    const result = validatePlan(
      plan([
        node("a", { dependsOn: ["b"] }),
        node("b", { dependsOn: ["a"] }),
        node("c", { dependsOn: ["d"] }),
        node("d", { dependsOn: ["c"] }),
        node("e", { dependsOn: ["e"] }),
      ]),
    );

    expect(codes(result)).toEqual([
      "self_dependency",
      "dependency_cycle",
      "dependency_cycle",
    ]);
    expect(result.errors[1]?.details).toMatchObject({ nodeIds: ["a", "b"] });
    expect(result.errors[2]?.details).toMatchObject({ nodeIds: ["c", "d"] });
  });

  it("rejects implementers in plan mode last", () => {
    const result = validatePlan(
      plan([
        node("Bad"),
        node("build", {
          type: "implementer",
          prompt: "Implement it.",
        }),
      ]),
      { permissionMode: "plan" },
    );

    expect(codes(result)).toEqual([
      "node_id_invalid",
      "plan_mode_implementer_forbidden",
    ]);
  });

  it("allows an implementer outside plan mode", () => {
    expect(
      validatePlan(plan([node("build", { type: "implementer" })]), {
        permissionMode: "ask",
      }).ok,
    ).toBe(true);
  });

  it("accepts every limit exactly at its boundary", () => {
    const nodes = Array.from({ length: 8 }, (_, index) =>
      node(`${"a".repeat(63)}${index}`, { prompt: "x".repeat(4_000) }),
    );

    expect(validatePlan(plan(nodes)).ok).toBe(true);
  });
});
