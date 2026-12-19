import type { PermissionMode, SessionSummary } from "@mini-agent/core";

const SLASH_COMMANDS = [
  {
    name: "help",
    usage: "/help",
    description: "Show this help.",
  },
  {
    name: "model",
    usage: "/model [profile]",
    description: "List profiles, or switch the orchestrator profile.",
  },
  {
    name: "permissions",
    usage: "/permissions [mode]",
    description: "Show the mode, or switch between plan, ask, and auto.",
  },
  {
    name: "resume",
    usage: "/resume [session]",
    description: "List recent sessions, or load one as the current context.",
  },
  {
    name: "compact",
    usage: "/compact",
    description: "Compact the current session context.",
  },
  {
    name: "graph",
    usage: "/graph [help|list|show <planId>|resume <planId> [--cancel]]",
    description: "Inspect or resume delegated graphs in the active session.",
  },
] as const;

export type SlashCommandName = (typeof SLASH_COMMANDS)[number]["name"];

interface SlashCommandBase {
  /** Whitespace-separated arguments after the command name. */
  args: string[];
  /** Trimmed text after the command name, preserving interior spaces. */
  argument: string;
  /** The trimmed input that produced this command. */
  raw: string;
}

export type SlashCommand =
  | (SlashCommandBase & { name: SlashCommandName })
  | (SlashCommandBase & { name: "unknown"; command: string });

const KNOWN_COMMANDS = new Set<string>(
  SLASH_COMMANDS.map((command) => command.name),
);

/**
 * Parses interactive input that starts with `/`. Unknown command names still
 * parse so the TUI can show help instead of sending them as a prompt.
 */
export function parseSlashCommand(input: string): SlashCommand | undefined {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) {
    return undefined;
  }

  const body = trimmed.slice(1).trim();
  const match = /^(\S*)(?:\s+([\s\S]*))?$/.exec(body);
  const name = (match?.[1] ?? "").toLowerCase();
  const argument = (match?.[2] ?? "").trim();
  const args = argument === "" ? [] : argument.split(/\s+/);

  if (KNOWN_COMMANDS.has(name)) {
    return {
      name: name as SlashCommandName,
      args,
      argument,
      raw: trimmed,
    };
  }

  return { name: "unknown", command: name, args, argument, raw: trimmed };
}

/**
 * Removes one matching pair of surrounding quotes, so session paths with
 * spaces can be typed as `/resume "path with spaces"`.
 */
export function unquoteArgument(argument: string): string {
  const value = argument.trim();
  if (value.length < 2) {
    return value;
  }
  const first = value[0];
  const last = value.at(-1);
  return (first === '"' && last === '"') || (first === "'" && last === "'")
    ? value.slice(1, -1)
    : value;
}

export const SLASH_HELP = [
  "Slash commands:",
  ...SLASH_COMMANDS.map(
    (command) => `  ${command.usage.padEnd(22)}${command.description}`,
  ),
].join("\n");

export const GRAPH_HELP = [
  "Graph commands:",
  "  /graph                                      Show this help.",
  "  /graph list                                 List graphs in the active session.",
  "  /graph show <planId>                        Show one graph from the active session.",
  "  /graph resume <planId> [--cancel]           Resume or cancel an interrupted graph.",
].join("\n");

export type GraphSlashCommand =
  | { action: "help" }
  | { action: "list" }
  | { action: "show"; planId: string }
  | { action: "resume"; planId: string; cancel: boolean }
  | { action: "invalid"; message: string };

/** Parses the arguments after `/graph` into one bounded command action. */
export function parseGraphSlashCommand(
  args: readonly string[],
): GraphSlashCommand {
  const [subcommandToken, ...rest] = args;
  if (subcommandToken === undefined) {
    return { action: "help" };
  }
  const subcommand = subcommandToken.toLowerCase();
  if (subcommand === "help") {
    return rest.length === 0
      ? { action: "help" }
      : invalidGraphUsage(`/graph ${args.join(" ")}`);
  }
  if (subcommand === "list") {
    return rest.length === 0
      ? { action: "list" }
      : invalidGraphUsage(`/graph ${args.join(" ")}`);
  }
  if (subcommand === "show") {
    if (rest.length !== 1 || (rest[0]?.startsWith("-") ?? true)) {
      return invalidGraphUsage(`/graph ${args.join(" ")}`);
    }
    return { action: "show", planId: rest[0] as string };
  }
  if (subcommand === "resume") {
    const planIds: string[] = [];
    let cancel = false;
    for (const token of rest) {
      if (token === "--cancel") {
        cancel = true;
      } else if (token.startsWith("-")) {
        return invalidGraphUsage(`/graph ${args.join(" ")}`);
      } else {
        planIds.push(token);
      }
    }
    if (planIds.length !== 1) {
      return invalidGraphUsage(`/graph ${args.join(" ")}`);
    }
    return { action: "resume", planId: planIds[0] as string, cancel };
  }
  return {
    action: "invalid",
    message: `Unknown /graph subcommand "${subcommandToken}".\n${GRAPH_HELP}`,
  };
}

function invalidGraphUsage(raw: string): GraphSlashCommand {
  return {
    action: "invalid",
    message: `Invalid graph command "${raw}".\n${GRAPH_HELP}`,
  };
}

const MODEL_PROFILES_PREFIX = "Model profiles:";
const RECENT_SESSIONS_PREFIX = "Recent sessions:";

export function formatModelProfiles(
  profileNames: string[],
  current: string,
): string {
  const names = profileNames.length > 0 ? profileNames.join(", ") : "(none)";
  return `${MODEL_PROFILES_PREFIX} ${names} (current: ${current}).`;
}

export function formatPermissionMode(mode: PermissionMode): string {
  return `Permission mode: ${mode}. Choices: plan, ask, auto.`;
}

export function formatSessionSummary(session: SessionSummary): string {
  const model = session.model ?? "unknown model";
  const profile = session.profile ?? "unknown profile";
  const created = session.createdAt ?? "unknown time";
  const segments = [
    `${session.id.slice(0, 8)}  ${created}  ${profile} · ${model}  ${session.messageCount} msg · ${session.runCount} run(s)  ${session.path}`,
  ];
  if (session.provider !== undefined) {
    const provider = session.provider;
    segments.push(
      `provider ${provider.connection} · ${provider.adapter} · ${provider.model} · ${provider.capabilityFingerprint}`,
    );
  }
  if (session.warnings !== undefined && session.warnings.length > 0) {
    segments.push(`warnings: ${session.warnings.join("; ")}`);
  }
  return segments.join("  ");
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
