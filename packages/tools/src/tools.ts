import type { Tool } from "@mini-agent/core";
import { editFileTool } from "./edit-file.js";
import { globTool } from "./glob.js";
import { grepTool } from "./grep.js";
import { listDirTool } from "./list-dir.js";
import { readFileTool } from "./read-file.js";
import { shellTool } from "./shell.js";
import { todoWriteTool } from "./todo-write.js";
import { writeFileTool } from "./write-file.js";

export function createReadOnlyTools(): Tool[] {
  return [readFileTool, listDirTool, globTool, grepTool];
}

export function createBuiltinTools(): Tool[] {
  return [
    ...createReadOnlyTools(),
    writeFileTool,
    editFileTool,
    shellTool,
    todoWriteTool,
  ];
}
