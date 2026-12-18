import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";

export function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trimEnd();
}

export function normalizeText(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

export async function fileText(filePath: string): Promise<string> {
  return normalizeText(await readFile(filePath, "utf8"));
}
