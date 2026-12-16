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
import { acquireRunLock, inspectRunLock } from "./run-lock.js";

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-run-lock-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function lockPath(): string {
  return path.join(workspace, ".mini-agent", "run.lock");
}

describe("run lock", () => {
  it("creates a live lock and releases it", async () => {
    const lock = await acquireRunLock(workspace);

    const inspection = await inspectRunLock(workspace);
    expect(inspection).toMatchObject({ live: true, pid: process.pid });

    await expect(acquireRunLock(workspace)).rejects.toThrow(/already active/i);

    await lock.release();
    await expect(stat(lockPath())).rejects.toMatchObject({ code: "ENOENT" });
    expect(await inspectRunLock(workspace)).toMatchObject({ live: false });
  });

  it("verifies ownership and ignores a lost or replaced lock on release", async () => {
    const lock = await acquireRunLock(workspace);
    expect(await lock.verify()).toBe(true);

    const replacement = JSON.stringify({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      token: "another-owner",
    });
    await writeFile(lockPath(), replacement);
    expect(await lock.verify()).toBe(false);

    await lock.release();
    // Releasing a lost lock must not unlink the replacement.
    expect(await readFile(lockPath(), "utf8")).toBe(replacement);

    const deleted = await acquireRunLockAfterClearing();
    await rm(lockPath());
    expect(await deleted.verify()).toBe(false);
    await deleted.release();

    async function acquireRunLockAfterClearing() {
      await rm(lockPath(), { force: true });
      return acquireRunLock(workspace);
    }
  });

  it("replaces a stale lock with a warning", async () => {
    await mkdir(path.join(workspace, ".mini-agent"), { recursive: true });
    await writeFile(
      lockPath(),
      JSON.stringify({ pid: 999_999, startedAt: new Date().toISOString() }),
    );

    const lock = await acquireRunLock(workspace);

    expect(lock.warning).toMatch(/stale/i);
    const written = JSON.parse(await readFile(lockPath(), "utf8")) as {
      pid: number;
    };
    expect(written.pid).toBe(process.pid);
    await lock.release();
  });

  it("replaces an unreadable lock with a warning", async () => {
    await mkdir(path.join(workspace, ".mini-agent"), { recursive: true });
    await writeFile(lockPath(), "{not json");

    expect(await inspectRunLock(workspace)).toMatchObject({
      unreadable: true,
    });

    const lock = await acquireRunLock(workspace);

    expect(lock.warning).toMatch(/run lock/i);
    expect(await inspectRunLock(workspace)).toMatchObject({
      live: true,
      pid: process.pid,
    });
    await lock.release();
  });
});
