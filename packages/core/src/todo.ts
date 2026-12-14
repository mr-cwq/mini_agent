import type { TodoItem } from "./types.js";

export function countInProgress(todos: TodoItem[]): number {
  return todos.filter((todo) => todo.status === "in_progress").length;
}
