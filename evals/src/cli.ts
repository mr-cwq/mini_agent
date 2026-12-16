import process from "node:process";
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

async function main(): Promise<number> {
  const args = parseArguments(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return 0;
  }

  const registry = createRegistry();

  if (args.list) {
    for (const scenario of registry.list()) {
      console.log(
        `${scenario.live ? "live" : "offline"}  ${scenario.name} (${scenario.fixture})`,
      );
    }
    return 0;
  }

  const results = await runScenarios(registry, {
    live: args.live,
    update: args.update,
    ...(args.scenarioName
      ? { scenarioName: args.scenarioName }
      : {}),
    log: (line) => console.log(line),
  });

  if (results.length === 0) {
    console.log(
      args.live
        ? "No live eval scenarios are registered yet."
        : "No offline eval scenarios are registered.",
    );
    return args.live ? 0 : 1;
  }

  const failed = results.filter((result) => !result.ok);
  const totalMs = results.reduce((sum, result) => sum + result.durationMs, 0);
  console.log(
    `\n${results.length - failed.length} passed, ${failed.length} failed in ${totalMs}ms`,
  );

  return failed.length === 0 ? 0 : 1;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(
    `eval: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
