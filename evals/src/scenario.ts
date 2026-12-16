import { EVAL_NAME_PATTERN } from "./names.ts";

/** Token counts a scenario can report for the run summary. */
export interface ScenarioUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ScenarioContext {
  /** A temporary copy of the fixture that the scenario may change. */
  workspace: string;
  /** The pinned fixture directory the copy came from. */
  fixturePath: string;
  /** True when the runner should rewrite golden expectations. */
  update: boolean;
  /**
   * Reports provider usage for the run summary. Live scenarios have real
   * token counts; scripted scenarios usually do not report any.
   */
  reportUsage(usage: ScenarioUsage): void;
}

export interface EvalScenario {
  /** Unique, kebab-case name reported by the runner. */
  name: string;
  /** Fixture directory name under `evals/fixtures/`. */
  fixture: string;
  /** Live scenarios require a real provider and never run in CI. */
  live?: boolean;
  run(context: ScenarioContext): Promise<void> | void;
}

export class ScenarioRegistry {
  private readonly scenarios = new Map<string, EvalScenario>();

  register(scenario: EvalScenario): this {
    if (!EVAL_NAME_PATTERN.test(scenario.name)) {
      throw new Error(
        `Invalid eval scenario name "${scenario.name}". Use kebab-case.`,
      );
    }
    if (this.scenarios.has(scenario.name)) {
      throw new Error(`Duplicate eval scenario "${scenario.name}".`);
    }
    this.scenarios.set(scenario.name, scenario);
    return this;
  }

  list(options: { live?: boolean } = {}): EvalScenario[] {
    const scenarios = [...this.scenarios.values()];
    if (options.live === undefined) {
      return scenarios;
    }
    return scenarios.filter(
      (scenario) => Boolean(scenario.live) === options.live,
    );
  }

  get(name: string): EvalScenario {
    const scenario = this.scenarios.get(name);
    if (!scenario) {
      const known = [...this.scenarios.keys()].join(", ") || "(none)";
      throw new Error(
        `Unknown eval scenario "${name}". Known scenarios: ${known}.`,
      );
    }
    return scenario;
  }
}
