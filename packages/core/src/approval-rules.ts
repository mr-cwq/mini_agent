import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { ApprovalRequest } from "./approval.js";

export const approvalRuleSchema = z.object({
  match: z.enum(["path", "command", "tool"]),
  value: z.string().min(1),
});

export type ApprovalRule = z.infer<typeof approvalRuleSchema>;

const approvalRulesFileSchema = z.object({
  version: z.literal(1),
  rules: z.array(approvalRuleSchema),
});

export class ApprovalRuleStore {
  readonly warnings: string[] = [];
  private workspaceRules: ApprovalRule[] = [];
  private readonly sessionRules: ApprovalRule[] = [];
  private readonly filePath?: string;

  private constructor(filePath?: string) {
    this.filePath = filePath;
  }

  static async load(filePath?: string): Promise<ApprovalRuleStore> {
    const store = new ApprovalRuleStore(filePath);
    if (!filePath) {
      return store;
    }

    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return store;
      }
      store.warnings.push(
        `Could not read approval rules at ${filePath}: ${messageOf(error)}. Ignoring them.`,
      );
      return store;
    }

    try {
      const parsed = approvalRulesFileSchema.parse(JSON.parse(raw));
      store.workspaceRules = parsed.rules;
    } catch (error) {
      store.warnings.push(
        `Ignoring approval rules at ${filePath}: ${messageOf(error)}`,
      );
    }

    return store;
  }

  matches(request: ApprovalRequest): boolean {
    return [...this.workspaceRules, ...this.sessionRules].some((rule) =>
      matchesRule(rule, request),
    );
  }

  addSessionRule(rule: ApprovalRule): void {
    addUnique(this.sessionRules, rule);
  }

  async addWorkspaceRule(rule: ApprovalRule): Promise<void> {
    addUnique(this.workspaceRules, rule);
    await this.save();
  }

  get workspaceRuleCount(): number {
    return this.workspaceRules.length;
  }

  get sessionRuleCount(): number {
    return this.sessionRules.length;
  }

  private async save(): Promise<void> {
    if (!this.filePath) {
      return;
    }

    const directory = path.dirname(this.filePath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    const payload = `${JSON.stringify(
      { version: 1, rules: this.workspaceRules },
      null,
      2,
    )}\n`;

    await writeFile(temporary, payload, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, this.filePath);
  }
}

export function ruleForRequest(request: ApprovalRequest): ApprovalRule {
  switch (request.preview.kind) {
    case "file": {
      return { match: "path", value: request.preview.path };
    }
    case "command": {
      return { match: "command", value: request.preview.command.trim() };
    }
    case "tool": {
      return { match: "tool", value: request.toolName };
    }
  }
}

function matchesRule(rule: ApprovalRule, request: ApprovalRequest): boolean {
  switch (rule.match) {
    case "path": {
      return (
        request.preview.kind === "file" && request.preview.path === rule.value
      );
    }
    case "command": {
      return (
        request.preview.kind === "command" &&
        request.preview.command.trim() === rule.value
      );
    }
    case "tool": {
      return request.toolName === rule.value;
    }
  }
}

function addUnique(rules: ApprovalRule[], rule: ApprovalRule): void {
  const exists = rules.some(
    (existing) =>
      existing.match === rule.match && existing.value === rule.value,
  );
  if (!exists) {
    rules.push(rule);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
