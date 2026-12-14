import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const promptsDirectory = fileURLToPath(new URL("../prompts/", import.meta.url));

export async function loadPrompt(name: string): Promise<string> {
  const filePath = path.join(promptsDirectory, `${name}.md`);
  return readFile(filePath, "utf8");
}

export interface SystemPromptOptions {
  workspaceRoot: string;
  permissionMode: string;
}

export async function buildSystemPrompt(
  options: SystemPromptOptions,
): Promise<string> {
  const template = await loadPrompt("system");
  return template
    .replaceAll("{{workspaceRoot}}", options.workspaceRoot)
    .replaceAll("{{permissionMode}}", options.permissionMode);
}
