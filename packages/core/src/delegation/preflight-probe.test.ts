import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { probeRepository } from "./preflight.js";

const gitAvailable = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
})();

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mini-agent-probe-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe.skipIf(!gitAvailable)("probeRepository", () => {
  it("reports a directory with no repository as non-git", async () => {
    await expect(probeRepository(root)).resolves.toBe("non-git");
  });

  it("reports the repository root as git-top-level", async () => {
    execFileSync("git", ["init", "-q", root], { windowsHide: true });

    await expect(probeRepository(root)).resolves.toBe("git-top-level");
  });

  it("reports a nested workspace as git-subdirectory", async () => {
    execFileSync("git", ["init", "-q", root], { windowsHide: true });
    const nested = path.join(root, "packages", "app");
    await mkdir(nested, { recursive: true });

    await expect(probeRepository(nested)).resolves.toBe("git-subdirectory");
  });

  it("fails closed when .git exists but git cannot read it", async () => {
    await mkdir(path.join(root, ".git"));

    await expect(probeRepository(root)).resolves.toBe("probe-failed");
  });
});
