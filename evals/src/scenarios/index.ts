import { ScenarioRegistry } from "../scenario.ts";
import { smokeScenario } from "./smoke.ts";

export function createRegistry(): ScenarioRegistry {
  return new ScenarioRegistry().register(smokeScenario);
}
