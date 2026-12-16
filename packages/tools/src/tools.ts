import type { Tool } from "@mini-agent/core";
import { editFileTool } from "./edit-file.js";
import { createReadOnlyTools } from "./read-only.js";
import { shellTool } from "./shell.js";
import { taskTool } from "./task.js";
import { taskPlanTool } from "./task-plan.js";
import { todoWriteTool } from "./todo-write.js";
import { writeFileTool } from "./write-file.js";

export { createReadOnlyTools } from "./read-only.js";

export function createBuiltinTools(): Tool[] {
  return [
    ...createReadOnlyTools(),
    writeFileTool,
    editFileTool,
    shellTool,
    todoWriteTool,
    taskTool,
    taskPlanTool,
  ];
}
