import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  archiveGraphNodeTranscript,
  graphNodeTranscriptArchivePath,
  graphNodeTranscriptPath,
  SubagentTranscript,
} from "./subagent.js";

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

  it("prefixes Windows-reserved transcript segments safely", () => {
    const filePath = graphNodeTranscriptPath(workspace, "con", {
      planId: "aux",
      nodeId: "nul",
      attempt: 1,
    });

    expect(filePath).toBe(
      path.join(
        workspace,
        ".mini-agent",
        "subagents",
        "_con",
        "_aux",
        "_nul",
        "attempt-1.jsonl",
      ),
    );
  });

  it("archives a live transcript atomically at the canonical path", async () => {
    const sourceDirectory = path.join(workspace, "tmp");
    await mkdir(sourceDirectory, { recursive: true });
    const sourcePath = path.join(sourceDirectory, "live.jsonl");
    await writeFile(sourcePath, '{"type":"subagent_start"}\n', "utf8");

    const archived = await archiveGraphNodeTranscript({
      sourcePath,
      workspaceRoot: workspace,
      planId: "plan_abc",
      nodeId: "node-a",
      attempt: 2,
    });

    expect(archived).toBe(
      graphNodeTranscriptArchivePath("plan_abc", "node-a", 2),
    );
    expect(archived).toBe(
      ".mini-agent/delegation/plan_abc/node-node-a/attempt-2/transcript.jsonl",
    );
    const target = path.join(workspace, ...archived.split("/"));
    await expect(readFile(target, "utf8")).resolves.toBe(
      '{"type":"subagent_start"}\n',
    );
    await expect(readFile(sourcePath, "utf8")).resolves.toBe(
      '{"type":"subagent_start"}\n',
    );
    if (process.platform !== "win32") {
      // Windows does not enforce POSIX file modes; the profile ACL applies.
      expect((await stat(target)).mode & 0o777).toBe(0o600);
    }
  });

  it("rejects an invalid archive attempt", () => {
    expect(() =>
      graphNodeTranscriptArchivePath("plan_abc", "node-a", 0),
    ).toThrow();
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

describe("transcript citation persistence", () => {
  it("round-trips citations and rejects malformed writes", async () => {
    const transcript = await SubagentTranscript.create({
      workspaceRoot: workspace,
      sessionId: "session_1",
      toolCallId: "call_1",
      subagentType: "explore",
      prompt: "Find citations.",
    });
    const message = {
      role: "assistant" as const,
      parts: [
        {
          type: "text" as const,
          text: "answer",
          citations: [
            {
              url: "https://example.test/source",
              title: "Example",
              startIndex: 0,
              endIndex: 4,
            },
          ],
        },
      ],
    };

    await transcript.recordMessage(message);
    await transcript.flush();

    const read = await transcript.read();
    expect(read.warnings).toEqual([]);
    expect(read.messages).toEqual([message]);

    const malformed = {
      role: "assistant",
      parts: [
        {
          type: "text",
          text: "bad",
          citations: [{ title: "bad\ncontrol" }],
        },
      ],
    } as unknown as Parameters<typeof transcript.recordMessage>[0];
    await expect(transcript.recordMessage(malformed)).rejects.toThrow();

    const after = await transcript.read();
    expect(after.messages).toEqual([message]);
  });
});
