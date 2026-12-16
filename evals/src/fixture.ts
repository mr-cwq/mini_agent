import { cp, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const fixturesRoot = fileURLToPath(new URL("../fixtures/", import.meta.url));
const FIXTURE_NAME = /^[a-z0-9][a-z0-9-]*$/i;

export interface LoadedFixture {
  name: string;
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
export async function loadFixture(
  name: string,
  options: { root?: string } = {},
): Promise<LoadedFixture> {
  if (!FIXTURE_NAME.test(name)) {
    throw new Error(
      `Invalid fixture name "${name}". Use letters, digits, and dashes.`,
    );
  }

  const root = options.root ?? fixturesRoot;
  const fixturePath = path.join(root, name);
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
    name,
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
