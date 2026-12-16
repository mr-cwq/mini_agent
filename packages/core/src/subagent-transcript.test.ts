import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { graphNodeTranscriptPath, SubagentTranscript } from "./subagent.js";

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-transcript-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

describe("graph node transcripts", () => {
  it("keys the path by plan, node, and attempt", () => {
    const filePath = graphNodeTranscriptPath(workspace, "session_1", {
      planId: "plan_abc",
      nodeId: "node-a",
      attempt: 2,
    });

    expect(filePath).toBe(
      path.join(
        workspace,
        ".mini-agent",
        "subagents",
        "session_1",
        "plan_abc",
        "node-a",
        "attempt-2.jsonl",
      ),
    );
  });

  it("never lets a graph transcript segment escape agent state", () => {
    const filePath = graphNodeTranscriptPath(workspace, "..", {
      planId: "..",
      nodeId: "..",
      attempt: 1,
    });

    expect(filePath).toBe(
      path.join(
        workspace,
        ".mini-agent",
        "subagents",
        "delegation",
        "delegation",
        "delegation",
        "attempt-1.jsonl",
      ),
    );
  });

  it("creates a graph transcript with a POSIX relative path and node identity", async () => {
    const transcript = await SubagentTranscript.createForGraphNode({
      workspaceRoot: workspace,
      sessionId: "session_1",
      planId: "plan_abc",
      nodeId: "node-a",
      attempt: 1,
      subagentType: "explore",
      prompt: "Find the needle.",
    });

    expect(transcript.relativePath).toBe(
      ".mini-agent/subagents/session_1/plan_abc/node-a/attempt-1.jsonl",
    );

    const records = (await readFile(transcript.path, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(records[0]).toMatchObject({
      type: "subagent_start",
      subagentType: "explore",
      sessionId: "session_1",
      planId: "plan_abc",
      nodeId: "node-a",
      attempt: 1,
      prompt: "Find the needle.",
    });
    expect(records[0]).not.toHaveProperty("toolCallId");
  });
});
