import { ScenarioRegistry } from "../scenario.ts";
import { askModeApprovalsScenario } from "./ask-mode-approvals.ts";
import { autoModeCheckpointScenario } from "./auto-mode-checkpoint.ts";
import { cancellationScenario } from "./cancellation.ts";
import { planModeReadOnlyScenario } from "./plan-mode-read-only.ts";
import { retryAndMaxStepsScenario } from "./retry-and-max-steps.ts";
import { smokeScenario } from "./smoke.ts";
import { toolErrorRecoveryScenario } from "./tool-error-recovery.ts";

export function createRegistry(): ScenarioRegistry {
  return new ScenarioRegistry()
    .register(smokeScenario)
    .register(planModeReadOnlyScenario)
    .register(askModeApprovalsScenario)
    .register(autoModeCheckpointScenario)
    .register(toolErrorRecoveryScenario)
    .register(retryAndMaxStepsScenario)
    .register(cancellationScenario);
}
