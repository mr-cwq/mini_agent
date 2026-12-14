import { chmod, mkdir } from "node:fs/promises";

/**
 * Create or tighten a directory that holds local agent state. The mode is
 * advisory on Windows, where the user-profile ACL applies instead.
 */
export async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700).catch(() => undefined);
}
