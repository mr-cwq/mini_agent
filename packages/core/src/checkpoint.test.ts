import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AttemptCheckpoint, CheckpointManager } from "./checkpoint.js";
import { acquireRunLock } from "./run-lock.js";

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "mini-agent-checkpoint-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function checkpointManager(
  options: { maxBytes?: number; maxFiles?: number; maxFileBytes?: number } = {},
): CheckpointManager {
  return new CheckpointManager({ workspaceRoot: workspace, ...options });
}

describe("AttemptCheckpoint", () => {
  it("creates one checkpoint lazily and memoizes it across callers", async () => {
    await writeFile(path.join(workspace, "a.txt"), "a");
    await writeFile(path.join(workspace, "b.txt"), "b");
    const checkpoint = new AttemptCheckpoint({
      workspaceRoot: workspace,
      maxFiles: 1,
    });
    expect(checkpoint).toBeInstanceOf(AttemptCheckpoint);

    const [first, second] = await Promise.all([
      checkpoint.createCheckpoint(),
      checkpoint.createCheckpoint(),
    ]);
    const third = await checkpoint.createCheckpoint();

    expect(first.complete).toBe(false);
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(
      await readdir(path.join(workspace, ".mini-agent", "checkpoints")),
    ).toEqual([]);
  });

  it("does not memoize a failed checkpoint creation", async () => {
    const agentState = path.join(workspace, ".mini-agent");
    await writeFile(agentState, "blocked", "utf8");
    const checkpoint = new AttemptCheckpoint({ workspaceRoot: workspace });

    await expect(checkpoint.createCheckpoint()).rejects.toThrow();
    await rm(agentState);
    const first = await checkpoint.createCheckpoint();
    expect(first.complete).toBe(true);
    const second = await checkpoint.createCheckpoint();
    expect(second).toBe(first);
  });
});

