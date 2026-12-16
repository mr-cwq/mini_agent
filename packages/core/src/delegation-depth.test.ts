import { FakeProvider } from "@mini-agent/providers";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runAgent } from "./loop.js";
import { createPermissionPolicy } from "./permissions.js";
import type { Tool } from "./tool.js";

const probeSchema = z.object({});

function createProbe(observed: {
  depths: number[];
  sinks: Array<unknown>;
}): Tool {
  return {
    name: "depth_probe",
    description: "Records the delegation context.",
    schema: probeSchema,
    readOnly: true,
    async execute(_args, context) {
      observed.depths.push(context.delegation?.runtime.depth ?? -1);
      observed.sinks.push(context.delegation?.runtime.recordSink);
      return { content: "ok" };
    },
  };
}

function provider(): FakeProvider {
  return new FakeProvider([
    {
      toolCalls: [{ id: "call_probe", name: "depth_probe", arguments: {} }],
    },
    { text: "done" },
  ]);
}

describe("runAgent delegation context", () => {
  it("gives the orchestrator depth 0 and its record sink", async () => {
    const observed = { depths: [] as number[], sinks: [] as unknown[] };
    const sink = async (): Promise<void> => undefined;

    await runAgent("go", {
      execution: {
        provider: provider(),
        model: "test-model",
        permissions: createPermissionPolicy("plan"),
        workspaceRoot: process.cwd(),
      },
      tools: [createProbe(observed)],
      onDelegationRecord: sink,
    });

    expect(observed.depths).toEqual([0]);
    expect(observed.sinks).toEqual([sink]);
  });

  it("gives a child Run depth 1 and no graph record sink", async () => {
    const observed = { depths: [] as number[], sinks: [] as unknown[] };

    await runAgent("go", {
      execution: {
        provider: provider(),
        model: "test-model",
        permissions: createPermissionPolicy("plan"),
        workspaceRoot: process.cwd(),
      },
      tools: [createProbe(observed)],
      delegationDepth: 1,
    });

    expect(observed.depths).toEqual([1]);
    expect(observed.sinks).toEqual([undefined]);
  });
});
