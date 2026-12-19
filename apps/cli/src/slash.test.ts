import type { SessionSummary } from "@mini-agent/core";
import { describe, expect, it } from "vitest";
import {
  formatModelProfiles,
  formatPermissionMode,
  formatRecentSessions,
  GRAPH_HELP,
  parseGraphSlashCommand,
  parseSlashCommand,
  SLASH_HELP,
  unquoteArgument,
} from "./slash.js";

describe("parseSlashCommand", () => {
  it("returns undefined for input that does not start with a slash", () => {
    expect(parseSlashCommand("")).toBeUndefined();
    expect(parseSlashCommand("hello")).toBeUndefined();
    expect(parseSlashCommand("  model main")).toBeUndefined();
  });

  it("parses known commands with arguments", () => {
    expect(parseSlashCommand("/help")).toEqual({
      name: "help",
      args: [],
      argument: "",
      raw: "/help",
    });
    expect(parseSlashCommand("  /model cheap extra  ")).toEqual({
      name: "model",
      args: ["cheap", "extra"],
      argument: "cheap extra",
      raw: "/model cheap extra",
    });
    expect(parseSlashCommand("/permissions\tplan")).toMatchObject({
      name: "permissions",
      args: ["plan"],
    });
  });

  it("normalizes the command name case", () => {
    expect(parseSlashCommand("/MODEL main")).toMatchObject({
      name: "model",
      args: ["main"],
    });
  });

  it("still parses unknown commands so they are never sent as prompts", () => {
    expect(parseSlashCommand("/wat now")).toEqual({
      name: "unknown",
      command: "wat",
      args: ["now"],
      argument: "now",
      raw: "/wat now",
    });
    expect(parseSlashCommand("/")).toEqual({
      name: "unknown",
      command: "",
      args: [],
      argument: "",
      raw: "/",
    });
  });

  it("preserves interior spaces for path arguments", () => {
    expect(parseSlashCommand("/resume my sessions/prior.jsonl")).toMatchObject({
      name: "resume",
      args: ["my", "sessions/prior.jsonl"],
      argument: "my sessions/prior.jsonl",
    });
    expect(
      parseSlashCommand('/resume "my sessions/prior.jsonl"'),
    ).toMatchObject({ argument: '"my sessions/prior.jsonl"' });
    expect(unquoteArgument('"my sessions/prior.jsonl"')).toBe(
      "my sessions/prior.jsonl",
    );
    expect(unquoteArgument("'a b'")).toBe("a b");
    expect(unquoteArgument("plain")).toBe("plain");
    expect(unquoteArgument('"')).toBe('"');
  });
});

describe("SLASH_HELP", () => {
  it("lists every command with a description", () => {
    for (const command of [
      "help",
      "model",
      "permissions",
      "resume",
      "compact",
      "graph",
    ]) {
      expect(SLASH_HELP).toContain(`/${command}`);
    }
    expect(SLASH_HELP).toContain("Show this help.");
  });
});

describe("parseGraphSlashCommand", () => {
  it("parses help, list, show, and resume forms", () => {
    expect(parseGraphSlashCommand([])).toEqual({ action: "help" });
    expect(parseGraphSlashCommand(["help"])).toEqual({ action: "help" });
    expect(parseGraphSlashCommand(["list"])).toEqual({ action: "list" });
    expect(parseGraphSlashCommand(["show", "plan_123"])).toEqual({
      action: "show",
      planId: "plan_123",
    });
    expect(parseGraphSlashCommand(["resume", "plan_123"])).toEqual({
      action: "resume",
      planId: "plan_123",
      cancel: false,
    });
    expect(parseGraphSlashCommand(["resume", "plan_123", "--cancel"])).toEqual({
      action: "resume",
      planId: "plan_123",
      cancel: true,
    });
    expect(parseGraphSlashCommand(["resume", "--cancel", "plan_123"])).toEqual({
      action: "resume",
      planId: "plan_123",
      cancel: true,
    });
  });

  it("reports clear usage errors for invalid graph commands", () => {
    expect(parseGraphSlashCommand(["show"])).toMatchObject({
      action: "invalid",
      message: expect.stringContaining(GRAPH_HELP),
    });
    expect(parseGraphSlashCommand(["show", "one", "two"])).toMatchObject({
      action: "invalid",
    });
    expect(parseGraphSlashCommand(["resume"])).toMatchObject({
      action: "invalid",
    });
    expect(
      parseGraphSlashCommand(["resume", "plan_1", "--force"]),
    ).toMatchObject({ action: "invalid" });
    expect(parseGraphSlashCommand(["wat"])).toMatchObject({
      action: "invalid",
      message: expect.stringContaining('Unknown /graph subcommand "wat".'),
    });
  });
});

describe("command formatting", () => {
  it("lists profiles and marks the current one", () => {
    expect(formatModelProfiles(["main", "cheap"], "main")).toBe(
      "Model profiles: main, cheap (current: main).",
    );
    expect(formatModelProfiles([], "main")).toContain("(none)");
  });

  it("lists permission modes", () => {
    expect(formatPermissionMode("ask")).toBe(
      "Permission mode: ask. Choices: plan, ask, auto.",
    );
  });

  it("formats recent sessions with id, counts, profile, and path", () => {
    const session: SessionSummary = {
      id: "abcdef12-3456-7890-abcd-ef1234567890",
      createdAt: "2026-12-15T00:00:00.000Z",
      path: "/workspace/.mini-agent/sessions/one.jsonl",
      model: "test-model",
      profile: "main",
      messageCount: 4,
      runCount: 2,
      formatVersion: 2,
    };

    const text = formatRecentSessions([session]);

    expect(text).toContain("Recent sessions:");
    expect(text).toContain("abcdef12");
    expect(text).toContain("main · test-model");
    expect(text).toContain("4 msg");
    expect(text).toContain("2 run(s)");
    expect(text).toContain("one.jsonl");
    expect(formatRecentSessions([])).toBe("Recent sessions: (none)");
  });

  it("includes provider identity and warnings when present", () => {
    const fingerprint = `cf1-${"a".repeat(64)}`;
    const session: SessionSummary = {
      id: "abcdef12-3456-7890-abcd-ef1234567890",
      createdAt: "2026-12-15T00:00:00.000Z",
      path: "/workspace/.mini-agent/sessions/future.jsonl",
      model: "test-model",
      profile: "main",
      messageCount: 0,
      runCount: 0,
      formatVersion: 3,
      provider: {
        connection: "main",
        adapter: "openai-compatible",
        model: "test-model",
        capabilityFingerprint: fingerprint,
      },
      warnings: [
        "Unsupported session format version 3 (maximum supported: 2); only the session header was read.",
      ],
    };

    const text = formatRecentSessions([session]);

    expect(text).toContain("main · test-model");
    expect(text).toContain("provider main · openai-compatible · test-model");
    expect(text).toContain(fingerprint);
    expect(text).toContain("Unsupported session format version 3");
    expect(text).toContain("maximum supported: 2");
  });
});
