import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pruneToolOutput } from "./tool-output.js";

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-output-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function outputFile(name: string): string {
  return path.join(workspace, ".mini-agent", "tool-output", "session", name);
}

describe("pruneToolOutput", () => {
  it("removes old files and then enforces the byte cap", async () => {
    await mkdir(path.dirname(outputFile("old.log")), { recursive: true });
    await writeFile(outputFile("old.log"), "1234567890");
    await writeFile(outputFile("new.log"), "abcdefghij");

    const old = new Date(Date.now() - 10_000);
    await utimes(outputFile("old.log"), old, old);

    await pruneToolOutput(workspace, {
      maxAgeMs: 1_000,
      maxBytes: 100,
    });

    await expect(stat(outputFile("old.log"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(stat(outputFile("new.log"))).resolves.toBeTruthy();

    await pruneToolOutput(workspace, {
      maxAgeMs: 1_000_000,
      maxBytes: 5,
    });

    await expect(stat(outputFile("new.log"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
