import { loadFixture } from "./fixture.ts";
import type { ScenarioRegistry, ScenarioUsage } from "./scenario.ts";

export interface RunScenariosOptions {
  /** Run live scenarios instead of offline scenarios. */
  live: boolean;
  /** Rewrite golden expectations instead of comparing them. */
  update: boolean;
  /** Run one scenario by name, ignoring the live filter. */
  scenarioName?: string;
  log?: (line: string) => void;
}

export interface ScenarioResult {
  name: string;
  fixture: string;
  live: boolean;
  ok: boolean;
  durationMs: number;
  usage?: ScenarioUsage;
  error?: string;
}

export async function runScenarios(
  registry: ScenarioRegistry,
  options: RunScenariosOptions,
): Promise<ScenarioResult[]> {
  const log = options.log ?? (() => undefined);
  const selected = options.scenarioName
    ? [registry.get(options.scenarioName)]
    : registry.list({ live: options.live });
  const results: ScenarioResult[] = [];

  for (const scenario of selected) {
    const started = performance.now();
    let fixture: Awaited<ReturnType<typeof loadFixture>> | undefined;
    let ok = true;
    let error: string | undefined;
    let usage: ScenarioUsage | undefined;

    try {
      fixture = await loadFixture(scenario.fixture);
      await scenario.run({
        workspace: fixture.workspace,
        fixturePath: fixture.fixturePath,
        update: options.update,
        reportUsage(next) {
          usage = usage
            ? {
                inputTokens: usage.inputTokens + next.inputTokens,
                outputTokens: usage.outputTokens + next.outputTokens,
                totalTokens: usage.totalTokens + next.totalTokens,
              }
            : { ...next };
        },
      });
    } catch (thrown) {
      ok = false;
      error = messageOf(thrown);
    } finally {
      if (fixture) {
        try {
          await fixture.cleanup();
        } catch (cleanupError) {
          if (ok) {
            ok = false;
            error = `Fixture cleanup failed: ${messageOf(cleanupError)}`;
          }
        }
      }
    }

    const durationMs = Math.round(performance.now() - started);
    results.push({
      name: scenario.name,
      fixture: scenario.fixture,
      live: Boolean(scenario.live),
      ok,
      durationMs,
      ...(usage ? { usage } : {}),
      ...(error ? { error } : {}),
    });

    const tokens = usage ? ` tokens ${usage.totalTokens}` : "";
    if (ok) {
      log(
        `PASS ${scenario.name} (${scenario.fixture}) ${durationMs}ms${tokens}`,
      );
    } else {
      log(
        `FAIL ${scenario.name} (${scenario.fixture}) ${durationMs}ms${tokens}`,
      );
      log(`     ${error}`);
    }
  }

  return results;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
