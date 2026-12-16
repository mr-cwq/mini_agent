import process from "node:process";
import { pathToFileURL } from "node:url";
import { liveSkipMessage, resolveLiveEnvironment } from "./live.ts";
import { runScenarios } from "./runner.ts";
import { createRegistry } from "./scenarios/index.ts";

export interface CliArguments {
  live: boolean;
  update: boolean;
  list: boolean;
  help: boolean;
  scenarioName?: string;
}

const USAGE = `Usage: pnpm eval [options]

  --live               run live scenarios (real provider) instead of offline
  --scenario <name>    run one scenario by name
  --update             rewrite golden expectations
  --list               list registered scenarios
  --help               show this message`;

export function parseArguments(argv: string[]): CliArguments {
  const args: CliArguments = {
    live: false,
    update: false,
    list: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--") {
      continue;
    }
    if (argument === "--live") {
      args.live = true;
    } else if (argument === "--update") {
      args.update = true;
    } else if (argument === "--list") {
      args.list = true;
    } else if (argument === "--help" || argument === "-h") {
      args.help = true;
    } else if (argument === "--scenario") {
      const name = argv[index + 1];
      if (!name) {
        throw new Error("--scenario requires a scenario name.");
      }
      args.scenarioName = name;
      index += 1;
    } else if (argument?.startsWith("--scenario=")) {
      const name = argument.slice("--scenario=".length);
      if (name === "") {
        throw new Error("--scenario requires a scenario name.");
      }
      args.scenarioName = name;
    } else {
      throw new Error(`Unknown option "${argument}".\n\n${USAGE}`);
    }
  }

  return args;
}

export interface CliDependencies {
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
}

export async function runCli(
  argv: string[],
  dependencies: CliDependencies = {},
): Promise<number> {
  const log = dependencies.log ?? ((line: string) => console.log(line));
  const args = parseArguments(argv);
  if (args.help) {
    log(USAGE);
    return 0;
  }

  const registry = createRegistry();

  if (args.list) {
    for (const scenario of registry.list()) {
      log(
        `${scenario.live ? "live" : "offline"}  ${scenario.name} (${scenario.fixture})`,
      );
    }
    return 0;
  }

  const selected = args.scenarioName
    ? registry.get(args.scenarioName)
    : undefined;

  if (selected?.live && !args.live) {
    log(
      `Scenario "${selected.name}" is a live scenario. Run it with --live and provider credentials.`,
    );
    return 1;
  }

  const willRunLive = args.live && (selected ? Boolean(selected.live) : true);
  if (willRunLive) {
    const resolution = resolveLiveEnvironment(dependencies.env ?? process.env);
    if (!resolution.available) {
      // A missing credential is a documented skip, not a failure: the live
      // suite is manual and must be safe to invoke without network access.
      log(liveSkipMessage(resolution.apiKeyEnv));
      return 0;
    }
  }

  const results = await runScenarios(registry, {
    live: args.live,
    update: args.update,
    ...(args.scenarioName ? { scenarioName: args.scenarioName } : {}),
    log,
  });

  if (results.length === 0) {
    log(
      args.live
        ? "No live eval scenarios are registered yet."
        : "No offline eval scenarios are registered.",
    );
    return args.live ? 0 : 1;
  }

  const failed = results.filter((result) => !result.ok);
  const totalMs = results.reduce((sum, result) => sum + result.durationMs, 0);
  const totalTokens = results.reduce(
    (sum, result) => sum + (result.usage?.totalTokens ?? 0),
    0,
  );
  const tokenSummary = totalTokens > 0 ? ` (${totalTokens} tokens)` : "";
  log(
    `\n${results.length - failed.length} passed, ${failed.length} failed in ${totalMs}ms${tokenSummary}`,
  );

  return failed.length === 0 ? 0 : 1;
}

const entryPoint = process.argv[1];
const isMain =
  entryPoint !== undefined &&
  import.meta.url === pathToFileURL(entryPoint).href;

if (isMain) {
  try {
    process.exitCode = await runCli(process.argv.slice(2));
  } catch (error) {
    console.error(
      `eval: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
