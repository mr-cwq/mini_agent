import { describe, expect, it } from "vitest";
import { normalizeAppConfig } from "./config.js";
import {
  DEFAULT_APPLY_MAX_PATCH_BYTES,
  DEFAULT_APPLY_MAX_PATCH_FILES,
} from "./delegation/patch.js";
import { ConfigError } from "./errors.js";

describe("normalizeAppConfig", () => {
  it("applies defaults for an empty application config", () => {
    expect(normalizeAppConfig({})).toEqual({
      maxSteps: 50,
      permissions: "plan",
      compaction: { threshold: 0.8, keepMessages: 6 },
      subagents: { maxTokens: 100_000, timeoutMs: 600_000 },
      delegation: {
        nonGitImplementers: "reject",
        graphMaxTokens: 500_000,
        graphTimeoutMs: 1_800_000,
        applyMaxPatchBytes: DEFAULT_APPLY_MAX_PATCH_BYTES,
        applyMaxPatchFiles: DEFAULT_APPLY_MAX_PATCH_FILES,
      },
    });
  });

  it("applies environment aliases after raw values and overrides last", () => {
    const config = normalizeAppConfig(
      {
        maxSteps: 10,
        permissions: "ask",
        compaction: { threshold: 0.6, keepMessages: 4 },
        subagents: { maxTokens: 50_000, timeoutMs: 120_000 },
      },
      {
        env: {
          MINI_AGENT_PERMISSION_MODE: "auto",
          MINI_AGENT_MAX_STEPS: "30",
          MINI_AGENT_SUBAGENT_MAX_TOKENS: "25000",
          MINI_AGENT_SUBAGENT_TIMEOUT_MS: "30000",
        },
        overrides: { maxSteps: 40 },
      },
    );

    expect(config.maxSteps).toBe(40);
    expect(config.permissions).toBe("auto");
    expect(config.subagents).toEqual({
      maxTokens: 25_000,
      timeoutMs: 30_000,
    });
    expect(config.compaction).toEqual({ threshold: 0.6, keepMessages: 4 });
  });

  it("applies delegation environment aliases", () => {
    const config = normalizeAppConfig(
      { delegation: { graphMaxTokens: 200_000 } },
      {
        env: {
          MINI_AGENT_DELEGATION_NON_GIT_IMPLEMENTERS: "serial-unisolated",
          MINI_AGENT_DELEGATION_GRAPH_MAX_TOKENS: "150000",
          MINI_AGENT_DELEGATION_GRAPH_TIMEOUT_MS: "600000",
          MINI_AGENT_DELEGATION_APPLY_MAX_PATCH_BYTES: "2048",
          MINI_AGENT_DELEGATION_APPLY_MAX_PATCH_FILES: "10",
        },
      },
    );

    expect(config.delegation).toEqual({
      nonGitImplementers: "serial-unisolated",
      graphMaxTokens: 150_000,
      graphTimeoutMs: 600_000,
      applyMaxPatchBytes: 2_048,
      applyMaxPatchFiles: 10,
    });
  });

  it("rejects invalid app values and unknown keys with paths", () => {
    for (const [raw, fragment] of [
      [{ maxSteps: 0 }, "maxSteps"],
      [{ permissions: "always" }, "permissions"],
      [{ compaction: { threshold: 1.5, keepMessages: 0 } }, "compaction"],
      [{ subagents: { maxTokens: 0, timeoutMs: -1 } }, "subagents"],
      [
        { delegation: { nonGitImplementers: "unisolated" } },
        "delegation.nonGitImplementers",
      ],
      [{ unknownSetting: true }, "unknownSetting"],
    ] as const) {
      expect(
        () => normalizeAppConfig(raw as Record<string, unknown>),
        JSON.stringify(raw),
      ).toThrow(ConfigError);
      try {
        normalizeAppConfig(raw as Record<string, unknown>);
      } catch (error) {
        expect((error as Error).message).toContain(fragment);
      }
    }
  });

  it("rejects invalid numeric environment values", () => {
    for (const env of [
      { MINI_AGENT_MAX_STEPS: "abc" },
      { MINI_AGENT_SUBAGENT_MAX_TOKENS: "0" },
      { MINI_AGENT_SUBAGENT_TIMEOUT_MS: "-1" },
      { MINI_AGENT_DELEGATION_GRAPH_MAX_TOKENS: "1.5" },
      { MINI_AGENT_DELEGATION_GRAPH_TIMEOUT_MS: "Infinity" },
    ]) {
      expect(() => normalizeAppConfig({}, { env })).toThrow(ConfigError);
    }
  });
});