describe("CheckpointManager", () => {
  it("restores tracked files and leaves excluded files untouched", async () => {
    await mkdir(path.join(workspace, "src"));
    await writeFile(path.join(workspace, "src", "tracked.txt"), "one");
    await writeFile(path.join(workspace, "ignored.txt"), "one");
    await writeFile(path.join(workspace, ".env"), "secret");
    await mkdir(path.join(workspace, "node_modules"));
    await writeFile(path.join(workspace, "node_modules", "pkg.txt"), "one");
    await writeFile(path.join(workspace, "big.txt"), "x".repeat(21));
    await writeFile(path.join(workspace, ".gitignore"), "ignored.txt\n");

    const manager = checkpointManager({ maxFileBytes: 20 });
    const snapshot = await manager.createCheckpoint();
    expect(snapshot.complete).toBe(true);
    expect(snapshot.checkpointId).toBeTruthy();

    await writeFile(path.join(workspace, "src", "tracked.txt"), "two");
    await writeFile(path.join(workspace, "ignored.txt"), "two");
    await writeFile(path.join(workspace, ".env"), "changed");
    await writeFile(path.join(workspace, "node_modules", "pkg.txt"), "two");
    await writeFile(path.join(workspace, "big.txt"), "changed");
    await writeFile(path.join(workspace, "new.txt"), "new");
    await rm(path.join(workspace, "src", "tracked.txt"));

    const result = await manager.restore(snapshot.checkpointId as string);

    await expect(
      readFile(path.join(workspace, "src", "tracked.txt"), "utf8"),
    ).resolves.toBe("one");
    await expect(stat(path.join(workspace, "new.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(
      readFile(path.join(workspace, "ignored.txt"), "utf8"),
    ).resolves.toBe("two");
    await expect(readFile(path.join(workspace, ".env"), "utf8")).resolves.toBe(
      "changed",
    );
    await expect(
      readFile(path.join(workspace, "node_modules", "pkg.txt"), "utf8"),
    ).resolves.toBe("two");
    await expect(
      readFile(path.join(workspace, "big.txt"), "utf8"),
    ).resolves.toBe("changed");

    expect(result.restored).toBe(1);
    expect(result.deleted).toBe(1);
    expect(result.unchanged).toBe(1);
    expect(result.safetyCheckpointId).toBeTruthy();
  });

  it("reports an incomplete snapshot when the file cap is exceeded", async () => {
    await writeFile(path.join(workspace, "a.txt"), "a");
    await writeFile(path.join(workspace, "b.txt"), "b");

    const snapshot = await checkpointManager({
      maxFiles: 1,
    }).createCheckpoint();

    expect(snapshot.complete).toBe(false);
    expect(snapshot.checkpointId).toBeUndefined();
  });

  it("reports an incomplete snapshot when the byte cap is exceeded", async () => {
    await writeFile(path.join(workspace, "a.txt"), "aaaa");
    await writeFile(path.join(workspace, "b.txt"), "bbbb");

    const snapshot = await checkpointManager({
      maxBytes: 6,
    }).createCheckpoint();

    expect(snapshot.complete).toBe(false);
    expect(snapshot.checkpointId).toBeUndefined();
  });

  it("reports changes without modifying the workspace on a dry run", async () => {
    await writeFile(path.join(workspace, "a.txt"), "one");
    await writeFile(path.join(workspace, "b.txt"), "one");
    const manager = checkpointManager();
    const snapshot = await manager.createCheckpoint();

    await writeFile(path.join(workspace, "a.txt"), "two");
    await rm(path.join(workspace, "b.txt"));
    await writeFile(path.join(workspace, "c.txt"), "new");

    const result = await manager.restore(snapshot.checkpointId as string, {
      dryRun: true,
    });

    expect(result).toMatchObject({ restored: 2, deleted: 1, unchanged: 0 });
    await expect(readFile(path.join(workspace, "a.txt"), "utf8")).resolves.toBe(
      "two",
    );
    await expect(stat(path.join(workspace, "b.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(readFile(path.join(workspace, "c.txt"), "utf8")).resolves.toBe(
      "new",
    );
  });

  it("inspects recorded checkpoints and rejects missing or unsafe ids", async () => {
    await writeFile(path.join(workspace, "a.txt"), "one");
    const manager = checkpointManager();
    const recorded = await manager.createCheckpoint();

    await expect(
      manager.inspectCheckpoint(recorded.checkpointId as string),
    ).resolves.toMatchObject({
      checkpointId: recorded.checkpointId,
      complete: true,
      fileCount: 1,
      bytes: 3,
    });
    await expect(
      manager.inspectCheckpoint("cp_missing"),
    ).resolves.toMatchObject({ complete: false });
    await expect(
      manager.inspectCheckpoint("../outside"),
    ).resolves.toMatchObject({ complete: false });
  });

  it("owner-aware restore refuses foreign live locks and allows the owner", async () => {
    await writeFile(path.join(workspace, "a.txt"), "one");
    const manager = checkpointManager();
    const recorded = await manager.createCheckpoint();
    await writeFile(path.join(workspace, "a.txt"), "two");

    const owner = await acquireRunLock(workspace);
    try {
      await expect(
        manager.restore(recorded.checkpointId as string),
      ).rejects.toThrow(/active run holds the lock/i);
      await expect(
        manager.restore(recorded.checkpointId as string, {
          ownerLock: { verify: async () => false },
        }),
      ).rejects.toThrow(/active run holds the lock/i);
      const restored = await manager.restore(recorded.checkpointId as string, {
        ownerLock: owner,
      });
      expect(restored).toMatchObject({
        restored: 1,
        safetyCheckpointId: expect.any(String),
      });
      await expect(
        readFile(path.join(workspace, "a.txt"), "utf8"),
      ).resolves.toBe("one");
    } finally {
      await owner.release();
    }
  });

  it("refuses to restore while a live run lock exists", async () => {
    await writeFile(path.join(workspace, "a.txt"), "one");
    const manager = checkpointManager();
    const snapshot = await manager.createCheckpoint();

    await mkdir(path.join(workspace, ".mini-agent"), { recursive: true });
    await writeFile(
      path.join(workspace, ".mini-agent", "run.lock"),
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
    );

    await expect(
      manager.restore(snapshot.checkpointId as string),
    ).rejects.toThrow(/active run/i);
  });

  it("ignores a stale run lock with a warning", async () => {
    await writeFile(path.join(workspace, "a.txt"), "one");
    const manager = checkpointManager();
    const snapshot = await manager.createCheckpoint();

    await mkdir(path.join(workspace, ".mini-agent"), { recursive: true });
    await writeFile(
      path.join(workspace, ".mini-agent", "run.lock"),
      JSON.stringify({ pid: 999_999, startedAt: new Date().toISOString() }),
    );

    const result = await manager.restore(snapshot.checkpointId as string);

    expect(result.warnings.join("\n")).toMatch(/stale/i);
  });

  it("does not let .gitignore negations re-include fixed exclusions", async () => {
    await writeFile(
      path.join(workspace, ".gitignore"),
      "!.env\n!node_modules/\n",
    );
    await writeFile(path.join(workspace, ".env"), "secret");
    await mkdir(path.join(workspace, "node_modules"));
    await writeFile(path.join(workspace, "node_modules", "x.js"), "one");

    const manager = checkpointManager();
    const snapshot = await manager.createCheckpoint();
    expect(snapshot.complete).toBe(true);

    await writeFile(path.join(workspace, ".env"), "changed");
    await writeFile(path.join(workspace, "node_modules", "x.js"), "two");
    await manager.restore(snapshot.checkpointId as string);

    await expect(readFile(path.join(workspace, ".env"), "utf8")).resolves.toBe(
      "changed",
    );
    await expect(
      readFile(path.join(workspace, "node_modules", "x.js"), "utf8"),
    ).resolves.toBe("two");
  });

  it("refuses to restore when the run lock is unreadable", async () => {
    await writeFile(path.join(workspace, "a.txt"), "one");
    const manager = checkpointManager();
    const snapshot = await manager.createCheckpoint();

    await mkdir(path.join(workspace, ".mini-agent"), { recursive: true });
    await writeFile(
      path.join(workspace, ".mini-agent", "run.lock"),
      "{not json",
    );

    await expect(
      manager.restore(snapshot.checkpointId as string),
    ).rejects.toThrow(/run lock/i);
  });

  // Windows needs privileges to create symlinks and does not expose Unix file
  // modes; see the support matrix in README.md.
  it.skipIf(process.platform === "win32")(
    "creates .mini-agent with mode 0700",
    async () => {
      await writeFile(path.join(workspace, "a.txt"), "one");
      await checkpointManager().createCheckpoint();

      const info = await stat(path.join(workspace, ".mini-agent"));
      expect(info.mode & 0o777).toBe(0o700);
    },
  );

  // Windows needs privileges to create symlinks and does not expose Unix file
  // modes; see the support matrix in README.md.
  it.skipIf(process.platform === "win32")(
    "does not snapshot or restore through symlinks",
    async () => {
      await mkdir(path.join(workspace, "node_modules"));
      await writeFile(path.join(workspace, "node_modules", "data.txt"), "one");
      await writeFile(path.join(workspace, "tracked.txt"), "one");
      await symlink(
        path.join(workspace, "node_modules", "data.txt"),
        path.join(workspace, "link.txt"),
        "file",
      );
      await symlink(
        path.join(workspace, "node_modules"),
        path.join(workspace, "link-dir"),
        "dir",
      );

      const manager = checkpointManager();
      const snapshot = await manager.createCheckpoint();
      expect(snapshot.complete).toBe(true);

      await writeFile(path.join(workspace, "tracked.txt"), "two");
      await writeFile(path.join(workspace, "node_modules", "data.txt"), "two");

      await manager.restore(snapshot.checkpointId as string);

      await expect(
        readFile(path.join(workspace, "tracked.txt"), "utf8"),
      ).resolves.toBe("one");
      // The link target is outside the snapshot's tracked paths, so restore
      // leaves it alone rather than dereferencing the link.
      await expect(
        readFile(path.join(workspace, "node_modules", "data.txt"), "utf8"),
      ).resolves.toBe("two");
    },
  );

  // Windows needs privileges to create symlinks and does not expose Unix file
  // modes; see the support matrix in README.md.
  it.skipIf(process.platform === "win32")(
    "refuses to restore through a symlink that escapes the workspace",
    async () => {
      await mkdir(path.join(workspace, "sub"));
      await writeFile(path.join(workspace, "sub", "file.txt"), "one");

      const manager = checkpointManager();
      const snapshot = await manager.createCheckpoint();
      const outside = await mkdtemp(path.join(tmpdir(), "mini-agent-outside-"));

      try {
        await rm(path.join(workspace, "sub"), {
          recursive: true,
          force: true,
        });
        await symlink(outside, path.join(workspace, "sub"), "dir");

        await expect(
          manager.restore(snapshot.checkpointId as string),
        ).rejects.toThrow(/escapes the workspace/i);
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    },
  );

  // Windows needs privileges to create symlinks and does not expose Unix file
  // modes; see the support matrix in README.md.
  it.skipIf(process.platform === "win32")(
    "restores a changed mode even when content is unchanged",
    async () => {
      const script = path.join(workspace, "run.sh");
      await writeFile(script, "#!/bin/sh\n");
      await chmod(script, 0o755);

      const manager = checkpointManager();
      const snapshot = await manager.createCheckpoint();
      await chmod(script, 0o644);

      const result = await manager.restore(snapshot.checkpointId as string);

      expect(result).toMatchObject({ restored: 1, unchanged: 0 });
      expect((await stat(script)).mode & 0o777).toBe(0o755);
    },
  );

  // Windows needs privileges to create symlinks and does not expose Unix file
  // modes; see the support matrix in README.md.
  it.skipIf(process.platform === "win32")(
    "restores file modes and directories",
    async () => {
      await mkdir(path.join(workspace, "bin"));
      const script = path.join(workspace, "bin", "run.sh");
      await writeFile(script, "#!/bin/sh\n");
      await chmod(script, 0o755);

      const manager = checkpointManager();
      const snapshot = await manager.createCheckpoint();

      await chmod(script, 0o644);
      await rm(path.join(workspace, "bin"), { recursive: true });

      await manager.restore(snapshot.checkpointId as string);

      const info = await stat(script);
      expect(info.mode & 0o777).toBe(0o755);
    },
  );
});
