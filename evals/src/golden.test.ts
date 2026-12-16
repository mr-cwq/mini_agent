import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareGolden, sanitizeGolden, stableStringify } from "./golden.ts";

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "mini-agent-eval-golden-"));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("golden expectations", () => {
  it("strips timestamps, ids, and the workspace path", () => {
    const workspace = path.join(tmpdir(), "mini-agent-eval-workspace");
    const sanitized = sanitizeGolden(
      {
        id: "run-1",
        createdAt: "2026-12-16T10:00:00.000Z",
        path: `${workspace}/src/app.ts`,
        message: `failed at ${workspace} at 2026-12-16T10:00:00.000Z`,
        value: 1,
      },
      workspace,
    );

    expect(sanitized).toEqual({
      path: "<workspace>/src/app.ts",
      message: "failed at <workspace> at <timestamp>",
      value: 1,
    });
  });

  it("normalizes CRLF before comparison", () => {
    expect(sanitizeGolden("line one\r\nline two")).toBe("line one\nline two");
  });

  it("sorts object keys for stable output", () => {
    expect(stableStringify({ b: 2, a: { d: 4, c: 3 } })).toBe(
      '{\n  "a": {\n    "c": 3,\n    "d": 4\n  },\n  "b": 2\n}\n',
    );
  });

  it("writes a golden with --update and compares it afterwards", async () => {
    const goldenPath = path.join(directory, "expectations", "smoke.json");
    const actual = { events: ["tool_call", "done"], value: 1 };

    await compareGolden(goldenPath, actual, { update: true });
    await expect(
      compareGolden(goldenPath, actual, { update: false }),
    ).resolves.toBe(undefined);

    const written = await readFile(goldenPath, "utf8");
    expect(written).toContain('"events"');
  });

  it("fails a mismatch and a missing golden with actionable messages", async () => {
    const goldenPath = path.join(directory, "expectations", "smoke.json");
    await compareGolden(goldenPath, { value: 1 }, { update: true });

    await expect(
      compareGolden(goldenPath, { value: 2 }, { update: false }),
    ).rejects.toThrow(/rerun with --update/i);

    await expect(
      compareGolden(
        path.join(directory, "missing.json"),
        {},
        {
          update: false,
        },
      ),
    ).rejects.toThrow(/missing golden expectation/i);
  });
});
