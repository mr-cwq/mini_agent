import type { Tool } from "@mini-agent/core";
import { editFileTool } from "./edit-file.js";
import { createReadOnlyTools } from "./read-only.js";
import { shellTool } from "./shell.js";
import { writeFileTool } from "./write-file.js";

/**
 * The writable implementer tool set. It deliberately excludes `todo_write`
 * and `task`: the orchestrator owns the todo list and delegation.
 */
export function createImplementerTools(): Tool[] {
  return [...createReadOnlyTools(), writeFileTool, editFileTool, shellTool];
}
