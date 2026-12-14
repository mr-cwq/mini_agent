import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

export async function writeTextAtomically(
  absolutePath: string,
  content: string,
): Promise<void> {
  await mkdir(path.dirname(absolutePath), { recursive: true });

  const temporaryPath = path.join(
    path.dirname(absolutePath),
    `.${path.basename(absolutePath)}.${randomUUID()}.tmp`,
  );

  try {
    await writeFile(temporaryPath, content, "utf8");
    try {
      const existing = await stat(absolutePath);
      await chmod(temporaryPath, existing.mode);
    } catch {
      // New file: keep the default mode.
    }
    await rename(temporaryPath, absolutePath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}
