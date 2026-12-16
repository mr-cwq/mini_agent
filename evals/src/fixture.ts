import { cp, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EVAL_NAME_PATTERN } from "./names.ts";

const fixturesRoot = fileURLToPath(new URL("../fixtures/", import.meta.url));

export interface LoadedFixture {
  /** The temporary copy every scenario may change freely. */
  workspace: string;
  /** The pinned fixture directory the copy came from. */
  fixturePath: string;
  cleanup(): Promise<void>;
}

export function fixturesDirectory(): string {
  return fixturesRoot;
}

/**
 * Copies a fixture repository into a fresh temporary workspace. The copy is
 * what scenarios mutate; the fixture on disk never changes.
 */
export async function loadFixture(name: string): Promise<LoadedFixture> {
  if (!EVAL_NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid fixture name "${name}". Use lowercase letters, digits, and dashes.`,
    );
  }

  const fixturePath = path.join(fixturesRoot, name);
  const info = await stat(fixturePath).catch(() => undefined);

  if (!info?.isDirectory()) {
    throw new Error(
      `Unknown fixture "${name}". Expected a directory at ${fixturePath}.`,
    );
  }

  const temporaryRoot = await mkdtemp(
    path.join(tmpdir(), `mini-agent-eval-${name}-`),
  );
  const workspace = path.join(temporaryRoot, "workspace");

  try {
    await cp(fixturePath, workspace, { recursive: true });
  } catch (error) {
    await rm(temporaryRoot, { recursive: true, force: true });
    throw error;
  }

  let cleaned = false;
  return {
    workspace,
    fixturePath,
    async cleanup() {
      if (cleaned) {
        return;
      }
      cleaned = true;
      await rm(temporaryRoot, { recursive: true, force: true });
    },
  };
}
