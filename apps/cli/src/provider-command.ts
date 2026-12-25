import process from "node:process";
import type { Command } from "commander";
import {
  providerAuthDeleteCommand,
  providerAuthSetCommand,
  providerAuthStatusCommand,
} from "./provider-auth.js";
import {
  providerBatchCancelCommand,
  providerBatchDownloadCommand,
  providerBatchListCommand,
  providerBatchStatusCommand,
  providerBatchSubmitCommand,
} from "./provider-batch.js";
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
import {
  providerCheckCommand,
  providerListCommand,
  providerModelsCommand,
} from "./provider-diagnostics.js";
import { providerEmbedCommand } from "./provider-embed.js";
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

function attachExitOverride(
  command: Command,
  createContext: ProviderCliContextFactory,
): void {
  command.exitOverride((error) => {
    handleCommanderError(command, createContext, error);
  });
}

async function executeProviderCommand(
  createContext: ProviderCliContextFactory,
  command: Command,
  handler: (context: ProviderCliContext) => Promise<ProviderCliExitCode>,
): Promise<void> {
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
  process.exitCode = await handler(context);
}

function collectRepeatable(
  value: string,
  previous: string[] | undefined,
): string[] {
  return [...(previous ?? []), value];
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
  attachExitOverride(provider, createContext);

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
        await executeProviderCommand(createContext, command, (context) =>
          providerMigrateCommand(context, {
            ...(commandOptions.scope !== undefined
              ? { scope: commandOptions.scope }
              : {}),
            ...(commandOptions.write === true ? { write: true } : {}),
          }),
        );
      },
    );
  attachExitOverride(migrate, createContext);

  const auth = provider
    .command("auth")
    .description("Manage provider credentials in the OS keychain");
  attachExitOverride(auth, createContext);

  const authSet = auth
    .command("set <connection>")
    .description("Store a credential for a configured provider connection")
    .action(
      async (
        connection: string,
        _options: unknown,
        command: Command,
      ): Promise<void> => {
        await executeProviderCommand(createContext, command, (context) =>
          providerAuthSetCommand(context, connection),
        );
      },
    );
  attachExitOverride(authSet, createContext);

  const authDelete = auth
    .command("delete <connection>")
    .description("Delete a stored credential from the OS keychain")
    .action(
      async (
        connection: string,
        _options: unknown,
        command: Command,
      ): Promise<void> => {
        await executeProviderCommand(createContext, command, (context) =>
          providerAuthDeleteCommand(context, connection),
        );
      },
    );
  attachExitOverride(authDelete, createContext);

  const authStatus = auth
    .command("status <connection>")
    .description("Show the configured credential source for a connection")
    .action(
      async (
        connection: string,
        _options: unknown,
        command: Command,
      ): Promise<void> => {
        await executeProviderCommand(createContext, command, (context) =>
          providerAuthStatusCommand(context, connection),
        );
      },
    );
  attachExitOverride(authStatus, createContext);

  const list = provider
    .command("list")
    .description("List provider connections, model profiles, and roles")
    .action(async (_options: unknown, command: Command): Promise<void> => {
      await executeProviderCommand(createContext, command, (context) =>
        providerListCommand(context),
      );
    });
  attachExitOverride(list, createContext);

  const check = provider
    .command("check [target]")
    .description(
      "Run provider configuration, capability, role, and credential checks (offline unless --live)",
    )
    .option(
      "--capability <path>",
      "required capability leaf path (repeatable)",
      collectRepeatable,
    )
    .option("--live", "run explicit live adapter probe checks")
    .action(
      async (
        target: string | undefined,
        commandOptions: { capability?: string[]; live?: boolean },
        command: Command,
      ): Promise<void> => {
        await executeProviderCommand(createContext, command, (context) =>
          providerCheckCommand(context, {
            ...(target !== undefined ? { target } : {}),
            ...(commandOptions.capability !== undefined
              ? { capabilities: commandOptions.capability }
              : {}),
            ...(commandOptions.live === true ? { live: true } : {}),
          }),
        );
      },
    );
  attachExitOverride(check, createContext);

  const models = provider
    .command("models [connection]")
    .description(
      "List configured model profiles offline or discover models with --live",
    )
    .option(
      "--live",
      "discover models from configured provider connections over the network",
    )
    .action(
      async (
        connection: string | undefined,
        commandOptions: { live?: boolean },
        command: Command,
      ): Promise<void> => {
        await executeProviderCommand(createContext, command, (context) =>
          providerModelsCommand(context, connection, {
            ...(commandOptions.live === true ? { live: true } : {}),
          }),
        );
      },
    );
  attachExitOverride(models, createContext);

  const batch = provider
    .command("batch")
    .description(
      "Submit, inspect, list, cancel, and download provider batch jobs",
    );
  attachExitOverride(batch, createContext);

  const batchSubmit = batch
    .command("submit")
    .description(
      "Submit a batch job from a strict JSON items file or stdin without waiting",
    )
    .requiredOption(
      "--model <profile>",
      "model profile to use (no role fallback)",
    )
    .requiredOption("--input <path>", "batch JSON input path, or - for stdin")
    .action(
      async (
        commandOptions: { model: string; input: string },
        command: Command,
      ): Promise<void> => {
        await executeProviderCommand(createContext, command, (context) =>
          providerBatchSubmitCommand(context, {
            model: commandOptions.model,
            input: commandOptions.input,
          }),
        );
      },
    );
  attachExitOverride(batchSubmit, createContext);

  const batchStatus = batch
    .command("status <batchId>")
    .description("Fetch one normalized batch job")
    .requiredOption(
      "--model <profile>",
      "model profile to use (no role fallback)",
    )
    .action(
      async (
        batchId: string,
        commandOptions: { model: string },
        command: Command,
      ): Promise<void> => {
        await executeProviderCommand(createContext, command, (context) =>
          providerBatchStatusCommand(context, batchId, {
            model: commandOptions.model,
          }),
        );
      },
    );
  attachExitOverride(batchStatus, createContext);

  const batchList = batch
    .command("list")
    .description("List batch jobs for the profile connection with paging")
    .requiredOption(
      "--model <profile>",
      "model profile to use (no role fallback)",
    )
    .option("--limit <limit>", "page size from 1 to 100")
    .option("--cursor <token>", "opaque cursor from a previous list response")
    .option(
      "--after <id>",
      "list jobs after this batch id (mutually exclusive with --cursor)",
    )
    .action(
      async (
        commandOptions: {
          model: string;
          limit?: string;
          cursor?: string;
          after?: string;
        },
        command: Command,
      ): Promise<void> => {
        await executeProviderCommand(createContext, command, (context) =>
          providerBatchListCommand(context, {
            model: commandOptions.model,
            ...(commandOptions.limit !== undefined
              ? { limit: commandOptions.limit }
              : {}),
            ...(commandOptions.cursor !== undefined
              ? { cursor: commandOptions.cursor }
              : {}),
            ...(commandOptions.after !== undefined
              ? { after: commandOptions.after }
              : {}),
          }),
        );
      },
    );
  attachExitOverride(batchList, createContext);

  const batchCancel = batch
    .command("cancel <batchId>")
    .description("Cancel one batch job")
    .requiredOption(
      "--model <profile>",
      "model profile to use (no role fallback)",
    )
    .action(
      async (
        batchId: string,
        commandOptions: { model: string },
        command: Command,
      ): Promise<void> => {
        await executeProviderCommand(createContext, command, (context) =>
          providerBatchCancelCommand(context, batchId, {
            model: commandOptions.model,
          }),
        );
      },
    );
  attachExitOverride(batchCancel, createContext);

  const batchDownload = batch
    .command("download <batchId>")
    .description(
      "Download normalized batch results into an explicit empty destination",
    )
    .requiredOption(
      "--model <profile>",
      "model profile to use (no role fallback)",
    )
    .requiredOption(
      "--destination <dir>",
      "explicit destination directory (missing with real parent, or empty)",
    )
    .option(
      "--result-kind <kind>",
      "override result reference kind: file | batch (requires --result-id)",
    )
    .option(
      "--result-id <id>",
      "override result reference id (requires --result-kind)",
    )
    .action(
      async (
        batchId: string,
        commandOptions: {
          model: string;
          destination: string;
          resultKind?: string;
          resultId?: string;
        },
        command: Command,
      ): Promise<void> => {
        await executeProviderCommand(createContext, command, (context) =>
          providerBatchDownloadCommand(context, batchId, {
            model: commandOptions.model,
            destination: commandOptions.destination,
            ...(commandOptions.resultKind !== undefined
              ? { resultKind: commandOptions.resultKind }
              : {}),
            ...(commandOptions.resultId !== undefined
              ? { resultId: commandOptions.resultId }
              : {}),
          }),
        );
      },
    );
  attachExitOverride(batchDownload, createContext);

  const embed = provider
    .command("embed")
    .description(
      "Generate embeddings for one or more inputs through an explicit model profile",
    )
    .requiredOption("--model <profile>", "explicit model profile name")
    .option(
      "--input <text>",
      "embedding input text (repeatable)",
      collectRepeatable,
    )
    .option(
      "--input-file <path>",
      "read one embedding input from a file or - for stdin",
      collectRepeatable,
    )
    .option("--dimensions <n>", "requested embedding vector dimensions")
    .option("--user <text>", "end-user identifier")
    .action(
      async (
        commandOptions: {
          model?: string;
          input?: string[];
          inputFile?: string[];
          dimensions?: string;
          user?: string;
        },
        command: Command,
      ): Promise<void> => {
        await executeProviderCommand(createContext, command, (context) =>
          providerEmbedCommand(context, {
            ...(commandOptions.model !== undefined
              ? { model: commandOptions.model }
              : {}),
            ...(commandOptions.input !== undefined
              ? { input: commandOptions.input }
              : {}),
            ...(commandOptions.inputFile !== undefined
              ? { inputFile: commandOptions.inputFile }
              : {}),
            ...(commandOptions.dimensions !== undefined
              ? { dimensions: commandOptions.dimensions }
              : {}),
            ...(commandOptions.user !== undefined
              ? { user: commandOptions.user }
              : {}),
          }),
        );
      },
    );
  attachExitOverride(embed, createContext);
}
