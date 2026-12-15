import type { SessionSummary } from "@mini-agent/core";

export const SLASH_COMMAND_NAMES = [
  "help",
  "model",
  "permissions",
  "resume",
  "compact",
] as const;

export type SlashCommandName = (typeof SLASH_COMMAND_NAMES)[number];

interface SlashCommandBase {
  /** Whitespace-separated arguments after the command name. */
  args: string[];
  /** The trimmed input that produced this command. */
  raw: string;
}

export type SlashCommand =
  | (SlashCommandBase & { name: SlashCommandName })
  | (SlashCommandBase & { name: "unknown"; command: string });

const KNOWN_COMMANDS = new Set<string>(SLASH_COMMAND_NAMES);

/**
 * Parses interactive input that starts with `/`. Unknown command names still
 * parse so the TUI can show help instead of sending them as a prompt.
 */
export function parseSlashCommand(input: string): SlashCommand | undefined {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) {
    return undefined;
  }

  const tokens = trimmed.slice(1).trim().split(/\s+/).filter(Boolean);
  const rawName = tokens[0] ?? "";
  const name = rawName.toLowerCase();
  const args = tokens.slice(1);

  if (KNOWN_COMMANDS.has(name)) {
    return { name: name as SlashCommandName, args, raw: trimmed };
  }

  return { name: "unknown", command: name, args, raw: trimmed };
}

export const SLASH_HELP = [
  "Slash commands:",
  "  /help                  Show this help.",
  "  /model [profile]       List profiles, or switch the orchestrator profile.",
  "  /permissions [mode]    Show the mode, or switch between plan, ask, and auto.",
  "  /resume [session]      List recent sessions, or load one as the conversation.",
  "  /compact               Compact the current conversation.",
].join("\n");

export const MODEL_PROFILES_PREFIX = "Model profiles:";
export const RECENT_SESSIONS_PREFIX = "Recent sessions:";

export function formatModelProfiles(
  profileNames: string[],
  current: string,
): string {
  const names = profileNames.length > 0 ? profileNames.join(", ") : "(none)";
  return `${MODEL_PROFILES_PREFIX} ${names} (current: ${current}).`;
}

export function formatPermissionMode(mode: string): string {
  return `Permission mode: ${mode}. Choices: plan, ask, auto.`;
}

export function formatSessionSummary(session: SessionSummary): string {
  const model = session.model ?? "unknown model";
  const profile = session.profile ?? "unknown profile";
  const created = session.createdAt === "" ? "unknown time" : session.createdAt;
  return `${session.id.slice(0, 8)}  ${created}  ${profile} · ${model}  ${session.messageCount} msg · ${session.runCount} run(s)  ${session.path}`;
}

export function formatRecentSessions(sessions: SessionSummary[]): string {
  if (sessions.length === 0) {
    return `${RECENT_SESSIONS_PREFIX} (none)`;
  }
  return [
    RECENT_SESSIONS_PREFIX,
    ...sessions.map((session) => `  ${formatSessionSummary(session)}`),
  ].join("\n");
}
