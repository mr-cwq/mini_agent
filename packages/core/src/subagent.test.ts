import { describe, expect, it } from "vitest";
import { buildSubagentPrompt, SUBAGENT_TYPES } from "./subagent.js";

describe("buildSubagentPrompt", () => {
  it("ships every built-in subagent type", () => {
    expect(SUBAGENT_TYPES).toEqual([
      "explore",
      "reviewer",
      "planner",
      "implementer",
    ]);
  });

  it("gives each type a distinct prompt with interpolated context", async () => {
    const prompts = await Promise.all(
      SUBAGENT_TYPES.map((type) =>
        buildSubagentPrompt(type, {
          workspaceRoot: "/workspace/project",
          permissionMode: "plan",
        }),
      ),
    );

    expect(new Set(prompts).size).toBe(SUBAGENT_TYPES.length);

    for (const [index, type] of SUBAGENT_TYPES.entries()) {
      const prompt = prompts[index] ?? "";
      expect(prompt).toContain(`# mini-agent ${type} subagent`);
      expect(prompt).toContain("/workspace/project");
      expect(prompt).toContain("Permission mode: plan");
      expect(prompt).not.toContain("{{workspaceRoot}}");
      expect(prompt).not.toContain("{{permissionMode}}");
      for (const other of SUBAGENT_TYPES) {
        if (other !== type) {
          expect(prompt).not.toContain(`# mini-agent ${other} subagent`);
        }
      }
    }
  });

  it("falls back to an inherited permission mode", async () => {
    const prompt = await buildSubagentPrompt("reviewer", {
      workspaceRoot: "/workspace/project",
    });

    expect(prompt).toContain("Permission mode: inherit");
  });
});
