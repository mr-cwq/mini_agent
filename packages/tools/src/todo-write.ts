import type { Tool } from "@mini-agent/core";
import { z } from "zod";

const itemSchema = z.object({
  content: z.string().min(1).describe("What needs to be done"),
  status: z.enum(["pending", "in_progress", "completed"]),
});

const schema = z.object({
  todos: z
    .array(itemSchema)
    .refine(
      (todos) =>
        todos.filter((todo) => todo.status === "in_progress").length <= 1,
      { message: "At most one todo may be in_progress." },
    )
    .describe("The complete todo list; replaces the previous list"),
});

export const todoWriteTool: Tool = {
  name: "todo_write",
  description:
    "Replace the full todo list. At most one item may be in_progress.",
  schema,
  readOnly: true,
  async execute(args) {
    const parsed = schema.parse(args);
    const inProgress = parsed.todos.filter(
      (todo) => todo.status === "in_progress",
    ).length;

    return {
      content: `${parsed.todos.length} todo(s), ${inProgress} in progress.`,
      todos: parsed.todos,
    };
  },
};
