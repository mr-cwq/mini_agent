import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fixturesDirectory, loadFixture } from "./fixture.ts";

describe("fixture loader", () => {
  it("copies a fixture into a temporary workspace and cleans it up", async () => {
    const fixture = await loadFixture("smoke");
    const helloPath = path.join(fixture.workspace, "hello.txt");

    await expect(readFile(helloPath, "utf8")).resolves.toContain(
      "hello from the eval fixture",
    );

    await writeFile(helloPath, "changed by the scenario", "utf8");
    await fixture.cleanup();

    await expect(stat(fixture.workspace)).rejects.toThrow();
  });

  it("leaves the pinned fixture unchanged", async () => {
    const original = await readFile(
      path.join(fixturesDirectory(), "smoke", "hello.txt"),
      "utf8",
    );
    const fixture = await loadFixture("smoke");

    try {
      await writeFile(
        path.join(fixture.workspace, "hello.txt"),
        "only the copy",
        "utf8",
      );
    } finally {
      await fixture.cleanup();
    }

    await expect(
      readFile(path.join(fixturesDirectory(), "smoke", "hello.txt"), "utf8"),
    ).resolves.toBe(original);
  });

  it("rejects path-like fixture names", async () => {
    await expect(loadFixture("../smoke")).rejects.toThrow(/invalid fixture/i);
  });

  it("reports an unknown fixture with the path it checked", async () => {
    await expect(loadFixture("does-not-exist")).rejects.toThrow(
      /unknown fixture/i,
    );
    await expect(loadFixture("does-not-exist")).rejects.toThrow(
      /does-not-exist/,
    );
  });
});
