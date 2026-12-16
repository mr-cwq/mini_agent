import { ScenarioRegistry } from "../scenario.ts";
import { askModeApprovalsScenario } from "./ask-mode-approvals.ts";
import { autoModeCheckpointScenario } from "./auto-mode-checkpoint.ts";
import { cancellationScenario } from "./cancellation.ts";
import { compactionAndResumeScenario } from "./compaction-and-resume.ts";
import { configPrecedenceScenario } from "./config-precedence.ts";
import { delegationLimitsScenario } from "./delegation-limits.ts";
import { editAndShellVerificationScenario } from "./edit-and-shell-verification.ts";
import { planModeReadOnlyScenario } from "./plan-mode-read-only.ts";
import { resumeMismatchScenario } from "./resume-mismatch.ts";
import { retryAndMaxStepsScenario } from "./retry-and-max-steps.ts";
import { sessionToleranceScenario } from "./session-tolerance.ts";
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
    .register(cancellationScenario)
    .register(editAndShellVerificationScenario)
    .register(compactionAndResumeScenario)
    .register(resumeMismatchScenario)
    .register(delegationLimitsScenario)
    .register(sessionToleranceScenario)
    .register(configPrecedenceScenario);
}