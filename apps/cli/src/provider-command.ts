import process from "node:process";
import type { Command } from "commander";
import {
  createProviderCliContext,
  defaultProviderCliIO,
  type ProviderCliContext,
  type ProviderCliContextOverrides,
  ProviderCliError,
  type ProviderCliExitCode,
  type ProviderCliIO,
  type ProviderCliOutputFormat,
  writeProviderCliFailure,
} from "./provider-cli.js";
import { providerMigrateCommand } from "./provider-migrate.js";

export type ProviderCliContextFactory = (
  defaults: ProviderCliContextOverrides,
) => ProviderCliContext;

export interface RegisterProviderCommandsOptions {
  /** Test seam replacing the default process-backed provider CLI context. */
  contextFactory?: ProviderCliContextFactory;
}

interface ProviderCommandGlobals {
  outputFormat?: string;
}

/**
 * Signals a handled early exit (help or a parse error) to the top-level CLI
 * parser so it sets the exit code without printing a second error.
 */
export class ProviderCliExitSignal extends Error {
  readonly exitCode: ProviderCliExitCode;

  constructor(exitCode: ProviderCliExitCode) {
    super("provider CLI exit");
    this.name = "ProviderCliExitSignal";
    this.exitCode = exitCode;
  }
}

function rawOutputFormat(command: Command): string {
  const globals = command.optsWithGlobals() as ProviderCommandGlobals;
  return globals.outputFormat ?? "text";
}

function outputFormatForRendering(raw: string): ProviderCliOutputFormat {
  return raw === "json" ? "json" : "text";
}

function contextDefaults(outputFormat: string): ProviderCliContextOverrides {
  return { cwd: process.cwd(), env: process.env, outputFormat };
}

function resolveContextIO(
  createContext: ProviderCliContextFactory,
  rawFormat: string,
): ProviderCliIO {
  try {
    return createContext(contextDefaults(rawFormat)).io;
  } catch {
    try {
      return createContext(contextDefaults("text")).io;
    } catch {
      return defaultProviderCliIO;
    }
  }
}

function handleCommanderError(
  command: Command,
  createContext: ProviderCliContextFactory,
  error: { exitCode: number; message: string },
): never {
  if (error.exitCode === 0) {
    throw new ProviderCliExitSignal(0);
  }
  const format = rawOutputFormat(command);
  const message = error.message.replace(/^error:\s*/i, "");
  const failureError = new ProviderCliError("invalid_argument", message);
  const io = resolveContextIO(createContext, format);
  throw new ProviderCliExitSignal(
    writeProviderCliFailure(io, outputFormatForRendering(format), failureError),
  );
}

/** Registers `mini-agent provider` and its subcommands. */
export function registerProviderCommands(
  program: Command,
  options: RegisterProviderCommandsOptions = {},
): void {
  const createContext: ProviderCliContextFactory =
    options.contextFactory ??
    ((defaults) => createProviderCliContext(defaults));
  const provider = program
    .command("provider")
    .description("Manage provider configuration and diagnostics")
    .option("--output-format <format>", "text | json");
  provider.configureOutput({ writeErr: () => undefined });
  provider.exitOverride((error) => {
    handleCommanderError(provider, createContext, error);
  });

  const migrate = provider
    .command("migrate")
    .description(
      "Canonicalize provider sections in the selected configuration file",
    )
    .option("--scope <scope>", "configuration file scope: project | global")
    .option(
      "--write",
      "atomically write the canonical configuration to the selected file",
    )
    .action(
      async (
        commandOptions: { scope?: string; write?: boolean },
        command: Command,
      ): Promise<void> => {
        const format = rawOutputFormat(command);
        let context: ProviderCliContext;
        try {
          context = createContext(contextDefaults(format));
        } catch (error) {
          const io = resolveContextIO(createContext, format);
          process.exitCode = writeProviderCliFailure(
            io,
            outputFormatForRendering(format),
            error,
          );
          return;
        }
        process.exitCode = await providerMigrateCommand(context, {
          ...(commandOptions.scope !== undefined
            ? { scope: commandOptions.scope }
            : {}),
          ...(commandOptions.write === true ? { write: true } : {}),
        });
      },
    );
  migrate.exitOverride((error) => {
    handleCommanderError(migrate, createContext, error);
  });
}
