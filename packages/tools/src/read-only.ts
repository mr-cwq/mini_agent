import type { Tool } from "@mini-agent/core";
import { globTool } from "./glob.js";
import { grepTool } from "./grep.js";
import { listDirTool } from "./list-dir.js";
import { readFileTool } from "./read-file.js";
import { repoMapTool } from "./repo-map.js";

export function createReadOnlyTools(): Tool[] {
  return [readFileTool, listDirTool, globTool, grepTool, repoMapTool];
}
